/* ═══════════════════════════════════════════════
   50-io.js · 物理联动层（主站串口代理 + 真实麦克风 + 声景）
   A. 串口：不创建第二个 writer，只经主站 window.emberWriter / sendToHardware 下发
   B. 麦克风：getUserMedia + AnalyserNode 实时 RMS，替代模拟场景输入
   C. 声景：Web Audio 合成粉红噪音，GainNode 做状态渐变
   ═══════════════════════════════════════════════ */
(function (global) {
  'use strict';
  var ES = global.ES || {};
  var STATE_CMD = { QUIET: 'CALM\n', TRANSITION: 'CALMING\n', DISTURBANCE: 'NOISE\n' };
  var currentState = 'QUIET';
  var watchers = [];

  function log(level, source, msg) {
    if (ES.logger && typeof ES.logger[level] === 'function') ES.logger[level](source, msg);
    else if (global.console) global.console.log('[' + source + '] ' + msg);
  }
  function notify(state) {
    for (var i = 0; i < watchers.length; i++) {
      try { watchers[i](state); }
      catch (e) { if (global.console) global.console.error('[ES.io] watcher error', e); }
    }
  }
  function watchState(fn) {
    watchers.push(fn);
    try { fn(currentState); } catch (e) { if (global.console) global.console.error('[ES.io] watcher error', e); }
  }
  function commitState(state) {
    if (!STATE_CMD[state] || state === currentState) return;
    currentState = state;
    notify(state);
  }
  if (ES.bus && typeof ES.bus.on === 'function') {
    ES.bus.on('state:change', function (d) { if (d && d.to) commitState(d.to); });
  }
  global.setInterval(function () {
    var api = global.EmberSighSim, sm = api && api.ctx && api.ctx.sm;
    if (sm && sm.state) commitState(sm.state);
  }, 250);

  /* ═══════════════════════════════════════════════
     A. 串口代理：全系统唯一指令出口
     ═══════════════════════════════════════════════ */
  var SerialLink = (function () {
    var connected = false;
    function send(text) {
      var cmd = String(text || '').trim().toUpperCase();
      if (!cmd) return false;
      var sent = false;
      /* 首选：主站统一全局函数（唯一 writer 在主站） */
      try {
        if (global.parent && typeof global.parent.sendToHardware === 'function') {
          global.parent.sendToHardware(cmd);
          sent = true;
        }
      } catch (e) { /* file:// 跨域时退到 postMessage */ }
      if (!sent) {
        try { global.parent.postMessage({ type: 'embersigh:command', command: cmd }, '*'); }
        catch (e) {}
      }
      log('info', 'SERIAL', '→ ESP32 ' + cmd.replace(/\n$/, '') + (sent ? ' · 主站串口' : ' · 消息通道'));
      return sent;
    }
    global.addEventListener('message', function (e) {
      var d = e && e.data;
      if (!d || typeof d !== 'object') return;
      if (d.type === 'embersigh:serial') {
        connected = !!d.connected;
        log(connected ? 'ok' : 'info', 'SERIAL',
          connected ? '主站串口已连接 · 指令通道就绪' : '主站串口已断开 · 指令通道关闭');
      }
      if (d.type === 'embersigh:ack') {
        log('ok', 'HW', '收到硬件物理响应信号 · ' + (d.line || 'ACK'));
      }
      /* Hero 手机 App → 设备：把 App 设置写进协调器，由它统一驱动声/香/光 */
      if (d.type === 'embersigh:app-control') {
        var api = global.EmberSighSim, ctx = api && api.ctx, co = ctx && ctx.coordinator;
        if (co) {
          var vol = d.light === false ? 0 : (typeof d.bright === 'number' ? d.bright : co.config.userBrightness);
          co.setUserBrightness(d.light === false ? 0 : vol);
          co.setUserVolume(d.sound === false ? 0 : (typeof d.vol === 'number' ? d.vol : co.config.userVolume));
          co.userAromaEnabled = !!d.aroma;
          if (ctx.audio) ctx.audio.playing = !!(d.sound && d.playing);
          /* 同步左侧读数，避免滑块显示与实际执行器不一致 */
          var bs = document.getElementById('ledBrightness'), vs = document.getElementById('audioVolSlider');
          var bv = document.getElementById('ledBrightnessValue'), vv = document.getElementById('audioVolValue');
          if (bs) bs.value = d.light === false ? 0 : vol;
          if (bv) bv.textContent = (d.light === false ? 0 : vol) + '%';
          if (vs) vs.value = d.sound === false ? 0 : (typeof d.vol === 'number' ? d.vol : co.config.userVolume);
          if (vv) vv.textContent = (d.sound === false ? 0 : (typeof d.vol === 'number' ? d.vol : co.config.userVolume)) + '%';
          var aromaBtn = document.getElementById('btnAroma');
          if (aromaBtn) aromaBtn.textContent = d.aroma ? '香氛：开' : '香氛：关';
          log('info', 'APP', '手机 App → 设备：' + (d.scene || '场景') + ' · 灯环 ' + (d.light === false ? 'OFF' : vol + '%') + ' · 香氛 ' + (d.aroma ? 'ON' : 'OFF') + ' · 声音 ' + (d.sound ? (d.vol != null ? d.vol + '%' : 'ON') : 'OFF'));
        }
      }
    });
    watchState(function (state) { send(STATE_CMD[state]); });
    return { send: send, isConnected: function () { return connected; } };
  })();

  /* ═══════════════════════════════════════════════
     B. 真实麦克风：getUserMedia + AnalyserNode RMS
     ═══════════════════════════════════════════════ */
  var MicInput = (function () {
    var stream = null, ctx = null, analyser = null, samples = null;
    var active = false, starting = false;
    var parentMode = false, parentRms = 0;
    var serialMode = false, serialRms = 0;   /* ESP32-S3-EYE 串口真实 RMS（优先于麦克风与模拟场景） */
    var SCALE = 1600;   /* 归一化 RMS → 0..300 的 UI 量程 */
    var btn = document.getElementById('btnMic');
    var tag = document.getElementById('micState');

    /* 主站推送的实时 RMS（顶层 getUserMedia，iframe 直接申请会被 file:// 拦截） */
    global.addEventListener('message', function (e) {
      var d = e && e.data;
      if (!d || typeof d !== 'object') return;
      if (d.type === 'embersigh:rms' && parentMode) parentRms = Number(d.value) || 0;
      /* 主站 Web Serial 收到 ESP32-S3-EYE 的 DATA 帧 → 真实 RMS 直接喂进引擎 */
      if (d.type === 'embersigh:serial-data') {
        var v = Number(d.rms);
        if (isFinite(v) && v >= 0) {
          serialMode = true;
          serialRms = Math.min(300, v);
          install();
          paint();
        }
      }
      if (d.type === 'embersigh:serial' && d.connected === false && serialMode) {
        serialMode = false;
        serialRms = 0;
        paint();
        log('info', 'MIC', '串口已断开 · 恢复本地输入源');
      }
    });

    function requestParentMic() {
      return new Promise(function (resolve) {
        var done = false, timer = null;
        function finish(ok) {
          if (done) return;
          done = true;
          global.clearTimeout(timer);
          global.removeEventListener('message', onAck);
          resolve(ok);
        }
        function onAck(e) {
          var d = e && e.data;
          if (!d || d.type !== 'embersigh:mic' || d.action !== 'started') return;
          finish(!!d.ok);
        }
        global.addEventListener('message', onAck);
        try { global.parent.postMessage({ type:'embersigh:mic', action:'start' }, '*'); }
        catch (e) { finish(false); return; }
        timer = global.setTimeout(function () { finish(false); }, 1200);
      });
    }

    function rawRms() {
      if (parentMode) return parentRms;
      if (!analyser || !samples) return 0;
      analyser.getFloatTimeDomainData(samples);
      var sum = 0;
      for (var i = 0; i < samples.length; i++) sum += samples[i] * samples[i];
      return Math.sqrt(sum / samples.length);
    }
    function scaledRms() { return Math.min(300, rawRms() * SCALE); }
    function paint() {
      if (btn) {
        btn.textContent = active ? '关闭真实麦克风' : '启用真实麦克风';
        btn.classList.toggle('connected', active);
      }
      if (tag) tag.textContent = serialMode ? 'ESP32-S3-EYE 串口数据' : (active ? '真实麦克风输入' : '模拟输入');
    }
    function install() {
      if (install.done) return;
      install.done = true;
      var proto = ES.VirtualMicrophone && ES.VirtualMicrophone.prototype;
      if (!proto) return;
      var original = proto.sample;
      proto.sample = function (dt) {
        if (!active && !serialMode) return original.call(this, dt);
        var v = serialMode ? serialRms : scaledRms();
        this.level = v;
        this.lastValid = v;
        this.invalid = false;
        return v;
      };
    }
    async function startLocal() {
      if (!global.navigator.mediaDevices || !global.navigator.mediaDevices.getUserMedia) {
        throw new Error('当前浏览器不支持 getUserMedia');
      }
      stream = await global.navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false }
      });
      var AC = global.AudioContext || global.webkitAudioContext;
      ctx = new AC();
      var src = ctx.createMediaStreamSource(stream);
      analyser = ctx.createAnalyser();
      analyser.fftSize = 2048;
      samples = new Float32Array(analyser.fftSize);
      src.connect(analyser);   /* 不接 destination，避免扬声器回授 */
      if (ctx.state === 'suspended' && ctx.resume) await ctx.resume();
    }

    async function start() {
      if (active || starting) return;
      starting = true;
      try {
        var embedded = !!(global.parent && global.parent !== global);
        if (embedded && await requestParentMic()) {
          parentMode = true;
          log('ok', 'MIC', '真实麦克风已启用 · 主站采集并推送实时 RMS');
        } else {
          await startLocal();
          log('ok', 'MIC', '真实麦克风已启用 · RMS 由 AnalyserNode 实时计算');
        }
        active = true;
        install();
        paint();
      } catch (err) {
        log('err', 'MIC', '麦克风启动失败 · ' + ((err && err.message) ? err.message : err));
      } finally { starting = false; }
    }
    function stop() {
      if (!active) return;
      if (parentMode) {
        try { global.parent.postMessage({ type:'embersigh:mic', action:'stop' }, '*'); } catch (e) {}
      }
      parentMode = false;
      parentRms = 0;
      active = false;
      try { if (stream) stream.getTracks().forEach(function (t) { t.stop(); }); } catch (e) {}
      try { if (ctx && ctx.close) ctx.close(); } catch (e) {}
      stream = null; ctx = null; analyser = null; samples = null;
      paint();
      log('info', 'MIC', '真实麦克风已关闭 · 恢复模拟场景输入');
    }
    if (btn) btn.addEventListener('click', function () { active ? stop() : start(); });
    paint();
    /* 强制回到本地模拟：停止麦克风并忽略串口数据，供「恢复安静卧室」使用 */
    function forceLocal() {
      stop();
      serialMode = false;
      serialRms = 0;
      paint();
    }
    return {
      start: start, stop: stop, rawRms: rawRms, scaledRms: scaledRms,
      forceLocal: forceLocal,
      isActive: function () { return active; },
      isSerial: function () { return serialMode; },
      serialValue: function () { return serialRms; }
    };
  })();

  /* ═══════════════════════════════════════════════
     B. Web Audio 森林声景（风声 + 树叶 + 鸟鸣，本地合成，无外部音频文件）
     ═══════════════════════════════════════════════ */
  var Soundscape = (function () {
    /* 状态 → 目标增益 / 渐变时长（秒） */
    var PROFILE = {
      QUIET: { gain: 0.5, fade: 3.0 },
      TRANSITION: { gain: 0.2, fade: 2.0 },
      DISTURBANCE: { gain: 0.0, fade: 0.2 }
    };

    var ctx = null;
    var master = null;      /* GainNode：唯一的音量控制节点 */
    var highpass = null;
    var source = null;
    var ready = false;
    var booting = false;
    var userStopped = false;   /* 用户主动停止：覆盖状态机的播放意图 */
    var hint = document.getElementById('sndHint');
    var hideTimer = 0;

    /* -----------------------------------------------------------
       粉红噪音生成函数
       1) Paul Kellet 滤波器组把白噪声整形为 -3dB/oct 粉红频谱
       2) 多生成一段尾音折叠回开头做交叉淡化，循环点无爆音
       ----------------------------------------------------------- */
    function createPinkNoise(audioCtx, seconds) {
      var rate = audioCtx.sampleRate;
      var frames = Math.max(1, Math.floor(rate * seconds));
      var fade = Math.min(Math.floor(rate * 0.35), Math.floor(frames / 4));
      var raw = new Float32Array(frames + fade);

      var b0 = 0, b1 = 0, b2 = 0, b3 = 0, b4 = 0, b5 = 0, b6 = 0;
      var peak = 0;
      var i, white, pink, abs;

      for (i = 0; i < raw.length; i++) {
        white = Math.random() * 2 - 1;
        b0 = 0.99886 * b0 + white * 0.0555179;
        b1 = 0.99332 * b1 + white * 0.0750759;
        b2 = 0.96900 * b2 + white * 0.1538520;
        b3 = 0.86650 * b3 + white * 0.3104856;
        b4 = 0.55000 * b4 + white * 0.5329522;
        b5 = -0.7616 * b5 - white * 0.0168980;
        pink = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + white * 0.5362) * 0.11;
        b6 = white * 0.115926;
        raw[i] = pink;
        abs = pink < 0 ? -pink : pink;
        if (abs > peak) peak = abs;
      }

      var norm = peak > 0 ? 0.92 / peak : 1;
      var buffer = audioCtx.createBuffer(1, frames, rate);
      var data = buffer.getChannelData(0);

      for (i = 0; i < frames; i++) {
        var mix = i < fade ? (i / fade) : 1;
        var head = i < fade ? raw[frames + i] : 0;
        data[i] = (raw[i] * mix + head * (1 - mix)) * norm;
      }
      return buffer;
    }

    /* -----------------------------------------------------------
       森林声景：粉红噪声作底层「风」，叠加树叶沙沙，
       再用振荡器随机调度鸟鸣啁啾，全部本地合成，无 mp3 依赖
       ----------------------------------------------------------- */
    var birdTimer = null;

    function makeWind() {
      var wind = ctx.createBufferSource();
      wind.buffer = createPinkNoise(ctx, 8);
      wind.loop = true;
      var lp = ctx.createBiquadFilter();       /* 低通 → 柔和风声 */
      lp.type = 'lowpass'; lp.frequency.value = 620; lp.Q.value = 0.4;
      var g = ctx.createGain(); g.gain.value = 0.55;
      /* 缓慢起伏的风势 LFO */
      var lfo = ctx.createOscillator(); lfo.frequency.value = 0.07;
      var lfoGain = ctx.createGain(); lfoGain.gain.value = 180;
      lfo.connect(lfoGain); lfoGain.connect(lp.frequency); lfo.start(0);
      wind.connect(lp); lp.connect(g); g.connect(highpass);
      wind.start(0);
      return wind;
    }

    function makeLeaves() {
      var leaves = ctx.createBufferSource();
      leaves.buffer = createPinkNoise(ctx, 5);
      leaves.loop = true;
      var bp = ctx.createBiquadFilter();        /* 带通 → 树叶沙沙 */
      bp.type = 'bandpass'; bp.frequency.value = 2600; bp.Q.value = 0.8;
      var g = ctx.createGain(); g.gain.value = 0.12;
      leaves.connect(bp); bp.connect(g); g.connect(highpass);
      leaves.start(0);
      return leaves;
    }

    /* 单声鸟鸣：频率快速上扬再回落的短促啁啾 */
    function chirp() {
      if (!ctx || ctx.state === 'closed') return;
      var t = ctx.currentTime;
      var osc = ctx.createOscillator();
      var g = ctx.createGain();
      var base = 1600 + Math.random() * 1400;
      osc.type = 'sine';
      osc.frequency.setValueAtTime(base, t);
      osc.frequency.exponentialRampToValueAtTime(base * 1.5, t + 0.06);
      osc.frequency.exponentialRampToValueAtTime(base * 0.92, t + 0.16);
      g.gain.setValueAtTime(0.0001, t);
      g.gain.exponentialRampToValueAtTime(0.07, t + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, t + 0.19);
      osc.connect(g); g.connect(highpass);
      osc.start(t); osc.stop(t + 0.22);
    }

    function scheduleBirds() {
      global.clearTimeout(birdTimer);
      /* 检测噪声退让时不生成鸟鸣，安静/缓冲时随机间隔啼叫 */
      var delay = 2200 + Math.random() * 5200;
      birdTimer = global.setTimeout(function () {
        if (ready && currentState !== 'DISTURBANCE' && !userStopped) {
          chirp();
          if (Math.random() > 0.5) global.setTimeout(chirp, 180 + Math.random() * 160);
        }
        scheduleBirds();
      }, delay);
    }

    /* 平滑渐变：从当前值线性推进到目标值 */
    function rampTo(target, seconds) {
      if (!ctx || !master) return;
      var t = ctx.currentTime;
      var param = master.gain;
      var from = param.value;
      param.cancelScheduledValues(t);
      param.setValueAtTime(from, t);
      if (!seconds || seconds <= 0.01) param.setValueAtTime(target, t);
      else param.linearRampToValueAtTime(target, t + seconds);
    }

    function applyState(state) {
      if (userStopped) { rampTo(0, 0.4); return; }
      var profile = PROFILE[state] || PROFILE.QUIET;
      rampTo(profile.gain, profile.fade);
    }

    /* 用户主动播放 / 停止：满足「什么时候播、怎么结束」的明确控制 */
    function setPlaying(on) {
      userStopped = !on;
      if (!on) { rampTo(0, 0.5); setHintText('森林声景已停止 · 点击播放可重新开始'); }
      else {
        if (!ready) boot();
        if (ctx && ctx.state === 'suspended' && ctx.resume) ctx.resume();
        setHintText('森林声景已启动 · 风声 / 树叶 / 鸟鸣');
        applyState(currentState);
      }
      log('info', 'SOUND', on ? 'Forest soundscape resumed by user' : 'Forest soundscape stopped by user');
    }

    function setHintText(text) {
      var label = hint && hint.querySelector('span');
      if (label) label.textContent = text;
    }

    function paintHint(started) {
      if (!hint) return;
      if (!started) { hint.classList.add('show'); return; }
      hint.classList.add('show', 'live');
      setHintText('森林声景已启动 · 风声 / 树叶 / 鸟鸣');
      global.clearTimeout(hideTimer);
      hideTimer = global.setTimeout(function () {
        hint.classList.remove('show');
      }, 3200);
    }

    /* 首次用户手势内初始化 AudioContext（浏览器自动播放策略要求） */
    function boot() {
      if (ready || booting) return;
      var AC = global.AudioContext || global.webkitAudioContext;
      if (!AC) {
        log('warn', 'SOUND', 'Web Audio 不可用 · 环境声景无法启动');
        setHintText('当前浏览器不支持 Web Audio');
        return;
      }
      booting = true;
      try {
        ctx = new AC();

        master = ctx.createGain();
        master.gain.value = 0;                 /* 从静音开始，由状态渐变接管 */

        highpass = ctx.createBiquadFilter();   /* 滤掉次声 / 直流漂移 */
        highpass.type = 'highpass';
        highpass.frequency.value = 22;
        highpass.Q.value = 0.7;

        makeWind();                            /* 底层风声 */
        makeLeaves();                          /* 树叶沙沙 */
        highpass.connect(master);
        master.connect(ctx.destination);

        if (ctx.state === 'suspended' && typeof ctx.resume === 'function') ctx.resume();

        ready = true;
        booting = false;

        log('ok', 'SOUND', '森林声景已启动 · Web Audio 本地合成风声 + 树叶 + 随机鸟鸣（无外部音频）');
        applyState(currentState);
        scheduleBirds();
        paintHint(true);
      } catch (err) {
        ready = false;
        booting = false;
        if (ctx && ctx.state !== 'closed') { try { ctx.close(); } catch (e) {} }
        ctx = null; master = null; source = null; highpass = null;
        log('warn', 'SOUND', '声景初始化失败 · ' + ((err && err.message) ? err.message : err));
        setHintText('环境声景启动失败 · 请检查浏览器音频权限');
      }
    }

    /* 任意位置首次点击即启动；之后若上下文被挂起，任意点击恢复 */
    document.addEventListener('pointerdown', function () {
      if (!ready) { boot(); return; }
      if (ctx && ctx.state !== 'running' && typeof ctx.resume === 'function') ctx.resume();
    }, true);
    document.addEventListener('keydown', function () {
      if (!ready) boot();
    }, true);

    /* 状态机联动：QUIET→0.5/3s · TRANSITION→0.2/2s · DISTURBANCE→0/0.2s */
    watchState(function (state) { if (ready) applyState(state); });

    return {
      start: boot,
      applyState: applyState,
      rampTo: rampTo,
      setPlaying: setPlaying,
      isPlaying: function () { return ready && !userStopped; },
      createPinkNoise: createPinkNoise,
      isReady: function () { return ready; },
      context: function () { return ctx; },
      level: function () { return master ? master.gain.value : 0; }
    };
  })();

  /* 唯一对外句柄，便于调试与验收 */
  global.EmberSighIO = {
    serial: SerialLink,
    soundscape: Soundscape,
    mic: MicInput,
    stateCommand: STATE_CMD,
    currentState: function () { return currentState; }
  };
})(window);
