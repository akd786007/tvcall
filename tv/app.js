/* TV Call: receives video calls on a Samsung Tizen TV (2021, Chromium 76).
   Plain ES2017 on purpose: no optional chaining, no ?? operator. */
(function () {
  'use strict';

  var VERSION = 'v1.7.0';
  var T_START = Date.now();
  var CFG = window.TVCALL_CONFIG || {};
  var ID_PREFIX = 'tvcall-';
  var PHONE_PREFIX = 'tvcall-p-';
  var SHELL = window.TVCALL_SHELL || {}; // set by index.html: which TV this is, so one app.js serves every TV
  var TV_NAME = SHELL.tvName || 'Family TV';
  var HOME_NUMBER = SHELL.homeNumber || '26949000'; // this TV keeps its number even after a reinstall
  var RING_MS = 45000;
  var AUTO_ANSWER_MS = CFG.autoAnswerMs || 0; // auto-answer: picks up straight away
  var ALERT_MS = 60000; // after a call alert, how long to wait for the phone to open the page
  var ALERT_EVERY_MS = 5000; // repeat the alert so the phone keeps sounding, like a ringing call
  var ALERT_KICK_MS = 5000; // phone with alerts not answering the link this fast: start alerting
  // call alerts: this key signs the alert so the phone's push service accepts it (the phone page has the public half)
  var PUSH_PUB = 'BFfKrUB1krORMBEs0Yx1wqMForpNcFM2Q1OquYvDzWqpXMt9HDfkpOeQ0U6BlAR9zh036ytTcA2qq6LGkTZ63Ts';
  var PUSH_JWK = {"kty": "EC", "crv": "P-256", "x": "V8qtQHWSs5EwESzRjHXCowWiuk1wUzZDU6q5i8PNaqk", "y": "XMt9HDfkpOeQ0U6BlAR9zh036ytTcA2qq6LGkTZ63Ts", "d": "cNBe_Lto5Phw6iWjae9FlN9EMl0q9NIcE3gkJAFTnW4"};
  var PUSH_SUB = 'https://akd786007.github.io/tvcall/';
  var K = { LEFT: 37, UP: 38, RIGHT: 39, DOWN: 40, ENTER: 13, BACK: 10009, ESC: 27, RED: 403, GREEN: 404, YELLOW: 405, BLUE: 406 };

  var VIDEO = { width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 } };
  var AUDIO = { echoCancellation: true, noiseSuppression: true, autoGainControl: true };

  function $(id) { return document.getElementById(id); }

  // ---- state ----
  var peer = null, number = null, local = null, hasCam = false, hasMic = false;
  var conn = null, media = null, callerName = 'Family';
  var state = 'idle'; // idle | ringing | dialing | connecting | call
  var outgoing = false, dialDigits = '';
  var screen = 'home', focusIdx = 0;
  var micOn = true, camOn = true;
  var retryTimer = null, retries = 0, ringTimer = null, openTimer = null, dropTimer = null, connectTimer = null, relinkTimer = null;
  var dialNum = '', alertSent = false, alertUntil = 0, alertSub = null, alertLinked = false, alertCount = 0, alertTimer = null, alertKick = null, alertWho = '', phoneHidden = false;
  var clockTimer = null, callStart = 0, barTimer = null, toastTimer = null, ringLoop = null, actx = null;

  // ---- small helpers ----
  function store(key, val) {
    try { if (val === undefined) return localStorage.getItem(key); localStorage.setItem(key, val); } catch (e) {}
    return null;
  }
  function getNumber() {
    var n = store('tvcall.number');
    var fixed = CFG.homeNumber !== undefined ? CFG.homeNumber : HOME_NUMBER;
    if (/^\d{8}$/.test(fixed) && n !== fixed) { n = fixed; store('tvcall.number', n); } // the number chosen for this TV wins
    if (!/^\d{8}$/.test(n || '')) {
      n = String(Math.floor(10000000 + Math.random() * 90000000));
      store('tvcall.number', n);
    }
    return n;
  }
  function fmt(n) { return n.slice(0, 4) + ' ' + n.slice(4); }
  function cleanName(s) {
    s = String(s || '').replace(/\s+/g, ' ').trim().slice(0, 40);
    return s || 'Family';
  }
  function toast(msg, ms) {
    var t = $('toast');
    t.textContent = msg;
    t.classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { t.classList.add('hidden'); }, ms || 5000);
  }
  function setNet(kind, text) {
    $('netDot').className = 'dot ' + kind;
    $('netText').textContent = text;
  }
  function send(c, msg) {
    try { if (c && c.open) c.send(msg); } catch (e) {}
  }
  // auto-answer (on unless turned off on the home screen)
  var autoTimer = null;
  function autoOn() {
    var v = store('tvcall.autoanswer');
    if (v === '1') return true;
    if (v === '0') return false;
    return CFG.autoAnswer !== undefined ? !!CFG.autoAnswer : true;
  }
  function showAuto() {
    var b = $('btnAuto');
    if (b) b.textContent = 'Auto-answer: ' + (autoOn() ? 'On' : 'Off');
  }
  function clearTimers() {
    clearTimeout(autoTimer);
    clearTimeout(ringTimer); clearTimeout(openTimer); clearTimeout(dropTimer); clearTimeout(connectTimer); clearTimeout(relinkTimer);
    clearTimeout(alertTimer); clearTimeout(alertKick);
    alertSent = false; alertUntil = 0; alertSub = null; alertLinked = false; alertCount = 0; phoneHidden = false;
    clearInterval(clockTimer);
  }

  // ---- call log: shown on the home screen after a call ends ----
  var clog = [], clogT0 = 0;
  function cl(msg) {
    var t = clogT0 ? ((Date.now() - clogT0) / 1000).toFixed(1) + 's ' : '';
    clog.push(t + msg);
    if (clog.length > 40) clog.shift();
    if (window.console) console.log('[call] ' + msg);
    store('tvcall.log', JSON.stringify({ at: Date.now(), lines: clog })); // survives an app restart
  }
  function showCallLog() {
    var el = $('callDiag');
    el.textContent = clog.length ? 'Last call:\n' + clog.slice(-11).join('\n') : '';
    el.classList.toggle('hidden', !clog.length);
  }
  function errType(e) { return e ? (e.type || e.name || 'error') + (e.message ? ' ' + String(e.message).slice(0, 60) : '') : 'error'; }

  // ---- Samsung TV specifics (all optional) ----
  var TV_KEYS = ['ColorF0Red', 'ColorF1Green', 'ColorF2Yellow', 'ColorF3Blue', '0', '1', '2', '3', '4', '5', '6', '7', '8', '9'];
  function tvSetup() {
    try {
      tizen.tvinputdevice.registerKeyBatch(TV_KEYS);
    } catch (e) {
      TV_KEYS.forEach(function (k) {
        try { tizen.tvinputdevice.registerKey(k); } catch (e2) {}
      });
    }
    try { // keep the screen saver away while the app is open
      webapis.appcommon.setScreenSaver(webapis.appcommon.AppCommonScreenSaverState.SCREEN_SAVER_OFF);
    } catch (e) {}
  }
  // Back and Close keep TV Call running in the background, so calls still come in
  function goBackground() {
    if (state === 'idle' && local) { stopLocal(); hasCam = false; hasMic = false; }
    try { tizen.application.getCurrentApplication().hide(); } catch (e) { exitApp(); }
  }
  function exitApp() {
    stopLocal();
    try { if (peer) peer.destroy(); } catch (e) {}
    try { tizen.application.getCurrentApplication().exit(); } catch (e) { window.close(); }
  }

  // ---- camera and microphone ----
  function getMedia(c) {
    if (navigator.mediaDevices && navigator.mediaDevices.getUserMedia) return navigator.mediaDevices.getUserMedia(c);
    var legacy = navigator.webkitGetUserMedia || navigator.getUserMedia;
    if (!legacy) return Promise.reject(new Error('getUserMedia missing'));
    return new Promise(function (res, rej) { legacy.call(navigator, c, res, rej); });
  }
  function stopLocal() {
    if (helper.on) helperStop();
    if (local) local.getTracks().forEach(function (t) { try { t.stop(); } catch (e) {} });
    local = null;
  }
  // ---- camera diagnostics (shown on screen when no camera is found) ----
  var diag = [];
  function dlog(line) { diag.push(line); if (window.console) console.log('[camera] ' + line); }
  function errText(e) {
    if (!e) return 'unknown error';
    return (e.name || 'Error') + (e.message ? ': ' + e.message : '') + (e.constraint ? ' (' + e.constraint + ')' : '');
  }
  function describe(c) {
    var parts = [];
    if (c.video) parts.push(c.video === true ? 'video' : (c.video.deviceId ? 'video #' + String(c.video.deviceId.exact || '').slice(0, 8) : 'video(' + JSON.stringify(c.video).slice(0, 40) + ')'));
    if (c.audio) parts.push('audio');
    return parts.join('+');
  }
  function listDevices(tag) {
    if (!navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) {
      dlog(tag + ': enumerateDevices not available');
      return Promise.resolve([]);
    }
    return navigator.mediaDevices.enumerateDevices().then(function (list) {
      var v = list.filter(function (d) { return d.kind === 'videoinput'; });
      var a = list.filter(function (d) { return d.kind === 'audioinput'; });
      dlog(tag + ': ' + v.length + ' camera(s), ' + a.length + ' mic(s)');
      list.forEach(function (d) {
        if (d.kind !== 'audiooutput') dlog('  ' + d.kind + ' "' + (d.label || 'no name') + '"');
      });
      return list;
    }, function (e) { dlog(tag + ': enumerateDevices failed ' + errText(e)); return []; });
  }
  // pick the webcam's own microphone; TVs often also have a remote-control dongle with a mic
  // (it only listens while its voice button is held, so using it means the phone hears nothing)
  var MIC_GOOD = /webcam|camera|logitech|c9\d\d|c6\d\d|c2\d\d|c5\d\d|brio|\bcam\b|usb audio|microphone/i;
  var MIC_BAD = /2\.4g|composite|remote|keyboard|mouse|xing|receiver|dongle|air ?mouse|voice/i;
  function bestMic(list) {
    var mics = (list || []).filter(function (d) {
      return d.kind === 'audioinput' && d.deviceId && d.deviceId !== 'default' && d.deviceId !== 'communications';
    });
    var good = mics.filter(function (d) { return MIC_GOOD.test(d.label || '') && !MIC_BAD.test(d.label || ''); });
    var ok = mics.filter(function (d) { return !MIC_BAD.test(d.label || ''); });
    return good[0] || ok[0] || null;
  }
  function micConstraint(list) {
    var m = bestMic(list), c = {};
    for (var k in AUDIO) c[k] = AUDIO[k];
    if (m) { c.deviceId = { exact: m.deviceId }; dlog('mic choice: "' + (m.label || 'no name') + '"'); }
    else dlog('mic choice: the TV default');
    return c;
  }
  function getLegacy(c) {
    var legacy = navigator.webkitGetUserMedia || navigator.getUserMedia;
    if (!legacy) return Promise.reject(new Error('legacy getUserMedia missing'));
    return new Promise(function (res, rej) { legacy.call(navigator, c, res, rej); });
  }

  // Samsung TVs may hold the camera behind a permission or report that it has none
  function shortPriv(p) { return String(p).replace(/^http:\/\/[^/]+\/privilege\//, ''); }
  function platformChecks() {
    try {
      dlog('platform camera feature: ' + tizen.systeminfo.getCapability('http://tizen.org/feature/camera') +
        ', microphone: ' + tizen.systeminfo.getCapability('http://tizen.org/feature/microphone'));
    } catch (e) { dlog('platform features: ' + errText(e)); }
    if (!window.tizen || !tizen.ppm) { dlog('permission manager: not available'); return Promise.resolve(); }
    var privs = ['http://tizen.org/privilege/mediacapture', 'http://developer.samsung.com/privilege/camera'];
    return privs.reduce(function (p, priv) {
      return p.then(function () {
        var r;
        try { r = tizen.ppm.checkPermission(priv); } catch (e) { dlog('permission ' + shortPriv(priv) + ': ' + errText(e)); return null; }
        dlog('permission ' + shortPriv(priv) + ': ' + r);
        if (r !== 'PPM_ASK') return null;
        return new Promise(function (res) {
          var t = setTimeout(res, 20000);
          function done(msg) { clearTimeout(t); dlog(msg); res(); }
          try {
            tizen.ppm.requestPermission(priv, function (result) { done('asked ' + shortPriv(priv) + ': ' + result); },
              function (e) { done('ask ' + shortPriv(priv) + ' failed: ' + errText(e)); });
          } catch (e) { done('ask ' + shortPriv(priv) + ' failed: ' + errText(e)); }
        });
      });
    }, Promise.resolve());
  }
  function diagTail() {
    var out = diag.slice(-110);
    if (helper.on) {
      var secs = Math.max(1, (Date.now() - helper.t0) / 1000);
      out.push('helper picture: ' + helper.frames + ' frames in ' + secs.toFixed(0) + 's (' + (helper.frames / secs).toFixed(1) +
        ' fps here, camera ' + helper.fps + ' fps' + (helper.pieces ? ', ' + helper.pieces + ' pieces each' : '') + ')');
    }
    if (helper.hello) out = out.concat(['helper says:'], String(helper.hello).split('\n').slice(-30));
    return out.map(function (l) { return String(l).slice(0, 220); });
  }

  // ---- camera helper: a small TV program (TV Cam Helper) that reads the webcam directly,
  // because this TV keeps USB cameras away from web apps. Two ways to reach it, both local to the TV:
  // a link on 127.0.0.1, or Tizen message ports (which also work between two packages).
  var HELPER_APP = (function () { // a helper inside TV Call's own package, if the TV supports that
    try { return tizen.application.getCurrentApplication().appInfo.packageId + '.TVCamHelper'; } catch (e) { return 'TvCallApp1.TVCamHelper'; }
  })();
  var HELPER_OTHER = 'TvCamHelp1.TVCamHelper'; // the separately installed helper package
  var HELPER_URLS = CFG.helperUrl ? [CFG.helperUrl] : ['http://127.0.0.1:8978', 'http://127.0.0.1:8977'];
  var HELPER_URL = HELPER_URLS[0];
  var helper = { hello: '', on: false, gen: 0, seq: 0, frames: 0, fails: 0, status: '', fps: '', canvas: null, ctx: null, via: null };
  function wait(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
  function withTimeout(p, ms, what) {
    return new Promise(function (res, rej) {
      var t = setTimeout(function () { rej(new Error(what || 'no answer')); }, ms);
      p.then(function (v) { clearTimeout(t); res(v); }, function (e) { clearTimeout(t); rej(e); });
    });
  }
  function helperGet(path, ms) { return withTimeout(fetch(HELPER_URL + path, { cache: 'no-store' }), ms || 3000, 'no answer'); }
  function helperText(path, ms) { return helperGet(path, ms).then(function (r) { return r.text(); }); }
  function findHelper(ms, quiet) { // first helper address that answers
    var i = 0;
    function next() {
      if (i >= HELPER_URLS.length) return Promise.reject(new Error('no helper answered'));
      HELPER_URL = HELPER_URLS[i++];
      return helperText('/probe', ms).catch(function (e) {
        if (!quiet) dlog('helper at ' + HELPER_URL.replace('http://', '') + ': ' + errText(e));
        return next();
      });
    }
    return next();
  }
  var viaHttp = {
    name: 'local link',
    probe: function (quiet) { return findHelper(2500, quiet); },
    start: function () { return helperText('/start?w=1280&h=720&fps=30', 10000); },
    log: function () { return helperText('/log?n=10', 3000); },
    stop: function () { return helperGet('/stop', 2000); },
    frame: function (after, ms) {
      return helperGet('/frame?wait=2000&after=' + after, ms).then(function (r) {
        var out = { seq: Number(r.headers.get('X-Seq')) || after, status: r.headers.get('X-Status') || '', fps: r.headers.get('X-Fps') || '', pic: null };
        if (r.status !== 200) return out;
        return r.blob().then(function (b) { out.pic = b; return out; });
      });
    }
  };
  var mp = { local: null, remote: null, waiters: {}, parts: null };
  function mpLocal() {
    if (!window.tizen || !tizen.messageport) throw new Error('no message ports here');
    if (!mp.local) {
      mp.local = tizen.messageport.requestLocalMessagePort('tvcallcam');
      mp.local.addMessagePortListener(function (data) {
        var m = {};
        (data || []).forEach(function (d) { m[d.key] = d.value; });
        if (m.type === 'hello') { helper.hello = m.text || ''; return; } // the helper reporting how it is doing
        if (m.type === 'fpart') { // a frame arrives in pieces that each fit one message
          var n = Number(m.n) || 1, i = Number(m.i) || 0;
          if (!mp.parts || mp.parts.seq !== m.seq) mp.parts = { seq: m.seq, n: n, got: 0, arr: [] };
          if (mp.parts.arr[i] === undefined) { mp.parts.arr[i] = m.d || ''; mp.parts.got++; }
          if (mp.parts.got < mp.parts.n) return;
          m = { type: 'frame', seq: m.seq, status: m.status, fps: m.fps, jpg: mp.parts.arr.join(''), pieces: n };
          mp.parts = null;
        }
        var w = mp.waiters[m.type];
        if (w) { delete mp.waiters[m.type]; w(m); }
      });
    }
  }
  function mpConnect() {
    mpLocal();
    mp.remote = tizen.messageport.requestRemoteMessagePort(HELPER_OTHER, 'tvcam');
  }
  function mpAsk(cmd, extra, ms) {
    return new Promise(function (res, rej) {
      var t = setTimeout(function () { if (mp.waiters[cmd] === done) delete mp.waiters[cmd]; rej(new Error('no answer to ' + cmd)); }, ms || 5000);
      function done(m) { clearTimeout(t); res(m); }
      mp.waiters[cmd] = done;
      var data = [{ key: 'cmd', value: cmd }];
      Object.keys(extra || {}).forEach(function (k) { data.push({ key: k, value: String(extra[k]) }); });
      try { mp.remote.sendMessage(data, mp.local); } catch (e) { clearTimeout(t); delete mp.waiters[cmd]; rej(e); }
    });
  }
  var viaPort = {
    name: 'message port',
    probe: function () {
      try { mpConnect(); } catch (e) { return Promise.reject(e); }
      return mpAsk('probe', null, 6000).then(function (m) { return m.text || ''; });
    },
    start: function () { return mpAsk('start', null, 11000).then(function (m) { return m.text || ''; }); },
    log: function () { return mpAsk('log', null, 4000).then(function (m) { return m.text || ''; }); },
    stop: function () { return mpAsk('stop', null, 3000); },
    frame: function (after, ms) {
      return mpAsk('frame', { after: after }, ms).then(function (m) {
        if (m.pieces) helper.pieces = m.pieces;
        return { seq: Number(m.seq) || after, status: m.status || '', fps: m.fps || '', pic: m.jpg ? 'data:image/jpeg;base64,' + m.jpg : null };
      });
    }
  };
  function launchOne(id) {
    return new Promise(function (res) {
      if (!window.tizen || !tizen.application) { res(false); return; }
      try {
        tizen.application.launch(id, function () { dlog('camera helper: started ' + id); res(true); },
          function (e) { dlog('camera helper: could not start ' + id + ' (' + errText(e) + ')'); res(false); });
      } catch (e) { dlog('camera helper: could not start ' + id + ' (' + errText(e) + ')'); res(false); }
    });
  }
  function connectHelper() { // resolves { via, text }
    var first = true;
    function tryAll() {
      var quiet = !first; first = false;
      return viaHttp.probe(quiet).then(function (t) { return { via: viaHttp, text: t }; }).catch(function () {
        return viaPort.probe().then(function (t) { return { via: viaPort, text: t }; }, function (e) {
          if (!quiet) dlog('helper message port: ' + errText(e));
          throw e;
        });
      });
    }
    return tryAll().catch(function () {
      return launchOne(HELPER_APP).then(function (a) {
        return launchOne(HELPER_OTHER).then(function (b) {
          function again(n) {
            return tryAll().catch(function (e) { if (n <= 0) throw e; return wait(900).then(function () { return again(n - 1); }); });
          }
          return again(a || b ? 10 : 1);
        });
      });
    });
  }
  // the helper also writes its log to Downloads, readable even when both links fail
  function readLogIn(root) {
    return new Promise(function (res) {
      if (!window.tizen || !tizen.filesystem) { res(''); return; }
      var t = setTimeout(function () { res('(' + root + ': no answer)'); }, 4000);
      function done(x) { clearTimeout(t); res(x || ''); }
      try {
        tizen.filesystem.resolve(root, function (dir) {
          try {
            dir.resolve('tvcam-log.txt').readAsText(function (x) { done(x || '(' + root + ': empty log)'); },
              function (e) { done('(' + root + ' log unreadable: ' + errText(e) + ')'); }, 'UTF-8');
          } catch (e) { done('(' + root + ': no helper log in ' + (dir.toURI ? dir.toURI() : dir.fullPath) + ', ' + (e.name || 'error') + ')'); }
        }, function (e) { done('(' + root + ': ' + errText(e) + ')'); }, 'r');
      } catch (e) { done('(' + root + ': ' + errText(e) + ')'); }
    });
  }
  function helperLogFile() {
    return readLogIn('downloads').then(function (a) {
      if (a && a.charAt(0) !== '(') return a;
      return readLogIn('wgt-private').then(function (b) { return a + '\n' + b; });
    });
  }
  function helperCamera() {
    try { mpLocal(); } catch (e) {} // so the helper can report to us as soon as it starts
    return connectHelper().then(function (r) {
      helper.via = r.via;
      dlog('helper reached by ' + r.via.name);
      String(r.text).split('\n').forEach(function (l) { if (l) dlog('helper: ' + l); });
      return r.via.start();
    }).then(function (st) {
      dlog('helper start: ' + st);
      if (!/^OK/.test(st)) return helper.via.log().then(function (t) {
        String(t).split('\n').slice(-10).forEach(function (l) { if (l) dlog('helper log: ' + l); });
        return null;
      }, function () { return null; });
      return helperStream();
    }).catch(function (e) {
      dlog('camera helper: not reachable (' + errText(e) + ')');
      return helperLogFile().then(function (t) {
        String(t).split('\n').filter(function (l) {
          return l && !/formats: none|"sdp-|driver sdp-|tztv_tuner|not a video device/.test(l);
        }).slice(0, 60).forEach(function (l) { dlog('helper file: ' + l); });
        return null;
      });
    });
  }
  function decodePicture(b) {
    if (typeof b === 'string' || !window.createImageBitmap) {
      return new Promise(function (res, rej) {
        var u = typeof b === 'string' ? b : URL.createObjectURL(b), im = new Image();
        im.onload = function () { if (typeof b !== 'string') URL.revokeObjectURL(u); res(im); };
        im.onerror = function () { if (typeof b !== 'string') URL.revokeObjectURL(u); rej(new Error('bad picture')); };
        im.src = u;
      });
    }
    return createImageBitmap(b);
  }
  function helperFrame(gen, ms) {
    return helper.via.frame(helper.seq, ms || 5000).then(function (f) {
      if (gen !== helper.gen) return false;
      helper.seq = f.seq; helper.status = f.status; helper.fps = f.fps;
      if (!f.pic) return false;
      return decodePicture(f.pic).then(function (img) {
        if (gen !== helper.gen) { if (img.close) img.close(); return false; }
        var c = helper.canvas, w = img.width || img.naturalWidth, h = img.height || img.naturalHeight;
        if (c.width !== w || c.height !== h) { c.width = w; c.height = h; }
        helper.ctx.drawImage(img, 0, 0, w, h);
        if (img.close) img.close();
        helper.frames++;
        return true;
      });
    });
  }
  function helperStream() {
    var gen = ++helper.gen;
    helper.on = true; helper.seq = 0; helper.frames = 0; helper.fails = 0; helper.t0 = Date.now(); helper.pieces = 0;
    helper.canvas = document.createElement('canvas');
    helper.canvas.width = 1280; helper.canvas.height = 720;
    helper.ctx = helper.canvas.getContext('2d');
    return helperFrame(gen, 9000).then(function (ok) {
      if (!ok) { dlog('helper: no picture (' + (helper.status || 'nothing') + ')'); helper.on = false; return null; }
      if (!helper.canvas.captureStream) { dlog('helper: this TV cannot turn pictures into video'); helper.on = false; return null; }
      var track = helper.canvas.captureStream(25).getVideoTracks()[0];
      dlog('helper: picture ' + helper.canvas.width + 'x' + helper.canvas.height + ' by ' + helper.via.name);
      helperLoop(gen);
      return track || null;
    }, function (e) { dlog('helper: first picture failed (' + errText(e) + ')'); helper.on = false; return null; });
  }
  function helperLoop(gen) {
    if (!helper.on || gen !== helper.gen) return;
    helperFrame(gen).then(function (ok) {
      if (gen !== helper.gen || !helper.on) return;
      if (ok) { helper.fails = 0; helperLoop(gen); return; }
      helper.fails++;
      // the helper turns the camera off when nobody asks for a while (for example after the TV slept)
      var again = helper.status !== 'running' && helper.status !== 'starting' && helper.fails % 3 === 1;
      (again ? helper.via.start().catch(function () {}) : wait(300)).then(function () { helperLoop(gen); });
    }, function () {
      helper.fails++;
      setTimeout(function () { helperLoop(gen); }, 800);
    });
  }
  function helperStop() {
    helper.on = false; helper.gen++;
    if (helper.via) helper.via.stop().catch(function () {});
  }

  var camReady = Promise.resolve(null);
  var camBusy = false;
  function startCamera() {
    camBusy = true;
    camReady = startCameraInner().then(function (r) { camBusy = false; return r; }, function (e) { camBusy = false; throw e; });
    return camReady;
  }
  function startCameraInner() {
    stopLocal();
    diag = [];
    $('camState').className = 'dev'; $('micState').className = 'dev';
    showCamMsg('Looking for the camera…');
    dlog('TV Call ' + VERSION + ' | ' + (navigator.userAgent || '').replace(/^Mozilla\/5\.0 /, '').replace(/AppleWebKit\/[\d.]+ \(KHTML, like Gecko\) /, '').slice(0, 70));
    dlog('mediaDevices: ' + (navigator.mediaDevices ? 'yes' : 'NO') + ', getUserMedia: ' +
      (navigator.mediaDevices && navigator.mediaDevices.getUserMedia ? 'yes' : 'NO') +
      ', webkitGetUserMedia: ' + (navigator.webkitGetUserMedia ? 'yes' : 'no'));
    var tries = [
      { n: '720p+mic', c: { video: VIDEO, audio: AUDIO } },
      { n: 'any+mic', c: { video: true, audio: true } },
      { n: '720p', c: { video: VIDEO } },
      { n: 'any cam', c: { video: true } },
      { n: '640x480', c: { video: { width: 640, height: 480 } } },
      { n: 'old API cam+mic', c: { video: true, audio: true }, legacy: true },
      { n: 'old API cam', c: { video: true }, legacy: true }
    ];
    var i = 0;
    function attempt(t) {
      var label = t.n || describe(t.c);
      return (t.legacy ? getLegacy(t.c) : getMedia(t.c)).then(function (s) {
        dlog('OK   ' + label + ': ' + s.getVideoTracks().length + ' video, ' + s.getAudioTracks().length + ' audio');
        return s;
      }, function (e) {
        dlog('FAIL ' + label + ': ' + errText(e));
        throw e;
      });
    }
    function next() {
      if (i >= tries.length) return Promise.resolve(null);
      return attempt(tries[i++]).catch(next);
    }
    function tryEachCamera(list) { // last resort: ask for each camera by its id
      var cams = list.filter(function (d) { return d.kind === 'videoinput' && d.deviceId; });
      var j = 0;
      function one() {
        if (j >= cams.length) return Promise.resolve(null);
        var id = cams[j++].deviceId;
        return attempt({ n: 'camera id ' + String(id).slice(0, 8), c: { video: { deviceId: { exact: id } } } }).catch(one);
      }
      return one();
    }
    return platformChecks().then(function () { return listDevices('before'); }).then(function (before) {
      return next().then(function (s) {
        if (s && s.getVideoTracks().length) return s;
        return tryEachCamera(before).then(function (cs) {
          if (!cs) return s || attempt({ n: 'mic only', c: { audio: micConstraint(before) } }).catch(function () {
            return attempt({ n: 'any mic', c: { audio: AUDIO } });
          }).catch(function () { return null; });
          if (s) s.getAudioTracks().forEach(function (t) { cs.addTrack(t); });
          return cs;
        });
      });
    }).then(function (s) {
      return listDevices('after').then(function () { return s; });
    }).then(function (s) {
      if (s && s.getVideoTracks().length) return s;
      return helperCamera().then(function (track) {
        if (!track) return s;
        var ms = new MediaStream([track]);
        if (s) s.getAudioTracks().forEach(function (t) { ms.addTrack(t); });
        dlog('using the camera helper');
        return ms;
      });
    }).then(function (s) {
      local = s;
      hasCam = !!(s && s.getVideoTracks().length);
      hasMic = !!(s && s.getAudioTracks().length);
      if (s) {
        s.getVideoTracks().forEach(function (t) { dlog('using camera "' + (t.label || 'no name') + '"'); });
        s.getAudioTracks().forEach(function (t) { dlog('using mic "' + (t.label || 'no name') + '"'); });
      }
      micOn = true; camOn = true;
      $('camState').className = 'dev ' + (hasCam ? 'on' : 'off');
      $('micState').className = 'dev ' + (hasMic ? 'on' : 'off');
      var v = $('selfHome');
      v.srcObject = hasCam ? s : null;
      $('selfCall').srcObject = hasCam ? s : null;
      if (hasCam) {
        showCamMsg('');
        var p = v.play(); if (p && p.catch) p.catch(function () {});
      } else {
        showCamMsg('No camera found. Check the webcam is plugged in, then press Retry camera. ' +
          'Calls still work: you see and hear your family.', true);
      }
      if (hasCam && !hasMic) toast('No microphone found. Your family will see you but not hear you.', 7000);
      return s;
    });
  }
  function showCamMsg(text, withDiag) {
    $('camMsgText').textContent = text;
    $('camDiag').textContent = withDiag ? diag.join('\n') : '';
    $('camDiag').classList.toggle('hidden', !withDiag);
    $('camMsg').classList.toggle('hidden', !text);
  }
  function applyTracks() {
    if (!local) return;
    local.getAudioTracks().forEach(function (t) { t.enabled = micOn; });
    local.getVideoTracks().forEach(function (t) { t.enabled = camOn; });
    $('btnMute').classList.toggle('on', !micOn);
    $('btnMute').querySelector('span').textContent = micOn ? 'Mute' : 'Unmute';
    $('btnCam').classList.toggle('on', !camOn);
    $('btnCam').querySelector('span').textContent = camOn ? 'Camera off' : 'Camera on';
    $('selfCall').classList.toggle('off', !camOn || !hasCam);
    send(conn, { t: 'state', mic: micOn && hasMic, cam: camOn && hasCam });
  }
  function toggleMic() {
    if (!hasMic) { toast('No microphone is connected'); return; }
    micOn = !micOn; applyTracks();
    toast(micOn ? 'Microphone on' : 'Microphone muted', 2000);
  }
  function toggleCam() {
    if (!hasCam) { toast('No camera is connected'); return; }
    camOn = !camOn; applyTracks();
    toast(camOn ? 'Camera on' : 'Camera off', 2000);
  }

  // ---- screens and focus ----
  function showScreen(name) {
    screen = name;
    $('home').classList.toggle('active', name === 'home' || name === 'incoming' || name === 'dial');
    $('incoming').classList.toggle('active', name === 'incoming');
    $('dial').classList.toggle('active', name === 'dial');
    $('call').classList.toggle('active', name === 'call');
    setFocus(0);
    if (name === 'call') showBar();
  }
  function navButtons() {
    return Array.prototype.slice.call(document.querySelectorAll('[data-nav="' + screen + '"] .btn'));
  }
  function setFocus(i) {
    var b = navButtons();
    if (!b.length) return;
    focusIdx = (i + b.length) % b.length;
    Array.prototype.forEach.call(document.querySelectorAll('.btn.focused'), function (x) { x.classList.remove('focused'); });
    b[focusIdx].classList.add('focused');
  }
  // move the highlight to the nearest button in a direction (works for rows, lists and the number pad)
  function moveFocus(dir) {
    var b = navButtons();
    if (!b.length) return;
    var cur = b[focusIdx];
    if (!cur || !cur.getBoundingClientRect().width) { setFocus(0); return; }
    var r = cur.getBoundingClientRect(), cx = r.left + r.width / 2, cy = r.top + r.height / 2;
    var best = -1, bestScore = Infinity;
    b.forEach(function (x, i) {
      if (i === focusIdx) return;
      var q = x.getBoundingClientRect();
      if (!q.width) return;
      var dx = q.left + q.width / 2 - cx, dy = q.top + q.height / 2 - cy, main, cross;
      if (dir === 'left') { if (dx > -2) return; main = -dx; cross = Math.abs(dy); }
      else if (dir === 'right') { if (dx < 2) return; main = dx; cross = Math.abs(dy); }
      else if (dir === 'up') { if (dy > -2) return; main = -dy; cross = Math.abs(dx); }
      else { if (dy < 2) return; main = dy; cross = Math.abs(dx); }
      var score = main + cross * 2;
      if (score < bestScore) { bestScore = score; best = i; }
    });
    if (best >= 0) setFocus(best);
  }

  function showBar() {
    var bar = $('bar');
    bar.classList.remove('faded');
    clearTimeout(barTimer);
    barTimer = setTimeout(function () { if (state === 'call') bar.classList.add('faded'); }, 6000);
  }
  function remoteNote(text) {
    var n = $('remoteNote');
    n.textContent = text || '';
    n.classList.toggle('hidden', !text);
  }

  // ---- ringtone (generated, no audio file needed) ----
  function ringStart() {
    try { actx = actx || new (window.AudioContext || window.webkitAudioContext)(); } catch (e) { return; }
    try { if (actx.state === 'suspended') actx.resume(); } catch (e) {}
    function note(freq, at, len) {
      var o = actx.createOscillator(), g = actx.createGain();
      o.type = 'sine'; o.frequency.value = freq;
      g.gain.setValueAtTime(0.0001, at);
      g.gain.exponentialRampToValueAtTime(0.35, at + 0.03);
      g.gain.exponentialRampToValueAtTime(0.0001, at + len);
      o.connect(g); g.connect(actx.destination);
      o.start(at); o.stop(at + len + 0.05);
    }
    function ring() {
      var t = actx.currentTime + 0.05;
      note(784, t, 0.3); note(988, t + 0.32, 0.45);
      note(784, t + 0.9, 0.3); note(988, t + 1.22, 0.45);
    }
    ringStop();
    ring();
    ringLoop = setInterval(ring, 3000);
  }
  function ringStop() { clearInterval(ringLoop); ringLoop = null; }

  // ---- call server connection ----
  // the relay for calls that can't connect directly (PeerJS's own relay servers were shut down)
  var ICE = [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: ['turn:free.expressturn.com:3478', 'turn:free.expressturn.com:3478?transport=tcp'], username: '000000002113324827', credential: 'EAlEUMCVSHAB4r5zhUVPdcyy7BE=' },
    // second relay on the ports normal websites use (80 and 443, encrypted on 443), for networks that block 3478
    { urls: ['turn:global.relay.metered.ca:80', 'turn:global.relay.metered.ca:80?transport=tcp', 'turn:global.relay.metered.ca:443', 'turns:global.relay.metered.ca:443?transport=tcp'], username: '926bc45cc18a7bf91345a956', credential: 'jGOv7yAxCUxhkLl1' }
  ];
  // call servers: our own first (always on), PeerJS's free one as the backup; moves by itself, comes back later
  var BACKUP_HOST = 'tvcall-signal.adil-aitamadsteel.workers.dev';
  var SERVERS = (CFG.backupTest ? [CFG.backupTest] : BACKUP_HOST && BACKUP_HOST.indexOf('__') !== 0 ? [{ host: BACKUP_HOST, port: 443, path: '/', secure: true }] : []).concat([CFG.fallbackTest || {}]);
  var srvIdx = 0, srvFails = 0, srvSince = 0;
  function srvFailed(why) {
    if (SERVERS.length < 2) return false;
    if (++srvFails < 2) return false;
    srvFails = 0;
    srvIdx = (srvIdx + 1) % SERVERS.length;
    srvSince = Date.now();
    cl('call server: moving to ' + (SERVERS[srvIdx].host || 'peerjs cloud') + ' (' + why + ')');
    return true;
  }
  function peerOptions() {
    if (srvIdx > 0 && srvSince && Date.now() - srvSince > 10 * 60e3 && state === 'idle') { srvIdx = 0; srvSince = 0; }
    var o = { debug: CFG.debug || 0, config: { iceServers: ICE } };
    var sv = SERVERS[srvIdx] || {};
    for (var k in sv) o[k] = sv[k];
    if (CFG.host) { o.host = CFG.host; o.port = CFG.port; o.path = CFG.path || '/'; o.secure = !!CFG.secure; }
    if (CFG.iceServers) o.config = { iceServers: CFG.iceServers };
    return o;
  }
  function recover(ms) {
    clearTimeout(retryTimer);
    retryTimer = setTimeout(function () {
      if (state !== 'idle') { // never tear down the server link in the middle of a call
        if (peer && peer.disconnected && !peer.destroyed) { try { peer.reconnect(); } catch (e) {} }
        recover(5000);
        return;
      }
      connectPeer();
    }, ms);
  }
  // on the backup server: go back to the first one every 10 minutes while idle
  setInterval(function () {
    if (srvIdx > 0 && state === 'idle') { srvIdx = 0; srvSince = 0; srvFails = 0; cl('call server: back to the first one'); connectPeer(); }
  }, 10 * 60e3);
  function backoff() { retries++; return Math.min(30000, 2000 * retries); }

  function connectPeer() {
    clearTimeout(retryTimer);
    if (typeof Peer !== 'function') { setNet('bad', 'Call library failed to load'); return; }
    if (!window.RTCPeerConnection) { setNet('bad', 'This TV does not support video calls'); return; }
    if (peer) { var old = peer; peer = null; try { old.destroy(); } catch (e) {} }
    setNet('wait', 'Connecting…');
    var p = new Peer(ID_PREFIX + number, peerOptions());
    peer = p;
    p.on('open', function () {
      if (p !== peer) return;
      srvFails = 0;
      retries = 0;
      setNet('ok', 'Ready for calls');
    });
    p.on('connection', function (c) { if (p === peer) onConnection(c); });
    p.on('call', function (c) { if (p === peer) onMediaCall(c); });
    p.on('disconnected', function () {
      if (p !== peer || p.destroyed) return;
      if (state !== 'idle') cl('call server link dropped');
      setNet('wait', 'Reconnecting…');
      recover(backoff());
    });
    p.on('error', function (err) {
      if (p !== peer) return;
      var t = err && err.type;
      if (state !== 'idle') cl('server error ' + errType(err));
      if (t === 'peer-unavailable') {
        if (state === 'dialing' && outgoing && !phoneAway()) hangUpLocal(unreachableMsg(), false);
        return;
      }
      if (t === 'unavailable-id') { // usually our own old session still timing out on the server
        setNet('wait', 'Getting this number ready…');
        recover(8000);
      } else if (t === 'browser-incompatible') {
        setNet('bad', 'This TV does not support video calls');
      } else {
        setNet('bad', 'No connection to the call server. Retrying…');
        if (state === 'idle' && srvFailed(t)) { retries = 0; recover(500); } else recover(backoff());
      }
    });
  }

  // which routes this TV can offer right now (same network, through the internet, through the relay)
  // tryUrls: other relay addresses to check one by one (with the matching relay login), e.g. by number instead of by name
  function iceSelfTest(tryUrls, done) {
    if (tryUrls && tryUrls.length) {
      var res = {}, list = tryUrls.slice(0, 6);
      (function next() {
        var u = list.shift();
        if (!u) return done(res);
        var relay = relayFor(String(u));
        gatherOnce([{ urls: String(u), username: relay.username, credential: relay.credential }], function (r) { res[u] = r; next(); });
      })();
      return;
    }
    gatherOnce(ICE, done);
  }
  // the relay login that goes with an address (by its host name), else the first relay's
  function relayFor(u) {
    for (var i = 1; i < ICE.length; i++) {
      var list = [].concat(ICE[i].urls);
      for (var j = 0; j < list.length; j++) {
        var host = String(list[j]).replace(/^turns?:/, '').split(/[:?]/)[0];
        if (u.indexOf(host) >= 0) return ICE[i];
      }
    }
    return ICE[1];
  }
  function gatherOnce(servers, done) {
    var out = { routes: {}, errors: [] };
    var pc;
    try {
      pc = new RTCPeerConnection({ iceServers: servers });
    } catch (e) {
      out.errors.push('no RTCPeerConnection: ' + e.message);
      return done(out);
    }
    pc.onicecandidate = function (e) {
      if (e.candidate) out.routes[candKind(e.candidate)] = 1;
    };
    try {
      pc.addEventListener('icecandidateerror', function (e) {
        var m = (e.errorCode || '') + ' ' + String(e.errorText || '').slice(0, 40) + ' ' + String(e.url || '').replace(/\?.*$/, '');
        if (out.errors.indexOf(m) < 0) out.errors.push(m);
      });
    } catch (e) {}
    pc.createDataChannel('x');
    pc.createOffer().then(function (o) { return pc.setLocalDescription(o); }).catch(function (e) { out.errors.push('offer: ' + e.message); });
    setTimeout(function () {
      out.routes = Object.keys(out.routes);
      try { pc.close(); } catch (e) {}
      done(out);
    }, 7000);
  }

  // which web addresses this TV can open right now: status and how long it took
  // (a fast failure means the address answered but refused; a slow one means something dropped it on the way)
  function webProbe(urls, done) {
    var list = [].concat(urls).slice(0, 12), res = {}, left = list.length;
    if (!left) return done(res);
    list.forEach(function (u) {
      u = String(u);
      var t0 = Date.now(), fin = false, x = new XMLHttpRequest();
      function end(how) {
        if (fin) return; fin = true;
        res[u] = { s: x.status, ms: Date.now() - t0, how: how };
        try { x.abort(); } catch (e) {}
        if (--left === 0) done(res);
      }
      try {
        x.open('GET', u, true);
        x.timeout = 12000;
        x.onload = function () { end('load'); };
        x.onerror = function () { end('error'); };
        x.ontimeout = function () { end('timeout'); };
        x.send();
      } catch (e) { res[u] = { s: -1, ms: 0, how: 'throw ' + e.message }; fin = true; if (--left === 0) done(res); }
      setTimeout(function () { end('timeout'); }, 13000);
    });
  }

  // ---- incoming call ----
  function onConnection(c) {
    var md = c.metadata || {};
    if (md.diag) { // a check from the calling page: how call alerts stand on this TV (no keys are sent)
      c.on('open', function () {
        if (md.ice) return iceSelfTest(md.tryUrls, function (r) { send(c, { t: 'ice', ver: VERSION, ice: r }); setTimeout(function () { try { c.close(); } catch (e) {} }, 1500); });
        if (md.probe) return webProbe(md.probe, function (r) { send(c, { t: 'probe', ver: VERSION, probe: r }); setTimeout(function () { try { c.close(); } catch (e) {} }, 1500); });
        var last = null;
        try { last = JSON.parse(store('tvcall.log') || 'null'); } catch (e) {}
        var starts = [];
        try { starts = JSON.parse(store('tvcall.starts') || '[]'); } catch (e) {}
        var alarms = -1;
        try { alarms = tizen.alarm.getAll().length; } catch (e) {}
        send(c, { t: 'diag', ver: VERSION, tv: TV_NAME, number: number, state: state,
          vis: isHidden() ? 'hidden' : 'visible', up: Math.round((Date.now() - T_START) / 1000), starts: starts,
          wake: { alarms: alarms, inS: alarmAt ? Math.round((alarmAt - Date.now()) / 1000) : null, err: alarmErr },
          contacts: loadContacts().map(function (x) { return { num: x.num, name: x.name, t: x.t, alerts: x.push ? String(x.push.endpoint).split('/')[2] : null }; }),
          last: last });
        setTimeout(function () { try { c.close(); } catch (e) {} }, 1500);
        if (md.act === 'exit' && state === 'idle') setTimeout(exitApp, 2500); // test: the wake alarm should bring TV Call back
      });
      setTimeout(function () { try { c.close(); } catch (e) {} }, md.ice ? 60000 : 15000);
      return;
    }
    if (md.reg) { // a phone telling us where to send call alerts: no ringing
      c.on('open', function () {
        var ok = saveContact(md.from, md.name, md.push || null, true);
        cl('call alerts ' + (ok ? 'saved' : 'refused') + ' for ' + String(md.from || '?'));
        send(c, { t: 'registered', ok: ok, tv: TV_NAME });
        setTimeout(function () { try { c.close(); } catch (e) {} }, 1500);
      });
      setTimeout(function () { try { c.close(); } catch (e) {} }, 15000);
      return;
    }
    if (state !== 'idle') { // already busy: tell the caller and drop it
      c.on('open', function () { send(c, { t: 'busy' }); setTimeout(function () { try { c.close(); } catch (e) {} }, 800); });
      return;
    }
    state = 'ringing';
    conn = c;
    callerName = cleanName(c.metadata && c.metadata.name);
    outgoing = false;
    clog = []; clogT0 = Date.now();
    cl('incoming from ' + callerName);
    saveContact(md.from, callerName, md.push);
    $('callDiag').classList.add('hidden');
    c.on('data', function (d) { onData(c, d); });
    c.on('close', function () {
      if (conn !== c) return;
      cl('link closed (state ' + state + ', video ' + (media ? 'up' : 'none') + ')');
      // the video keeps its own connection: only end here if there is no video yet
      if (media && (state === 'call' || state === 'connecting')) return;
      remoteGone();
    });
    c.on('error', function (e) { if (conn === c) { cl('link error ' + errType(e)); if (!media) remoteGone(); } });
    watchIceLog(c.peerConnection, 'link');
    function begin() {
      clearTimeout(openTimer);
      if (conn !== c) return;
      cl('link open, ringing' + (isHidden() ? ' (TV Call was in the background)' : ''));
      if (isHidden()) { startCamera(); bringToFront(); }
      send(c, { t: 'ringing', cam: hasCam, mic: hasMic, ver: VERSION, diag: diagTail() });
      $('callerName').textContent = callerName;
      showScreen('incoming');
      $('autoNote').classList.toggle('hidden', !autoOn());
      if (autoOn()) {
        clearTimeout(autoTimer);
        autoTimer = setTimeout(function () {
          if (state !== 'ringing' || conn !== c) return;
          cl('answered automatically');
          answer();
        }, AUTO_ANSWER_MS);
        if (AUTO_ANSWER_MS > 0) ringStart();
      } else ringStart();
      ringTimer = setTimeout(function () {
        if (state !== 'ringing' || conn !== c) return;
        send(c, { t: 'noanswer' });
        hangUpLocal('Missed call from ' + callerName, false);
      }, RING_MS);
    }
    if (c.open) begin();
    else {
      c.on('open', begin);
      openTimer = setTimeout(function () { // the link never came up
        if (conn === c && state === 'ringing') hangUpLocal('', false);
      }, 20000);
    }
  }

  function onData(c, d) {
    if (c !== conn || !d || typeof d !== 'object') return;
    if (d.t !== 'state') cl('got ' + d.t);
    if (outgoing && state === 'dialing') {
      if (d.t === 'ringing') {
        alertLinked = true;
        if (d.bg) { // the page got the call but is in the background: it can't ring there, so alert the phone
          if (!phoneHidden) cl('phone page is in the background');
          phoneHidden = true;
          if (!alertSent) { if (startAlerts(RING_MS)) cl('sending call alerts'); }
          else { alertUntil = Math.max(alertUntil, Date.now() + RING_MS); ringAlert(); }
          remoteNote('Ringing ' + callerName + "'s phone…");
        } else {
          if (phoneHidden) cl('phone page is open now');
          phoneHidden = false; clearTimeout(alertTimer);
          remoteNote('Ringing ' + callerName + '…');
        }
        return;
      }
      if (d.t === 'accept') { acceptedByPhone(d); return; }
      if (d.t === 'decline') { hangUpLocal(callerName + ' declined the call', false); return; }
      if (d.t === 'busy') { hangUpLocal(callerName + ' is on another call', false); return; }
      if (d.t === 'noanswer') { hangUpLocal('No answer from ' + callerName, false); return; }
    }
    if (d.t === 'cancel') {
      hangUpLocal(state === 'ringing' ? 'Missed call from ' + callerName : 'Call ended', false);
    } else if (d.t === 'end') {
      hangUpLocal('Call ended', false);
    } else if (d.t === 'state') {
      var flags = [];
      if (d.mic === false) flags.push('muted');
      $('callFlags').textContent = flags.join(' · ');
      if (state === 'call') remoteNote(d.cam === false ? callerName + ' turned their camera off' : '');
    }
  }

  function remoteGone() {
    if (state === 'idle') return;
    hangUpLocal(state === 'ringing' ? 'Missed call from ' + callerName : 'Call ended', false);
  }

  // ---- calling a phone from the TV ----
  function loadContacts() {
    try { var a = JSON.parse(store('tvcall.contacts') || '[]'); return Array.isArray(a) ? a : []; } catch (e) { return []; }
  }
  function findContact(num) {
    var list = loadContacts();
    for (var i = 0; i < list.length; i++) if (list[i] && list[i].num === num) return list[i];
    return null;
  }
  // push: a phone's call-alert address; undefined keeps the one we have, null removes it
  function saveContact(num, name, push, strict) {
    num = String(num || '').replace(/\D/g, '');
    if (num.length !== 8) return false;
    var old = findContact(num), item = { num: num, name: cleanName(name), t: Date.now() };
    var okUrl = CFG.pushAnyUrl ? /^https?:\/\// : /^https:\/\//; // tests use a local http address
    if (push && typeof push === 'object' && okUrl.test(String(push.endpoint || '')) && push.keys && push.keys.p256dh && push.keys.auth) {
      item.push = { endpoint: String(push.endpoint), keys: { p256dh: String(push.keys.p256dh), auth: String(push.keys.auth) } };
    } else if (push === undefined && old && old.push) item.push = old.push;
    else if (push) { if (strict) return false; if (old && old.push) item.push = old.push; } // not a usable alert address
    var list = loadContacts().filter(function (x) { return x && x.num !== num; });
    list.unshift(item);
    // keep phones with call alerts even when the list is full
    var keep = list.slice(0, 6);
    list.slice(6).forEach(function (x) { if (x.push && keep.length < 10) keep.push(x); });
    store('tvcall.contacts', JSON.stringify(keep));
    return true;
  }

  // ---- call alerts (Web Push): wakes a phone whose calling page is closed ----
  function u8(s) { var b = unescape(encodeURIComponent(s)), u = new Uint8Array(b.length); for (var i = 0; i < b.length; i++) u[i] = b.charCodeAt(i); return u; }
  function b64u(buf) { var b = new Uint8Array(buf), s = ''; for (var i = 0; i < b.length; i++) s += String.fromCharCode(b[i]); return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); }
  function unb64u(v) { v = String(v).replace(/-/g, '+').replace(/_/g, '/'); while (v.length % 4) v += '='; var b = atob(v), u = new Uint8Array(b.length); for (var i = 0; i < b.length; i++) u[i] = b.charCodeAt(i); return u; }
  function cat() { var n = 0, i, o = 0; for (i = 0; i < arguments.length; i++) n += arguments[i].length; var u = new Uint8Array(n); for (i = 0; i < arguments.length; i++) { u.set(arguments[i], o); o += arguments[i].length; } return u; }
  function hkdf(salt, ikm, info, len) {
    var cs = crypto.subtle;
    return cs.importKey('raw', ikm, { name: 'HKDF' }, false, ['deriveBits']).then(function (k) {
      return cs.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt: salt, info: info }, k, len * 8);
    }).then(function (b) { return new Uint8Array(b); });
  }
  function vapidHeader(endpoint) {
    var aud = endpoint.match(/^https?:\/\/[^\/]+/)[0];
    var head = b64u(u8(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
    var body = b64u(u8(JSON.stringify({ aud: aud, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: PUSH_SUB })));
    return crypto.subtle.importKey('jwk', PUSH_JWK, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']).then(function (k) {
      return crypto.subtle.sign({ name: 'ECDSA', hash: { name: 'SHA-256' } }, k, u8(head + '.' + body));
    }).then(function (sig) { return 'vapid t=' + head + '.' + body + '.' + b64u(sig) + ', k=' + PUSH_PUB; });
  }
  // RFC 8291 message encryption (aes128gcm), so the alert can say which TV is calling
  function encryptPush(sub, text) {
    var cs = crypto.subtle, uaPub = unb64u(sub.keys.p256dh), auth = unb64u(sub.keys.auth);
    var salt = crypto.getRandomValues(new Uint8Array(16)), mine, myPub;
    return cs.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']).then(function (kp) {
      mine = kp;
      return cs.exportKey('raw', kp.publicKey);
    }).then(function (raw) {
      myPub = new Uint8Array(raw);
      return cs.importKey('raw', uaPub, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
    }).then(function (theirs) {
      return cs.deriveBits({ name: 'ECDH', public: theirs }, mine.privateKey, 256);
    }).then(function (shared) {
      return hkdf(auth, new Uint8Array(shared), cat(u8('WebPush: info'), new Uint8Array([0]), uaPub, myPub), 32);
    }).then(function (ikm) {
      return Promise.all([hkdf(salt, ikm, cat(u8('Content-Encoding: aes128gcm'), new Uint8Array([0])), 16),
                          hkdf(salt, ikm, cat(u8('Content-Encoding: nonce'), new Uint8Array([0])), 12)]);
    }).then(function (kn) {
      return cs.importKey('raw', kn[0], { name: 'AES-GCM' }, false, ['encrypt']).then(function (k) {
        return cs.encrypt({ name: 'AES-GCM', iv: kn[1] }, k, cat(u8(text), new Uint8Array([2])));
      });
    }).then(function (ct) {
      var head = cat(salt, new Uint8Array([0, 0, 16, 0, 65]), myPub);
      return cat(head, new Uint8Array(ct));
    });
  }
  function sendPush(sub, info) {
    var text = JSON.stringify(info);
    return Promise.all([vapidHeader(sub.endpoint), encryptPush(sub, text).catch(function (e) { cl('alert text not encrypted: ' + (e && e.message || e)); return null; })]).then(function (r) {
      var headers = { 'Authorization': r[0], 'TTL': '60', 'Urgency': 'high', 'Topic': 'tvcall' };
      if (r[1]) { headers['Content-Encoding'] = 'aes128gcm'; headers['Content-Type'] = 'application/octet-stream'; }
      return fetch(sub.endpoint, { method: 'POST', headers: headers, body: r[1] || undefined });
    }).then(function (res) {
      return res.text().then(function (t) { return { status: res.status, text: String(t || '').slice(0, 160) }; }, function () { return { status: res.status, text: '' }; });
    });
  }
  function unreachableMsg() {
    if (alertSent) return callerName + "'s phone didn't open the call. Ask them to tap the TV Call alert.";
    var ct = findContact(dialNum);
    return callerName + "'s phone isn't reachable. The calling page must be open on it" + (ct && ct.push ? '.' : ', or call alerts turned on.');
  }
  // the phone is not online: send a call alert once, then keep trying until it opens the page
  function ringAlert() {
    clearTimeout(alertTimer);
    if (state !== 'dialing' || !outgoing || !alertSent || (alertLinked && !phoneHidden) || !alertSub || Date.now() > alertUntil) return;
    alertCount++;
    var n = alertCount, who = alertWho, sub = alertSub, num = dialNum;
    sendPush(sub, { t: 'call', n: n, title: TV_NAME + ' is calling', body: 'Tap to answer the video call.', from: number }).then(function (r) {
      cl('call alert ' + n + ': ' + r.status + (r.text ? ' ' + r.text : ''));
      if (state !== 'dialing' || !alertSent || sub !== alertSub) return;
      if (r.status >= 200 && r.status < 300) {
        remoteNote('Ringing ' + who + "'s phone…");
        return;
      }
      if (n > 1 || alertLinked) return; // later repeats, or the page is linked: keep going with the call
      if (r.status === 404 || r.status === 410) saveContact(num, who, null);
      hangUpLocal("The call alert didn't reach " + who + "'s phone (" + r.status + '). Turn on call alerts on the phone again.', false);
    }, function (e) {
      cl('call alert ' + n + ' failed: ' + (e && e.message || e));
      if (n === 1 && state === 'dialing' && alertSent) hangUpLocal("The call alert couldn't be sent. Check the TV's internet.", false);
    });
    alertTimer = setTimeout(ringAlert, ALERT_EVERY_MS);
  }
  function startAlerts(ms) {
    var ct = findContact(dialNum);
    if (alertSent || !ct || !ct.push) return false;
    alertSent = true; alertUntil = Date.now() + ms;
    alertSub = ct.push; alertWho = callerName; alertCount = 0;
    remoteNote('Sending a call alert to ' + callerName + "'s phone…");
    ringAlert();
    return true;
  }
  function phoneAway() {
    if (state !== 'dialing' || !outgoing) return false;
    if (!alertSent) {
      clearTimeout(alertKick);
      if (!startAlerts(ALERT_MS)) return false;
      clearTimeout(ringTimer);
      cl('phone not answering the link, sending call alerts');
    }
    if (Date.now() > alertUntil) return false;
    clearTimeout(relinkTimer);
    relinkTimer = setTimeout(function () { if (state === 'dialing' && outgoing && alertSent) linkPhone(); }, 2500);
    return true;
  }
  function renderDial() {
    var list = loadContacts(), box = $('recentList');
    box.innerHTML = '';
    list.forEach(function (x) {
      var b = document.createElement('button');
      b.className = 'btn contact';
      var nm = document.createElement('span'); nm.textContent = x.name;
      var no = document.createElement('small'); no.textContent = fmt(x.num);
      b.appendChild(nm); b.appendChild(no);
      b.tabIndex = -1;
      b.addEventListener('click', function () { dialOut(x.num, x.name); });
      b.addEventListener('mouseover', function () { var l = navButtons(), i = l.indexOf(b); if (i >= 0) setFocus(i); });
      box.appendChild(b);
    });
    $('recentEmpty').classList.toggle('hidden', list.length > 0);
    showDigits();
  }
  function showDigits() {
    var d = dialDigits, out = '';
    for (var i = 0; i < 8; i++) {
      if (i === 4) out += ' ';
      out += i < d.length ? d.charAt(i) : '<span class="ph">–</span>';
    }
    $('dialNum').innerHTML = out; // digits only, built here
  }
  function openDial(firstDigit) {
    if (state !== 'idle') return;
    dialDigits = firstDigit || '';
    renderDial();
    showScreen('dial');
    // start on the first recent caller, or on the number pad
    var b = navButtons(), start = 0;
    if (!loadContacts().length || firstDigit) {
      b.forEach(function (x, i) { if (x.getAttribute('data-k') === '1') start = i; });
    }
    setFocus(start);
  }
  function padKey(k) {
    if (k === 'del') dialDigits = dialDigits.slice(0, -1);
    else if (k === 'call') {
      if (dialDigits.length !== 8) { toast('Enter the 8-digit number shown on the phone'); return; }
      var known = loadContacts().filter(function (x) { return x.num === dialDigits; })[0];
      dialOut(dialDigits, known ? known.name : fmt(dialDigits));
      return;
    } else if (dialDigits.length < 8) dialDigits += k;
    showDigits();
  }
  function dialOut(num, name) {
    if (state !== 'idle') return;
    if (!peer || !peer.open) { toast('Not connected to the call server yet. Try again in a moment.'); return; }
    state = 'dialing';
    outgoing = true;
    callerName = cleanName(name);
    dialNum = num; alertSent = false; alertUntil = 0;
    clog = []; clogT0 = Date.now();
    cl('calling ' + callerName + ' (' + num + ')');
    $('callDiag').classList.add('hidden');
    linkPhone();
    $('callWho').textContent = callerName;
    $('callTime').textContent = '00:00';
    $('callFlags').textContent = '';
    micOn = true; camOn = true; applyTracks();
    remoteNote('Calling ' + callerName + '…');
    showScreen('call');
    setFocus(navButtons().length - 1); // End call
    ringTimer = setTimeout(function () {
      if (state !== 'dialing' || alertSent) return;
      send(conn, { t: 'cancel' });
      hangUpLocal('No answer from ' + callerName, false, 600);
    }, RING_MS);
  }
  function linkPhone() {
    var old = conn;
    if (old && !old.open) { conn = null; try { old.close(); } catch (e) {} }
    if (alertSent) cl('trying the phone again');
    var c = peer.connect(PHONE_PREFIX + dialNum, {
      metadata: { name: TV_NAME, from: number, cam: hasCam, mic: hasMic },
      serialization: 'json', reliable: true
    });
    conn = c;
    c.on('open', function () {
      if (conn !== c) return;
      clearTimeout(openTimer); clearTimeout(relinkTimer); clearTimeout(alertKick);
      if (alertSent) { alertLinked = true; clearTimeout(alertTimer); }
      cl('link open');
      remoteNote('Calling ' + callerName + '…');
      if (alertSent) { // the phone opened from the alert: ring it for the normal time
        clearTimeout(ringTimer);
        ringTimer = setTimeout(function () {
          if (conn !== c || state !== 'dialing') return;
          send(c, { t: 'cancel' });
          hangUpLocal('No answer from ' + callerName, false, 600);
        }, RING_MS);
      }
    });
    c.on('data', function (d) { onData(c, d); });
    c.on('close', function () {
      if (conn !== c) return;
      cl('link closed (state ' + state + ')');
      if (media && (state === 'call' || state === 'connecting')) return;
      if (state === 'dialing' && !c.open && phoneAway()) return; // waiting for the phone to open from the alert
      hangUpLocal(state === 'dialing' ? 'The call could not go through' : 'Call ended', false);
    });
    c.on('error', function (e) { if (conn === c) cl('link error ' + errType(e)); });
    watchIceLog(c.peerConnection, 'link');
    clearTimeout(openTimer);
    openTimer = setTimeout(function () {
      if (conn === c && state === 'dialing' && !c.open && !phoneAway()) hangUpLocal(unreachableMsg(), false);
    }, alertSent ? 12000 : 20000);
    // a phone that sleeps with the page open may look online but not answer: alert it early
    var ctk = findContact(dialNum);
    if (!alertSent && ctk && ctk.push) {
      clearTimeout(alertKick);
      alertKick = setTimeout(function () {
        if (conn === c && state === 'dialing' && !c.open && !alertSent) { cl('phone slow to answer the link'); phoneAway(); }
      }, ALERT_KICK_MS);
    }
  }
  function acceptedByPhone(d) {
    clearTimeout(ringTimer); clearTimeout(openTimer);
    state = 'connecting';
    cl('phone answered (cam ' + d.cam + ', mic ' + d.mic + ')');
    remoteNote('Connecting…');
    // the phone now places the video call; onMediaCall answers it
    connectTimer = setTimeout(function () {
      if (state === 'connecting') hangUpLocal('The video could not connect. Try again.', true);
    }, 30000);
  }

  function answer() {
    if (state !== 'ringing' || !conn) return;
    clearTimeout(autoTimer);
    clearTimeout(ringTimer);
    ringStop();
    state = 'connecting';
    $('callWho').textContent = callerName;
    $('callTime').textContent = '00:00';
    $('callFlags').textContent = '';
    micOn = true; camOn = true; applyTracks();
    remoteNote('Connecting…');
    showScreen('call');
    cl('answered (TV cam ' + (hasCam ? 'yes' : 'no') + ', mic ' + (hasMic ? 'yes' : 'no') + ')');
    send(conn, { t: 'accept', cam: hasCam, mic: hasMic, ver: VERSION, diag: diagTail() });
    connectTimer = setTimeout(function () {
      if (state === 'connecting') hangUpLocal('The video could not connect. Ask them to call again.', true);
    }, 30000);
  }

  function decline() {
    if (state !== 'ringing') return;
    send(conn, { t: 'decline' });
    hangUpLocal('', false, 600);
  }

  function onMediaCall(call) {
    // a phone we called may place its video call a moment before its 'accept' message arrives
    if (conn && call.peer === conn.peer && state === 'dialing' && outgoing) acceptedByPhone({});
    if (!conn || call.peer !== conn.peer || state !== 'connecting') { // not the call we accepted
      cl('ignored a video call (state ' + state + ')');
      try { call.close(); } catch (e) {}
      return;
    }
    media = call;
    cl('video call in, answering');
    function doAnswer(stream) {
      if (media !== call) return;
      try { call.answer(stream || undefined); } catch (e) { cl('answer failed ' + errType(e)); }
      // the connection object only exists once answered
      watchIce(call);
      watchIceLog(call.peerConnection, 'video');
    }
    camReady.then(function () { doAnswer(local); }, function () { doAnswer(null); });
    call.on('stream', function (rs) {
      if (media !== call) return;
      cl('video from phone: ' + rs.getVideoTracks().length + ' video, ' + rs.getAudioTracks().length + ' audio');
      var v = $('remote');
      if (v.srcObject !== rs) {
        v.srcObject = rs;
        var p = v.play(); if (p && p.catch) p.catch(function () {});
      }
      if (state === 'connecting') {
        state = 'call';
        clearTimeout(connectTimer);
        remoteNote('');
        startClock();
        showBar();
        applyTracks();
      }
    });
    call.on('close', function () { if (media === call) { cl('video closed'); hangUpLocal('Call ended', false); } });
    call.on('error', function (e) { if (media === call) { cl('video error ' + errType(e)); hangUpLocal('The call dropped', false); } });
  }

  function watchIce(call) {
    var pc = call.peerConnection;
    if (!pc || !pc.addEventListener) return;
    pc.addEventListener('iceconnectionstatechange', function () {
      if (media !== call) return;
      var s = pc.iceConnectionState;
      if (s === 'disconnected') {
        remoteNote('Connection lost. Trying to reconnect…');
        clearTimeout(dropTimer);
        dropTimer = setTimeout(function () { if (media === call) hangUpLocal('The connection was lost', true); }, 20000);
      } else if (s === 'connected' || s === 'completed') {
        clearTimeout(dropTimer);
        if (state === 'call') remoteNote('');
      } else if (s === 'failed') {
        hangUpLocal('The connection was lost', true);
      }
    });
  }

  // which routes each side offers: host = same network, srflx = through the internet, relay = through the relay server
  function candKind(c) {
    var s = c && (c.candidate || c);
    if (typeof s !== 'string') return '';
    var m = / typ (\w+)/.exec(s);
    return (m ? m[1] : '?') + '/' + (/ tcp /i.test(s) ? 'tcp' : 'udp');
  }
  function watchIceLog(pc, tag) {
    if (!pc || !pc.addEventListener) return;
    var mine = {}, theirs = {}, told = false;
    function kinds(o) { return Object.keys(o).join(', ') || 'none'; }
    function tell(why) {
      if (told) return;
      told = true;
      cl(tag + ' routes (' + why + '): TV ' + kinds(mine) + ' | other side ' + kinds(theirs));
    }
    pc.addEventListener('icecandidate', function (e) {
      if (e.candidate) mine[candKind(e.candidate)] = 1;
    });
    pc.addEventListener('icecandidateerror', function (e) {
      cl(tag + ' route error ' + (e.errorCode || '') + ' ' + String(e.errorText || '').slice(0, 40) + ' ' + String(e.url || '').replace(/\?.*$/, ''));
    });
    var add = pc.addIceCandidate;
    pc.addIceCandidate = function (c) {
      try { if (c) theirs[candKind(c)] = 1; } catch (e) {}
      return add.apply(pc, arguments);
    };
    pc.addEventListener('iceconnectionstatechange', function () {
      var st = pc.iceConnectionState;
      cl(tag + ' ice ' + st);
      if (st === 'connected' || st === 'completed') tell('connected');
      if (st === 'failed' || st === 'disconnected' || st === 'closed') tell(st);
    });
    pc.addEventListener('connectionstatechange', function () { cl(tag + ' conn ' + pc.connectionState); });
  }

  function startClock() {
    callStart = Date.now();
    clearInterval(clockTimer);
    clockTimer = setInterval(function () {
      var s = Math.floor((Date.now() - callStart) / 1000);
      var h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60, sec = s % 60;
      $('callTime').textContent = (h ? h + ':' : '') + (m < 10 ? '0' : '') + m + ':' + (sec < 10 ? '0' : '') + sec;
    }, 1000);
  }

  // End whatever is happening and go back home. tell = let the caller know first.
  function hangUpLocal(msg, tell, delay) {
    if (state === 'idle') return;
    cl('ended: ' + (msg || 'declined') + (tell ? ' (TV ended it)' : ''));
    if (state === 'dialing' && outgoing && alertSent && (!alertLinked || phoneHidden) && alertSub) {
      var sub0 = alertSub;
      sendPush(sub0, { t: 'missed', title: 'Missed call from ' + TV_NAME, body: 'Tap to open TV Call.', from: number }).then(function (r) {
        cl('missed-call alert: ' + r.status);
      }, function (e) { cl('missed-call alert failed: ' + (e && e.message || e)); });
    }
    var c = conn, m = media;
    if (tell && state === 'dialing') { send(c, { t: 'cancel' }); tell = false; delay = 600; }
    state = 'idle'; conn = null; media = null; outgoing = false;
    clearTimers(); ringStop();
    if (tell) send(c, { t: 'end' });
    setTimeout(function () {
      try { if (m) m.close(); } catch (e) {}
      try { if (c) c.close(); } catch (e) {}
    }, (tell || delay) ? (delay || 400) : 0);
    $('remote').srcObject = null;
    remoteNote('');
    micOn = true; camOn = true; applyTracks();
    showScreen('home');
    showCallLog();
    if (msg) toast(msg);
    if (!peer || peer.destroyed || peer.disconnected) recover(500);
  }

  // ---- remote control ----
  function onBack() {
    if (state === 'ringing') decline();
    else if (state === 'dialing') hangUpLocal('Call cancelled', true);
    else if (state === 'connecting' || state === 'call') hangUpLocal('Call ended', true);
    else if (screen === 'dial') showScreen('home');
    else goBackground();
  }
  document.addEventListener('keydown', function (e) {
    var k = e.keyCode;
    var digit = k >= 48 && k <= 57 ? k - 48 : (k >= 96 && k <= 105 ? k - 96 : -1);
    if (digit >= 0 && state === 'idle') {
      if (screen === 'dial') padKey(String(digit)); else if (screen === 'home') openDial(String(digit));
      return;
    }
    if (screen === 'call') showBar();
    switch (k) {
      case K.BACK: case K.ESC: e.preventDefault(); if (state !== 'idle') cl('Back pressed'); onBack(); return;
      case K.GREEN: if (state === 'ringing') answer(); return;
      case K.RED: if (state !== 'idle') cl('Red pressed'); if (state === 'ringing') decline(); else if (state !== 'idle') hangUpLocal('Call ended', true); return;
      case K.YELLOW: toggleMic(); return;
      case K.BLUE: toggleCam(); return;
      case K.LEFT: moveFocus('left'); return;
      case K.RIGHT: moveFocus('right'); return;
      case K.UP: moveFocus('up'); return;
      case K.DOWN: moveFocus('down'); return;
      case K.ENTER:
        e.preventDefault();
        var b = navButtons()[focusIdx];
        if (b) b.click();
        return;
    }
  });

  function bind(id, fn) {
    var b = $(id);
    b.tabIndex = -1;
    b.addEventListener('click', fn);
    b.addEventListener('mouseover', function () { // Samsung pointer remotes
      var list = navButtons(), i = list.indexOf(b);
      if (i >= 0) setFocus(i);
    });
  }
  bind('btnDial', function () { openDial(''); });
  Array.prototype.forEach.call(document.querySelectorAll('.key-btn'), function (b) {
    b.tabIndex = -1;
    b.addEventListener('click', function () { padKey(b.getAttribute('data-k')); });
    b.addEventListener('mouseover', function () { var l = navButtons(), i = l.indexOf(b); if (i >= 0) setFocus(i); });
  });
  bind('btnRetry', function () { if (state === 'idle') startCamera(); });
  bind('btnAuto', function () {
    store('tvcall.autoanswer', autoOn() ? '0' : '1');
    showAuto();
    toast(autoOn() ? 'Calls will be answered straight away' : 'Calls will ring until you answer');
  });
  showAuto();
  bind('btnExit', function () { if (state === 'idle') goBackground(); });
  bind('btnAnswer', answer);
  bind('btnDecline', decline);
  bind('btnMute', toggleMic);
  bind('btnCam', toggleCam);
  bind('btnEnd', function () { hangUpLocal('Call ended', true); });

  // A webcam plugged in while the app is open is picked up on its own.
  if (navigator.mediaDevices && navigator.mediaDevices.addEventListener) {
    navigator.mediaDevices.addEventListener('devicechange', function () {
      if (state === 'idle') setTimeout(startCamera, 1500);
    });
  }
  // ---- running in the background (config.xml background-support) ----
  function isHidden() { return document.hidden || document.visibilityState === 'hidden'; }
  function bringToFront() {
    try {
      var id = tizen.application.getCurrentApplication().appInfo.id;
      tizen.application.launch(id,
        function () { cl('TV Call brought to the front'); },
        function (e) { cl('could not come to the front: ' + errType(e)); });
    } catch (e) { cl('bring to front not available'); }
  }
  document.addEventListener('visibilitychange', function () {
    if (state !== 'idle') cl(isHidden() ? 'TV Call went to the background' : 'TV Call came to the front');
    if (isHidden()) {
      // let go of the webcam while someone watches something else
      if (state === 'idle' && local) { stopLocal(); hasCam = false; hasMic = false; }
      return;
    }
    if (state === 'idle' && !local && !camBusy) startCamera(); // the helper briefly takes the screen while starting
    if (!peer || peer.disconnected || peer.destroyed) recover(300);
  });

  // ---- always reachable: a wake alarm starts TV Call again in the background if it isn't running ----
  // While TV Call runs it keeps pushing the alarm forward, so the alarm only fires after TV Call stopped
  // (the TV was switched off, or TV Call was closed). Started by the alarm, TV Call hides itself.
  var WAKE_S = 120, alarmAt = 0, alarmErr = '';
  function keepAwake() {
    if (!window.tizen || !tizen.alarm || !tizen.ApplicationControl) { alarmErr = 'no alarm API'; return; }
    try {
      tizen.alarm.removeAll();
      var ac = new tizen.ApplicationControl('http://tizen.org/appcontrol/operation/default', null, null, null,
        [new tizen.ApplicationControlData('tvcall', ['wake'])]);
      tizen.alarm.add(new tizen.AlarmRelative(WAKE_S), tizen.application.getCurrentApplication().appInfo.id, ac);
      alarmAt = Date.now() + WAKE_S * 1000; alarmErr = '';
    } catch (e) { alarmErr = errType(e) + (e && e.message ? ' ' + e.message : ''); }
  }
  function wakeLaunch() {
    try {
      var r = tizen.application.getCurrentApplication().getRequestedAppControl();
      var d = (r && r.appControl && r.appControl.data) || [];
      for (var i = 0; i < d.length; i++) if (d[i].key === 'tvcall' && d[i].value && d[i].value[0] === 'wake') return true;
    } catch (e) {}
    return false;
  }
  function noteStart(how) {
    var a = [];
    try { a = JSON.parse(store('tvcall.starts') || '[]'); } catch (e) {}
    a.push({ at: Date.now(), how: how });
    store('tvcall.starts', JSON.stringify(a.slice(-10)));
  }
  var wokeHidden = wakeLaunch();
  noteStart(wokeHidden ? 'wake alarm' : 'opened');
  if (wokeHidden) goBackground();
  keepAwake();
  setInterval(keepAwake, 45000);
  // if the alarm ever fires while TV Call is still running, it brings TV Call up: go back down
  document.addEventListener('visibilitychange', function () {
    if (!isHidden() && state === 'idle' && alarmAt && Math.abs(Date.now() - alarmAt) < 20000 && wakeLaunch()) {
      noteStart('wake alarm while running');
      goBackground();
    }
  });

  // ---- start ----
  (function restoreLog() { // if the app restarted during a call, say so in the log
    try {
      var prev = JSON.parse(store('tvcall.log') || 'null');
      if (!prev || !prev.lines || Date.now() - prev.at > 180000) return;
      clog = prev.lines.slice(-30); clogT0 = 0;
      var last = clog[clog.length - 1] || '';
      if (last.indexOf('ended:') < 0) cl('TV Call restarted during this call');
      showCallLog();
    } catch (e) {}
  })();
  number = getNumber();
  $('tvNumber').textContent = fmt(number);
  tvSetup();
  showScreen('home');
  connectPeer(); // be reachable right away; the camera can take a while
  if (!wokeHidden) startCamera(); // started in the background: the camera starts when a call comes in

  // tell the loader this version started fine, and when it is safe to swap in a newer one
  window.TVCALL_IDLE = function () { return state === 'idle' && screen === 'home'; };
  try { if (window.TVCALL_OK) window.TVCALL_OK(VERSION); } catch (e) {}

  // read-only hooks for automated tests
  window.__tvcall = {
    state: function () { return state; },
    screen: function () { return screen; },
    number: function () { return number; },
    devices: function () { return { cam: hasCam, mic: hasMic }; },
    camDone: function () { return !camBusy; },
    online: function () { return !!(peer && peer.open); },
    contacts: function () { return loadContacts(); },
    autoAnswer: function () { return autoOn(); }
  };
})();
