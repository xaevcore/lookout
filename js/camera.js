/* Lookout — camera side (runs on the old phone) */
(function () {
  'use strict';
  var L = window.LO, $ = L.$;
  var DEMO = /[?&]demo=1/.test(location.search);
  var CFG_KEY = DEMO ? 'lookout.cam.demo' : 'lookout.cam';

  var DEFAULTS = {
    name: 'Camera', pin: '', room: '', tgToken: '', tgChat: '', powerAlert: true,
    mic: true, quality: 'med', ice: null, armed: false, sensitivity: 5, facing: 'environment', cooldown: 60
  };
  function withDefaults(c) {
    var o = {}, k;
    for (k in DEFAULTS) o[k] = DEFAULTS[k];
    if (c) for (k in c) o[k] = c[k];
    return o;
  }

  var cfg = L.load(CFG_KEY, null);
  cfg = cfg ? withDefaults(cfg) : null;

  var state = {
    running: false, stream: null, videoTrack: null, audioTrack: null, realMic: false,
    torch: false, torchSupported: false, zoom: null, canFlip: false,
    startedAt: Date.now(), battery: null, lowSent: false, talking: {}, motionLevel: 0
  };
  var peer = null, reconnTimer = null, peerAttempts = 0, netState = 'starting';
  var viewers = {};          // peer id -> viewer record
  var events = [];           // recent motion events (newest first)
  var fails = [], lockUntil = 0;
  var audioCtx = null, wakeLock = null;

  function saveCfg() { L.save(CFG_KEY, cfg); }
  function quality() { return L.QUALITY[cfg.quality] || L.QUALITY.med; }

  // =====================================================================
  // Setup view
  // =====================================================================
  var setupQuality = 'med';

  function showSetup() {
    $('#runView').hidden = true;
    $('#setupView').hidden = false;
    var c = cfg || withDefaults(null);
    $('#fName').value = cfg ? c.name : '';
    $('#fPin').value = c.pin;
    $('#fTgToken').value = c.tgToken;
    $('#fTgChat').value = c.tgChat;
    $('#fPowerAlert').checked = !!c.powerAlert;
    $('#fMic').checked = !!c.mic;
    $('#fIce').value = c.ice ? JSON.stringify(c.ice, null, 2) : '';
    $('#btnResetRoom').hidden = !cfg;
    $('#btnSave').textContent = state.running ? 'Save changes' : 'Save and start camera';
    $('#tgSummary').textContent = c.tgToken && c.tgChat ? 'Connected' : 'Get a photo when motion is detected';
    setupQuality = c.quality;
    renderQualitySeg();
    renderChecks();
    window.scrollTo(0, 0);
  }

  function renderQualitySeg() {
    L.$$('#fQuality button').forEach(function (b) { b.classList.toggle('on', b.getAttribute('data-q') === setupQuality); });
    var q = L.QUALITY[setupQuality];
    $('#qualityHint').textContent = q.w + '×' + q.h + ' at ' + q.fps + ' fps, about ' + L.mbPerHour(q.kbps) + ' MB of data per hour of watching.';
  }
  L.$$('#fQuality button').forEach(function (b) {
    b.addEventListener('click', function () { setupQuality = b.getAttribute('data-q'); renderQualitySeg(); });
  });

  function renderChecks() {
    var items = [
      ['Secure page', window.isSecureContext, false],
      ['Camera access', !!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia), false],
      ['Live streaming', !!window.RTCPeerConnection, false],
      ['Keep awake', 'wakeLock' in navigator, true],
      ['Battery info', !!navigator.getBattery, true],
      ['Motion snapshots', !!window.HTMLCanvasElement, false]
    ];
    $('#checks').innerHTML = items.map(function (it) {
      var cls = it[1] ? 'live' : (it[2] ? 'warn' : 'bad');
      return '<span class="check"><span class="dot ' + cls + '" style="animation:none;box-shadow:none"></span>' + L.esc(it[0]) + '</span>';
    }).join('');
  }

  $('#setupView .topbar a').addEventListener('click', function (e) {
    if (state.running) { e.preventDefault(); showRun(); }
  });

  $('#btnFindChat').addEventListener('click', function () {
    var token = $('#fTgToken').value.trim();
    if (!token) { setTgMsg('Paste the bot token first.'); return; }
    setTgMsg('Looking…');
    tgApi('getUpdates', form({ timeout: 0 }), token).then(function (res) {
      for (var i = res.length - 1; i >= 0; i--) {
        var m = res[i].message || res[i].my_chat_member;
        if (m && m.chat) { $('#fTgChat').value = m.chat.id; setTgMsg('Found ' + (m.chat.first_name || m.chat.title || 'your chat') + '.'); return; }
      }
      setTgMsg('No messages yet. Open your bot in Telegram, tap Start, then try again.');
    }).catch(function (e) { setTgMsg(e.message); });
  });

  $('#btnTgTest').addEventListener('click', function () {
    var token = $('#fTgToken').value.trim(), chat = $('#fTgChat').value.trim();
    if (!token || !chat) { setTgMsg('Add the token and chat ID first.'); return; }
    setTgMsg('Sending…');
    tgApi('sendMessage', form({ chat_id: chat, text: 'Lookout test: alerts from this camera will arrive here.' }), token)
      .then(function () { setTgMsg('Sent. Check Telegram.'); })
      .catch(function (e) { setTgMsg(e.message); });
  });
  function setTgMsg(t) { $('#tgMsg').textContent = t; }

  $('#btnResetRoom').addEventListener('click', function () {
    if (!confirm('Unpair every viewer? You will need to scan a new QR code on each phone.')) return;
    cfg.room = L.randomId(16);
    saveCfg();
    L.toast('All viewers unpaired');
    if (state.running) startPeer();
  });

  $('#btnSave').addEventListener('click', function () {
    var err = $('#setupErr');
    err.textContent = '';
    $('#iceErr').textContent = '';
    var name = $('#fName').value.trim() || 'Camera';
    var pin = $('#fPin').value.trim();
    if (!/^\d{4,8}$/.test(pin)) { err.textContent = 'Set a PIN of 4 to 8 digits.'; $('#fPin').focus(); return; }
    var ice = L.parseIce($('#fIce').value);
    if (!ice.ok) { $('#iceErr').textContent = ice.error; return; }

    var next = withDefaults(cfg);
    var restartMedia = !cfg || next.mic !== $('#fMic').checked || next.quality !== setupQuality;
    var restartPeer = !cfg || JSON.stringify(next.ice) !== JSON.stringify(ice.value);
    next.name = name;
    next.pin = pin;
    next.tgToken = $('#fTgToken').value.trim();
    next.tgChat = $('#fTgChat').value.trim();
    next.powerAlert = $('#fPowerAlert').checked;
    next.mic = $('#fMic').checked;
    next.quality = setupQuality;
    next.ice = ice.value;
    if (!next.room) next.room = L.randomId(16);
    var tgChanged = !cfg || cfg.tgToken !== next.tgToken || cfg.tgChat !== next.tgChat;
    cfg = next;
    saveCfg();

    unlockAudio();
    goFullscreen();
    if (!state.running) { startAll(); return; }
    showRun();
    if (restartMedia) reopenStream();
    if (restartPeer) startPeer();
    if (tgChanged) tgStart();
    broadcastState();
    L.toast('Saved');
  });

  // =====================================================================
  // Run view
  // =====================================================================
  function showRun() {
    $('#setupView').hidden = true;
    $('#runView').hidden = false;
    renderRun();
  }

  function startAll() {
    state.running = true;
    showRun();
    setOverlay('Starting camera…');
    openStream().then(function () {
      setOverlay(null);
      startPeer();
      startMotion();
      keepAwake();
      initBattery();
      tgStart();
      resetIdle();
    }).catch(function (e) {
      console.error(e);
      setOverlay(camErrorText(e), true);
    });
  }

  function setOverlay(text, retry) {
    var o = $('#camOverlay');
    o.hidden = !text;
    if (text) $('#camOverlayText').textContent = text;
    $('#btnRetryCam').hidden = !retry;
  }
  $('#btnRetryCam').addEventListener('click', function () {
    setOverlay('Starting camera…');
    openStream().then(function () {
      setOverlay(null);
      attachTracksToViewers();
      if (!peer) startPeer();
      startMotion();
      initBattery();
      if (!tg.running) tgStart();
    }).catch(function (e) { setOverlay(camErrorText(e), true); });
  });

  function camErrorText(e) {
    if (!window.isSecureContext) return 'Open this page over HTTPS. Phone cameras only work on secure pages.';
    var n = e && e.name;
    if (n === 'NotAllowedError') return 'Camera permission is blocked. Allow it in Chrome\'s site settings, then try again.';
    if (n === 'NotFoundError') return 'No camera was found on this device.';
    if (n === 'NotReadableError') return 'The camera is busy in another app. Close that app, then try again.';
    return 'Couldn\'t start the camera (' + (e && (e.message || n) || 'unknown error') + ').';
  }

  // =====================================================================
  // Media
  // =====================================================================
  function getAudioCtx() {
    if (!audioCtx) {
      var AC = window.AudioContext || window.webkitAudioContext;
      if (AC) audioCtx = new AC();
    }
    return audioCtx;
  }
  function unlockAudio() {
    var ctx = getAudioCtx();
    if (ctx && ctx.state === 'suspended') ctx.resume().catch(function () {});
  }
  function silentTrack() {
    var ctx = getAudioCtx();
    if (!ctx) return null;
    return ctx.createMediaStreamDestination().stream.getAudioTracks()[0];
  }

  function videoConstraints(facing, exact) {
    var q = quality();
    var fm = exact ? { exact: facing } : { ideal: facing };
    return { facingMode: fm, width: { ideal: q.w }, height: { ideal: q.h }, frameRate: { ideal: q.fps, max: q.fps } };
  }

  function getMedia() {
    if (DEMO) return Promise.resolve(demoStream());
    var ac = cfg.mic ? { echoCancellation: true, noiseSuppression: true, autoGainControl: true } : false;
    var vc = videoConstraints(cfg.facing, false);
    return navigator.mediaDevices.getUserMedia({ video: vc, audio: ac }).catch(function (e) {
      if (e.name === 'OverconstrainedError') return navigator.mediaDevices.getUserMedia({ video: true, audio: ac });
      if (ac) {
        // Retry without the microphone so a mic problem doesn't kill the video.
        return navigator.mediaDevices.getUserMedia({ video: vc, audio: false }).then(function (s) {
          L.toast('Microphone unavailable. Streaming video only.');
          return s;
        });
      }
      throw e;
    });
  }

  function openStream() {
    stopTracks();
    return getMedia().then(function (s) {
      var vt = s.getVideoTracks()[0];
      var at = s.getAudioTracks()[0];
      state.realMic = !!at;
      if (!at) at = silentTrack();
      state.videoTrack = vt;
      state.audioTrack = at;
      state.stream = new MediaStream(at ? [vt, at] : [vt]);
      vt.addEventListener('ended', onTrackEnded);
      var pv = $('#preview');
      pv.srcObject = state.stream;
      var p = pv.play();
      if (p && p.catch) p.catch(function () {});
      state.torch = false;
      readCaps();
      setTimeout(function () { readCaps(); broadcastState(); }, 2000);
      countCameras();
      pauseMotion(2500);
    });
  }

  function reopenStream() {
    setOverlay('Restarting camera…');
    return openStream().then(function () {
      setOverlay(null);
      attachTracksToViewers();
      broadcastState();
    }).catch(function (e) { setOverlay(camErrorText(e), true); });
  }

  function stopTracks() {
    if (state.stream) state.stream.getTracks().forEach(function (t) { try { t.stop(); } catch (e) {} });
    if (state.demoTimer) { clearInterval(state.demoTimer); state.demoTimer = null; }
    state.stream = null;
  }

  var endedTimer = null;
  function onTrackEnded() {
    if (!state.running) return;
    clearTimeout(endedTimer);
    endedTimer = setTimeout(function () {
      if (state.videoTrack && state.videoTrack.readyState === 'ended') reopenStream();
    }, 3000);
  }

  function readCaps() {
    var t = state.videoTrack;
    state.torchSupported = DEMO;
    state.zoom = null;
    if (!t || DEMO) return;
    try {
      var caps = t.getCapabilities ? t.getCapabilities() : {};
      state.torchSupported = !!caps.torch;
      if (caps.zoom && caps.zoom.max > caps.zoom.min) {
        var st = t.getSettings ? t.getSettings() : {};
        state.zoom = { min: caps.zoom.min, max: caps.zoom.max, step: caps.zoom.step || 0.1, value: st.zoom || caps.zoom.min };
      }
    } catch (e) {}
  }

  function countCameras() {
    if (DEMO) { state.canFlip = true; return; }
    if (!navigator.mediaDevices.enumerateDevices) return;
    navigator.mediaDevices.enumerateDevices().then(function (list) {
      state.canFlip = list.filter(function (d) { return d.kind === 'videoinput'; }).length > 1;
      broadcastState();
    }).catch(function () {});
  }

  function senderOf(v, kind) {
    var pc = v.call && v.call.peerConnection;
    if (!pc || !pc.getSenders) return null;
    var list = pc.getSenders();
    for (var i = 0; i < list.length; i++) {
      if (list[i].track && list[i].track.kind === kind) return list[i];
    }
    // A sender whose track was stopped still has the right kind on its transceiver.
    if (pc.getTransceivers) {
      var tr = pc.getTransceivers();
      for (var j = 0; j < tr.length; j++) {
        if (tr[j].receiver && tr[j].receiver.track && tr[j].receiver.track.kind === kind) return tr[j].sender;
      }
    }
    return null;
  }

  function attachTracksToViewers() {
    eachViewer(function (v) {
      var vs = senderOf(v, 'video'), as = senderOf(v, 'audio');
      if (vs && state.videoTrack) vs.replaceTrack(state.videoTrack).catch(function () {});
      if (as && state.audioTrack) as.replaceTrack(state.audioTrack).catch(function () {});
      applyBitrate(v);
    });
  }

  function flipCamera() {
    var prev = cfg.facing;
    cfg.facing = prev === 'user' ? 'environment' : 'user';
    saveCfg();
    if (DEMO) { pauseMotion(2500); broadcastState(); return Promise.resolve(); }
    var old = state.videoTrack;
    try { old.stop(); } catch (e) {}
    return navigator.mediaDevices.getUserMedia({ video: videoConstraints(cfg.facing, true) })
      .catch(function () { return navigator.mediaDevices.getUserMedia({ video: videoConstraints(cfg.facing, false) }); })
      .catch(function (e) {
        cfg.facing = prev;
        saveCfg();
        return navigator.mediaDevices.getUserMedia({ video: videoConstraints(prev, false) });
      })
      .then(function (s) { replaceVideo(s.getVideoTracks()[0]); });
  }

  function replaceVideo(vt) {
    var old = state.videoTrack;
    if (old) state.stream.removeTrack(old);
    state.stream.addTrack(vt);
    state.videoTrack = vt;
    vt.addEventListener('ended', onTrackEnded);
    var pv = $('#preview');
    pv.srcObject = state.stream;
    pv.play().catch(function () {});
    state.torch = false;
    readCaps();
    setTimeout(function () { readCaps(); broadcastState(); }, 1500);
    attachTracksToViewers();
    pauseMotion(3000);
    broadcastState();
  }

  function setTorch(on) {
    if (!state.torchSupported) return Promise.resolve();
    pauseMotion(3000);
    if (DEMO) { state.torch = !!on; broadcastState(); return Promise.resolve(); }
    return state.videoTrack.applyConstraints({ advanced: [{ torch: !!on }] }).then(function () {
      state.torch = !!on;
      broadcastState();
    });
  }

  function setZoom(val) {
    if (!state.zoom) return Promise.resolve();
    var z = Math.max(state.zoom.min, Math.min(state.zoom.max, +val));
    pauseMotion(2000);
    return state.videoTrack.applyConstraints({ advanced: [{ zoom: z }] }).then(function () {
      state.zoom.value = z;
      broadcastState();
    });
  }

  function setQuality(key) {
    if (!L.QUALITY[key]) return Promise.resolve();
    cfg.quality = key;
    saveCfg();
    var q = quality();
    pauseMotion(2500);
    var p = DEMO ? Promise.resolve() :
      state.videoTrack.applyConstraints({ width: { ideal: q.w }, height: { ideal: q.h }, frameRate: { ideal: q.fps, max: q.fps } })
        .catch(function () {});
    return p.then(function () {
      if (state.torch) return state.videoTrack.applyConstraints({ advanced: [{ torch: true }] }).catch(function () {});
    }).then(function () {
      eachViewer(applyBitrate);
      broadcastState();
    });
  }

  function applyBitrate(v) {
    var s = senderOf(v, 'video');
    if (!s || !s.getParameters) return;
    try {
      var p = s.getParameters();
      if (!p.encodings || !p.encodings.length) p.encodings = [{}];
      p.encodings[0].maxBitrate = quality().kbps * 1000;
      s.setParameters(p).catch(function () {});
    } catch (e) {}
  }

  // Animated fake room so the whole flow can be tested on a PC with no webcam.
  function demoStream() {
    var q = quality();
    var c = document.createElement('canvas');
    c.width = q.w; c.height = q.h;
    var x = c.getContext('2d'), t0 = Date.now();
    function draw() {
      var t = (Date.now() - t0) / 1000, w = c.width, h = c.height;
      var g = x.createLinearGradient(0, 0, 0, h);
      g.addColorStop(0, cfg.facing === 'user' ? '#2b2440' : '#1d2a33');
      g.addColorStop(1, '#0c1014');
      x.fillStyle = g; x.fillRect(0, 0, w, h);
      x.fillStyle = '#24323c'; x.fillRect(0, h * 0.72, w, h * 0.28);
      x.fillStyle = 'rgba(180,210,255,0.12)'; x.fillRect(w * 0.62, h * 0.14, w * 0.22, h * 0.32);
      x.fillStyle = '#3a4a55'; x.fillRect(w * 0.1, h * 0.5, w * 0.34, h * 0.22);
      var cyc = t % 25;
      if (cyc < 4) {
        var px = w * (-0.1 + cyc / 4 * 1.2);
        x.fillStyle = '#e6e1d6';
        x.beginPath(); x.arc(px, h * 0.42, h * 0.06, 0, 7); x.fill();
        x.fillRect(px - h * 0.05, h * 0.48, h * 0.1, h * 0.26);
      }
      if (state.torch) { x.fillStyle = 'rgba(255,255,230,0.2)'; x.fillRect(0, 0, w, h); }
      x.fillStyle = 'rgba(255,255,255,0.55)';
      x.font = '500 ' + Math.round(h / 24) + 'px Inter, sans-serif';
      x.fillText('DEMO CAMERA  ' + L.clock(), w * 0.04, h * 0.09);
    }
    draw();
    state.demoTimer = setInterval(draw, 1000 / q.fps);
    return c.captureStream(q.fps);
  }

  // =====================================================================
  // Peer / signalling
  // =====================================================================
  var peerToken = 0, peerStarting = false;
  function startPeer() {
    clearTimeout(reconnTimer); reconnTimer = null;
    if (peer) { try { peer.destroy(); } catch (e) {} }
    peer = null;
    eachViewer(dropViewer, true);
    setNet('connecting');
    var token = ++peerToken;
    peerStarting = true;
    L.getIce(cfg.ice).then(function (ice) {
      if (token !== peerToken) return;
      peerStarting = false;
      if (state.running) createPeer(ice);
    });
  }

  // Keep relay credentials fresh on a camera that runs for days.
  setInterval(function () {
    if (!peer || !cfg) return;
    L.getIce(cfg.ice).then(function (ice) {
      if (peer && peer.options && peer.options.config) peer.options.config.iceServers = ice;
    });
  }, 1800000);

  function createPeer(ice) {
    var p = new Peer(L.PEER_PREFIX + cfg.room, { config: L.rtcConfig(ice), debug: 1 });
    peer = p;
    p.on('open', function () {
      if (p !== peer) return;
      peerAttempts = 0;
      setNet('online');
    });
    p.on('connection', function (conn) { if (p === peer) onConnection(conn); });
    p.on('call', function (call) { try { call.close(); } catch (e) {} });
    p.on('disconnected', function () {
      if (p !== peer || p.destroyed) return;
      setNet('reconnecting');
      scheduleReconnect(1500);
    });
    p.on('error', function (err) {
      if (p !== peer) return;
      console.warn('[peer]', err.type, err.message);
      if (err.type === 'peer-unavailable') return;
      if (err.type === 'unavailable-id') { setNet('reconnecting'); scheduleReconnect(10000); return; }
      if (err.type === 'browser-incompatible') { setNet('error'); return; }
      scheduleReconnect();
    });
  }

  function scheduleReconnect(delay) {
    if (reconnTimer) return;
    peerAttempts++;
    var d = delay || Math.min(30000, 2000 * Math.pow(1.6, peerAttempts));
    reconnTimer = setTimeout(function () {
      reconnTimer = null;
      if (!state.running) return;
      if (!peer || peer.destroyed) { startPeer(); return; }
      if (peer.disconnected) {
        try { peer.reconnect(); } catch (e) { startPeer(); }
      }
    }, d);
  }

  // Watchdog: recover from anything the events above missed.
  setInterval(function () {
    if (!state.running || !cfg || peerStarting) return;
    if (!peer || peer.destroyed) scheduleReconnect(1000);
    else if (peer.disconnected) scheduleReconnect(1000);
    var now = Date.now();
    eachViewer(function (v) { if (v.authed && now - v.lastSeen > 25000) dropViewer(v); });
  }, 10000);

  function setNet(s) { netState = s; renderNet(); }

  function onConnection(conn) {
    if (Date.now() < lockUntil) {
      conn.on('open', function () {
        safeSend(conn, { t: 'locked', until: lockUntil });
        setTimeout(function () { try { conn.close(); } catch (e) {} }, 600);
      });
      return;
    }
    if (viewers[conn.peer]) dropViewer(viewers[conn.peer]);
    var v = { id: conn.peer, conn: conn, authed: false, nonce: L.randomId(24), call: null, audioEl: null, lastSeen: Date.now() };
    viewers[v.id] = v;
    conn.on('open', function () { safeSend(conn, { t: 'challenge', nonce: v.nonce, name: cfg.name }); });
    conn.on('data', function (d) { v.lastSeen = Date.now(); handleData(v, d); });
    conn.on('close', function () { dropViewer(v); });
    // Data-channel errors are usually per-message; only a close ends the session.
    conn.on('error', function (e) { console.warn('[conn]', e && e.type, e && e.message); });
    setTimeout(function () { if (!v.authed && viewers[v.id] === v) dropViewer(v); }, 45000);
  }

  function safeSend(conn, msg) {
    try {
      if (!conn || !conn.open) return;
      // Oversized JSON makes PeerJS raise an error on the connection, so never send one.
      if (JSON.stringify(msg).length > 15000) { console.warn('[send] message too big, skipped', msg.t); return; }
      conn.send(msg);
    } catch (e) {}
  }
  function eachViewer(fn, includeUnauthed) {
    Object.keys(viewers).forEach(function (k) {
      var v = viewers[k];
      if (v && (includeUnauthed || v.authed)) fn(v);
    });
  }
  function authedCount() { var n = 0; eachViewer(function () { n++; }); return n; }
  function broadcast(msg) { eachViewer(function (v) { safeSend(v.conn, msg); }); }

  function handleData(v, d) {
    if (!d || typeof d !== 'object') return;
    if (!v.authed) {
      if (d.t === 'auth') verify(v, String(d.proof || ''));
      return;
    }
    if (d.t === 'ping') safeSend(v.conn, { t: 'pong', ts: d.ts, s: snapshotState() });
    else if (d.t === 'cmd') runCmd(v, d.k, d.v);
    else if (d.t === 'talk') setTalking(v, !!d.on);
  }

  function verify(v, proof) {
    L.pinProof(v.nonce, cfg.pin, cfg.room).then(function (expected) {
      if (viewers[v.id] !== v) return;
      if (proof === expected) {
        v.authed = true;
        fails = [];
        safeSend(v.conn, { t: 'hello', name: cfg.name, s: snapshotState() });
        events.slice(0, 12).reverse().forEach(function (ev) { safeSend(v.conn, { t: 'event', ev: ev, initial: true }); });
        callViewer(v);
        renderRun();
        return;
      }
      var now = Date.now();
      fails = fails.filter(function (t) { return now - t < 600000; });
      fails.push(now);
      var left = Math.max(0, 5 - fails.length);
      if (!left) {
        lockUntil = now + 600000;
        if (tgReady()) tgMsg('⚠️ Too many wrong PIN attempts on ' + cfg.name + '. Viewing is locked for 10 minutes.').catch(function () {});
      }
      safeSend(v.conn, { t: left ? 'denied' : 'locked', left: left, until: lockUntil });
      setTimeout(function () { dropViewer(v); }, 500);
    });
  }

  function callViewer(v) {
    if (!peer || peer.disconnected || peer.destroyed || !state.stream) {
      // Can't place the call right now; the viewer will retry.
      setTimeout(function () { if (viewers[v.id] === v && !v.call) callViewer(v); }, 3000);
      return;
    }
    var call = peer.call(v.id, state.stream, { metadata: { name: cfg.name } });
    if (!call) return;
    v.call = call;
    call.on('stream', function (remote) { playViewerAudio(v, remote); });
    call.on('close', function () { if (v.call === call) v.call = null; });
    call.on('error', function () {});
    var pc = call.peerConnection;
    if (pc) {
      pc.addEventListener('iceconnectionstatechange', function () {
        var s = pc.iceConnectionState;
        if (s === 'connected' || s === 'completed') applyBitrate(v);
      });
    }
    setTimeout(function () { applyBitrate(v); }, 2500);
  }

  function playViewerAudio(v, remote) {
    if (!v.audioEl) {
      v.audioEl = document.createElement('audio');
      v.audioEl.autoplay = true;
      v.audioEl.setAttribute('playsinline', '');
      document.body.appendChild(v.audioEl);
    }
    v.audioEl.srcObject = remote;
    var p = v.audioEl.play();
    if (p && p.catch) p.catch(function () { $('#soundBanner').hidden = false; });
  }
  $('#btnEnableSound').addEventListener('click', function () {
    unlockAudio();
    eachViewer(function (v) { if (v.audioEl) v.audioEl.play().catch(function () {}); });
    $('#soundBanner').hidden = true;
  });

  function setTalking(v, on) {
    if (on) state.talking[v.id] = true; else delete state.talking[v.id];
    if (on && v.audioEl && v.audioEl.paused) v.audioEl.play().catch(function () { $('#soundBanner').hidden = false; });
    $('#talkChip').hidden = !Object.keys(state.talking).length;
  }

  function dropViewer(v) {
    if (viewers[v.id] !== v) return;
    delete viewers[v.id];
    try { if (v.call) v.call.close(); } catch (e) {}
    try { v.conn.close(); } catch (e) {}
    if (v.audioEl) { v.audioEl.srcObject = null; v.audioEl.remove(); }
    delete state.talking[v.id];
    $('#talkChip').hidden = !Object.keys(state.talking).length;
    renderRun();
  }

  function snapshotState() {
    var b = state.battery;
    return {
      name: cfg.name, armed: cfg.armed, sens: cfg.sensitivity, q: cfg.quality, facing: cfg.facing,
      torch: state.torch, torchOk: state.torchSupported, zoom: state.zoom, flipOk: state.canFlip,
      bat: b ? { level: Math.round(b.level * 100), charging: b.charging } : null,
      viewers: authedCount(), up: Date.now() - state.startedAt, tg: tgReady(), mic: state.realMic,
      last: events.length ? events[0].t : null, demo: DEMO
    };
  }

  function broadcastState() {
    if (!cfg) return;
    broadcast({ t: 'state', s: snapshotState() });
    renderRun();
  }

  function runCmd(v, k, val) {
    var p;
    if (k === 'armed') { cfg.armed = !!val; saveCfg(); resetMotion(); broadcastState(); return; }
    if (k === 'sens') { cfg.sensitivity = Math.max(1, Math.min(10, Math.round(+val) || 5)); saveCfg(); broadcastState(); return; }
    if (k === 'quality') p = setQuality(val);
    else if (k === 'flip') p = flipCamera();
    else if (k === 'torch') p = setTorch(!!val);
    else if (k === 'zoom') p = setZoom(val);
    else if (k === 'tgsnap') {
      if (!tgReady()) { safeSend(v.conn, { t: 'note', msg: 'Telegram isn\'t set up on the camera.' }); return; }
      p = captureFrame().then(function (snap) {
        return tgPhoto(snap.blob, '📸 ' + cfg.name + ' · ' + L.stamp());
      }).then(function () { safeSend(v.conn, { t: 'note', msg: 'Sent to Telegram' }); });
    }
    if (p) p.catch(function (e) {
      safeSend(v.conn, { t: 'note', msg: 'Camera couldn\'t do that: ' + (e && e.message || 'error') });
      broadcastState();
    });
  }

  // =====================================================================
  // Motion detection
  // =====================================================================
  var MW = 64, MH = 48, mCanvas = null, mCtx = null, prevLum = null, prevMean = 0, hits = 0;
  var motionTimer = null, motionPausedUntil = 0, lastMotionAt = 0;
  // Fraction of the frame that must change, by sensitivity 1–10.
  var THRESH = [0.15, 0.10, 0.065, 0.045, 0.03, 0.02, 0.014, 0.01, 0.007, 0.005];

  function startMotion() {
    if (!mCanvas) {
      mCanvas = document.createElement('canvas');
      mCanvas.width = MW; mCanvas.height = MH;
      mCtx = mCanvas.getContext('2d', { willReadFrequently: true });
    }
    clearInterval(motionTimer);
    motionTimer = setInterval(motionTick, 400);
  }
  function resetMotion() { prevLum = null; hits = 0; }
  function pauseMotion(ms) { motionPausedUntil = Math.max(motionPausedUntil, Date.now() + ms); resetMotion(); }

  function motionTick() {
    var vid = $('#preview');
    if (!cfg || !cfg.armed || vid.readyState < 2 || !vid.videoWidth || Date.now() < motionPausedUntil) { resetMotion(); return; }
    try { mCtx.drawImage(vid, 0, 0, MW, MH); } catch (e) { return; }
    var data = mCtx.getImageData(0, 0, MW, MH).data, n = MW * MH, cur = new Float32Array(n), sum = 0, i, j;
    for (i = 0, j = 0; i < n; i++, j += 4) {
      var y = 0.299 * data[j] + 0.587 * data[j + 1] + 0.114 * data[j + 2];
      cur[i] = y; sum += y;
    }
    var mean = sum / n;
    if (prevLum) {
      // Subtract the overall brightness shift so lights and auto-exposure don't count as motion.
      var shift = mean - prevMean, changed = 0;
      for (i = 0; i < n; i++) if (Math.abs(cur[i] - prevLum[i] - shift) > 24) changed++;
      var frac = changed / n;
      state.motionLevel = frac;
      if (frac > (THRESH[cfg.sensitivity - 1] || 0.05)) {
        hits++;
        if (hits >= 2) { hits = 0; onMotion(frac); }
      } else hits = 0;
    }
    prevLum = cur;
    prevMean = mean;
  }

  function onMotion(level) {
    var now = Date.now();
    if (now - lastMotionAt < cfg.cooldown * 1000) return;
    lastMotionAt = now;
    captureFrame().then(function (snap) {
      var ev = { id: L.randomId(8), t: now, thumb: snap.thumb, level: Math.round(level * 100) };
      events.unshift(ev);
      if (events.length > 24) events.pop();
      renderEvents();
      broadcast({ t: 'event', ev: ev });
      broadcastState();
      if (tgReady()) {
        tgPhoto(snap.blob, '🚨 Motion · ' + cfg.name + ' · ' + L.stamp(new Date(now))).catch(function (e) {
          console.warn('telegram', e);
        });
      }
    });
  }

  function captureFrame() {
    var vid = $('#preview'), w = vid.videoWidth || 640, h = vid.videoHeight || 360;
    var c = document.createElement('canvas');
    c.width = w; c.height = h;
    var x = c.getContext('2d');
    x.drawImage(vid, 0, 0, w, h);
    var fs = Math.max(14, Math.round(h / 30));
    var label = cfg.name + '   ' + L.stamp();
    x.font = '500 ' + fs + 'px Inter, sans-serif';
    var tw = x.measureText(label).width;
    x.fillStyle = 'rgba(0,0,0,0.55)';
    x.fillRect(fs * 0.6, h - fs * 2.4, tw + fs * 1.2, fs * 1.8);
    x.fillStyle = '#fff';
    x.textBaseline = 'middle';
    x.fillText(label, fs * 1.2, h - fs * 1.5);
    var thumb = makeThumb(c, w, h);
    return new Promise(function (res) {
      c.toBlob(function (b) { res({ blob: b, thumb: thumb }); }, 'image/jpeg', 0.85);
    });
  }

  // PeerJS JSON messages must stay under ~16 KB, so shrink the thumbnail until it fits.
  function makeThumb(src, w, h) {
    var tries = [[320, 0.6], [256, 0.5], [208, 0.45], [160, 0.4], [128, 0.35]], out = '';
    for (var i = 0; i < tries.length; i++) {
      var tc = document.createElement('canvas');
      tc.width = tries[i][0];
      tc.height = Math.round(tries[i][0] * h / w);
      tc.getContext('2d').drawImage(src, 0, 0, tc.width, tc.height);
      out = tc.toDataURL('image/jpeg', tries[i][1]);
      if (out.length < 12000) return out;
    }
    return out.length < 14000 ? out : '';
  }

  // =====================================================================
  // Telegram
  // =====================================================================
  var tg = { offset: 0, gen: 0, ok: null, err: '', running: false, announced: false };

  function tgReady() { return !!(cfg && cfg.tgToken && cfg.tgChat); }
  function form(obj) {
    var f = new FormData();
    for (var k in obj) f.append(k, obj[k]);
    return f;
  }
  function tgApi(method, body, token, timeoutMs) {
    var ctrl = window.AbortController ? new AbortController() : null;
    var timer = ctrl ? setTimeout(function () { ctrl.abort(); }, timeoutMs || 20000) : null;
    return fetch('https://api.telegram.org/bot' + (token || cfg.tgToken) + '/' + method, {
      method: 'POST', body: body, signal: ctrl ? ctrl.signal : undefined
    }).then(function (r) { return r.json(); }).then(function (j) {
      clearTimeout(timer);
      if (!j.ok) throw new Error(j.description || 'Telegram error');
      return j.result;
    }, function (e) {
      clearTimeout(timer);
      throw new Error(e.name === 'AbortError' ? 'Telegram timed out' : 'Can\'t reach Telegram');
    });
  }
  function tgMsg(text) { return tgApi('sendMessage', form({ chat_id: cfg.tgChat, text: text })); }
  function tgPhoto(blob, caption) {
    var f = new FormData();
    f.append('chat_id', cfg.tgChat);
    f.append('caption', caption);
    f.append('photo', blob, 'lookout.jpg');
    return tgApi('sendPhoto', f, null, 60000);
  }

  function tgStart() {
    var gen = ++tg.gen;
    tg.ok = null;
    renderTg();
    if (!tgReady()) return;
    tg.running = true;
    tgApi('getUpdates', form({ offset: -1, timeout: 0 })).then(function (r) {
      if (r.length) tg.offset = r[r.length - 1].update_id + 1;
      tg.ok = true;
      renderTg();
      if (!tg.announced) {
        tg.announced = true;
        tgMsg('📷 ' + cfg.name + ' is online.\nSend /snap for a photo, /status, /arm or /disarm.').catch(function () {});
      }
    }).catch(function (e) {
      tg.ok = false; tg.err = e.message; renderTg();
    }).then(function () { poll(); });

    function poll() {
      if (gen !== tg.gen || !tgReady()) { tg.running = false; return; }
      tgApi('getUpdates', form({ offset: tg.offset, timeout: 25, allowed_updates: '["message"]' }), null, 40000)
        .then(function (res) {
          tg.ok = true; renderTg();
          res.forEach(function (u) {
            tg.offset = u.update_id + 1;
            var m = u.message;
            if (!m || !m.text || String(m.chat.id) !== String(cfg.tgChat)) return;
            tgCommand(m.text.trim().split(/[\s@]/)[0].toLowerCase());
          });
          poll();
        })
        .catch(function (e) {
          tg.ok = false; tg.err = e.message; renderTg();
          setTimeout(poll, 15000);
        });
    }
  }

  function tgCommand(cmd) {
    if (cmd === '/snap' || cmd === '/photo') {
      captureFrame().then(function (s) { return tgPhoto(s.blob, '📸 ' + cfg.name + ' · ' + L.stamp()); }).catch(function () {});
    } else if (cmd === '/arm') {
      cfg.armed = true; saveCfg(); resetMotion(); broadcastState();
      tgMsg('Motion alerts are on for ' + cfg.name + '.').catch(function () {});
    } else if (cmd === '/disarm') {
      cfg.armed = false; saveCfg(); broadcastState();
      tgMsg('Motion alerts are off for ' + cfg.name + '.').catch(function () {});
    } else if (cmd === '/status') {
      var b = state.battery;
      var lines = [
        '📷 ' + cfg.name,
        'Motion alerts: ' + (cfg.armed ? 'on' : 'off'),
        'Battery: ' + (b ? Math.round(b.level * 100) + '%' + (b.charging ? ', charging' : ', on battery') : 'unknown'),
        'Watching now: ' + authedCount(),
        'Running for: ' + L.duration(Date.now() - state.startedAt),
        'Last motion: ' + (events.length ? L.ago(events[0].t) : 'none yet')
      ];
      tgMsg(lines.join('\n')).catch(function () {});
    } else if (cmd === '/start' || cmd === '/help') {
      tgMsg('Lookout commands:\n/snap  take a photo now\n/status  battery and state\n/arm  turn motion alerts on\n/disarm  turn them off').catch(function () {});
    }
  }

  // =====================================================================
  // Power, wake lock, dimming
  // =====================================================================
  function initBattery() {
    if (state.batteryInit || !navigator.getBattery) return;
    state.batteryInit = true;
    navigator.getBattery().then(function (b) {
      state.battery = b;
      var wasCharging = b.charging;
      b.addEventListener('chargingchange', function () {
        if (wasCharging && !b.charging && cfg.powerAlert && tgReady()) {
          tgMsg('🔌 ' + cfg.name + ' was unplugged. Battery ' + Math.round(b.level * 100) + '%.').catch(function () {});
        }
        if (b.charging) state.lowSent = false;
        wasCharging = b.charging;
        broadcastState();
      });
      b.addEventListener('levelchange', function () {
        if (!b.charging && b.level <= 0.2 && !state.lowSent && cfg.powerAlert && tgReady()) {
          state.lowSent = true;
          tgMsg('🪫 ' + cfg.name + ' battery is at ' + Math.round(b.level * 100) + '%. Plug it in.').catch(function () {});
        }
        broadcastState();
      });
      renderRun();
    }).catch(function () {});
  }

  function keepAwake() {
    if (!('wakeLock' in navigator) || wakeLock) return;
    navigator.wakeLock.request('screen').then(function (l) {
      wakeLock = l;
      l.addEventListener('release', function () { wakeLock = null; });
    }).catch(function () {});
  }
  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState === 'visible' && state.running) keepAwake();
  });

  function goFullscreen() {
    var el = document.documentElement;
    try { if (el.requestFullscreen && !document.fullscreenElement) el.requestFullscreen().catch(function () {}); } catch (e) {}
  }

  var dimTimer = null, idleTimer = null;
  function dimOn() {
    $('#dim').hidden = false;
    moveDrift();
    clearInterval(dimTimer);
    dimTimer = setInterval(moveDrift, 20000);
  }
  function dimOff() {
    $('#dim').hidden = true;
    clearInterval(dimTimer);
    unlockAudio();
    resetIdle();
  }
  function moveDrift() {
    var d = $('#drift');
    d.style.left = Math.round(10 + Math.random() * 55) + '%';
    d.style.top = Math.round(10 + Math.random() * 70) + '%';
  }
  function resetIdle() {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(function () {
      if (state.running && !$('#runView').hidden && $('#pairSheet').hidden) dimOn();
    }, 180000);
  }
  $('#dim').addEventListener('click', dimOff);
  $('#btnDim').addEventListener('click', function () { goFullscreen(); dimOn(); });
  $('#btnCamFull').addEventListener('click', function () {
    var fsEl = document.fullscreenElement || document.webkitFullscreenElement;
    if (fsEl) { var ex = document.exitFullscreen || document.webkitExitFullscreen; try { ex.call(document); } catch (e) {} return; }
    var el = document.documentElement, req = el.requestFullscreen || el.webkitRequestFullscreen;
    if (!req) { L.toast('Add Lookout to your home screen for full screen'); return; }
    try { var p = req.call(el); if (p && p.catch) p.catch(function () { L.toast('Full screen was blocked'); }); } catch (e) {}
  });
  document.addEventListener('pointerdown', function () { if ($('#dim').hidden) resetIdle(); }, true);

  // =====================================================================
  // Run view rendering
  // =====================================================================
  function renderNet() {
    var n = authedCount(), dot = $('#netDot'), pill = $('#netPill'), text;
    pill.className = 'pill';
    if (netState === 'online') {
      dot.className = 'dot live';
      text = n ? n + ' watching' : 'Online';
      pill.className = 'pill ok';
    } else if (netState === 'error') {
      dot.className = 'dot bad'; text = 'Unsupported'; pill.className = 'pill bad';
    } else {
      dot.className = 'dot warn';
      text = netState === 'connecting' ? 'Connecting' : 'Reconnecting';
    }
    $('#netText').textContent = text;
    $('#viewChip').hidden = !n;
    $('#viewCount').textContent = n;
  }

  function renderTg() {
    var el = $('#tgText');
    if (!el || !cfg) return;
    if (!tgReady()) el.textContent = 'Not set up. Add a bot in Settings.';
    else if (tg.ok === null) el.textContent = 'Connecting…';
    else if (tg.ok) el.textContent = 'Connected · send /snap to your bot';
    else el.textContent = 'Problem: ' + tg.err;
  }

  function renderRun() {
    if (!cfg) return;
    $('#camName').textContent = cfg.name + (DEMO ? ' (demo)' : '');
    $('#armSwitch').checked = !!cfg.armed;
    renderMotionText();
    renderTg();
    var b = state.battery;
    $('#powerText').textContent = b
      ? Math.round(b.level * 100) + '% · ' + (b.charging ? 'Charging' : 'On battery')
      : 'Battery info not available';
    renderNet();
    renderEvents();
  }

  function renderMotionText() {
    var t = cfg.armed ? 'Watching · sensitivity ' + cfg.sensitivity : 'Off · turn on when you\'re away';
    if (cfg.armed && events.length) t += ' · last ' + L.ago(events[0].t);
    $('#motionText').textContent = t;
  }

  function renderEvents() {
    $('#eventsWrap').hidden = !events.length;
    $('#events').innerHTML = events.map(function (ev) {
      return '<div class="thumb"><img src="' + ev.thumb + '" alt=""><span class="tiny muted tnum">' + L.clock(new Date(ev.t)) + '</span></div>';
    }).join('');
  }

  $('#armSwitch').addEventListener('change', function (e) {
    cfg.armed = e.target.checked;
    saveCfg();
    resetMotion();
    broadcastState();
  });

  $('#btnSettings').addEventListener('click', showSetup);

  $('#btnPair').addEventListener('click', function () {
    var link = L.pairLink(cfg.room, cfg.name, cfg.ice);
    try {
      var qr = qrcode(0, 'M');
      qr.addData(link);
      qr.make();
      $('#qrBox').innerHTML = qr.createImgTag(6, 0);
      var img = $('#qrBox img');
      if (img) img.style.imageRendering = 'pixelated';
    } catch (e) {
      $('#qrBox').innerHTML = '<span class="small" style="color:#000">QR unavailable. Copy the link instead.</span>';
    }
    $('#pairLink').textContent = link;
    L.openSheet('pairSheet');
  });
  $('#btnCopyLink').addEventListener('click', function () {
    L.copyText($('#pairLink').textContent).then(function (ok) { L.toast(ok ? 'Link copied' : 'Couldn\'t copy'); });
  });

  // 1 s tick: clocks and relative times
  setInterval(function () {
    var now = new Date();
    $('#clockChip').textContent = L.clock(now);
    $('#dimClock').textContent = L.clock(now).slice(0, 5);
    if (!cfg || !state.running) return;
    $('#uptimeText').textContent = 'up ' + L.duration(now - state.startedAt);
    var n = authedCount();
    $('#dimInfo').textContent = (cfg.armed ? 'Watching for motion' : 'Streaming') + (n ? ' · ' + n + ' viewing' : '') + ' · tap to wake';
    if (now.getSeconds() % 15 === 0) renderMotionText();
  }, 1000);

  // =====================================================================
  // Boot
  // =====================================================================
  if (!cfg || !/^\d{4,8}$/.test(cfg.pin)) showSetup();
  else startAll();

  window.__lookoutCam = { state: state, viewers: viewers, events: events, makeThumb: makeThumb, cfg: function () { return cfg; } };
})();
