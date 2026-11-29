/* Lookout — viewer side (your main phone) */
(function () {
  'use strict';
  var L = window.LO, $ = L.$;
  var CAMS_KEY = 'lookout.cams', USAGE_KEY = 'lookout.usage';

  var cams = L.load(CAMS_KEY, []);
  var sessionPins = {};
  var cur = null;

  // connection state
  var gen = 0, peer = null, conn = null, call = null, mediaUp = false, authed = false;
  var connectTimer = null, retryTimer = null, retryCount = 0, pingTimer = null, statsTimer = null, dcTimer = null;
  var lastPong = 0, rtt = null, camState = null, events = [];
  var audioCtx = null, silentTrack = null, micStream = null, talking = false, soundOn = false;
  var lastBytes = 0, relay = null, frameSize = '';

  function saveCams() { L.save(CAMS_KEY, cams); }
  function findCam(room) { for (var i = 0; i < cams.length; i++) if (cams[i].room === room) return cams[i]; return null; }
  function upsertCam(c) {
    var ex = findCam(c.room);
    if (ex) { ex.name = c.name || ex.name; ex.ice = c.ice; saveCams(); return ex; }
    var rec = { room: c.room, name: c.name || 'Camera', ice: c.ice || null, pin: null, added: Date.now(), last: null };
    cams.push(rec);
    saveCams();
    return rec;
  }
  function pinOf(c) { return c.pin || sessionPins[c.room] || null; }
  function camPeerId() { return L.PEER_PREFIX + cur.room; }

  // ---- data usage (per day, on this phone) ----
  function today() { var d = new Date(); return d.getFullYear() + '-' + (d.getMonth() + 1) + '-' + d.getDate(); }
  function usage() {
    var u = L.load(USAGE_KEY, null);
    if (!u || u.day !== today()) u = { day: today(), bytes: 0 };
    return u;
  }
  function addUsage(delta) {
    if (delta <= 0) return;
    var u = usage();
    u.bytes += delta;
    L.save(USAGE_KEY, u);
  }
  function fmtMB(bytes) {
    var mb = bytes / 1e6;
    if (mb >= 1000) return (mb / 1000).toFixed(2) + ' GB';
    return (mb < 10 ? mb.toFixed(1) : Math.round(mb)) + ' MB';
  }

  // =====================================================================
  // Routing (hash-based so Android's back button works)
  // =====================================================================
  function route() {
    var h = location.hash;
    if (h.indexOf('#pair=') === 0) {
      var d = L.decodeObj(h.slice(6));
      if (d && d.r) {
        var c = upsertCam({ room: d.r, name: d.n, ice: d.i || null });
        history.replaceState(null, '', 'viewer.html#cam=' + c.room);
        L.toast('Camera added');
        openLive(c);
        return;
      }
      history.replaceState(null, '', 'viewer.html');
      L.toast('That pairing link is broken');
    }
    if (h.indexOf('#cam=') === 0) {
      var cam = findCam(h.slice(5));
      if (cam) { if (cur !== cam || $('#liveView').hidden) openLive(cam); return; }
    }
    closeLive();
    showList();
  }
  window.addEventListener('hashchange', route);

  // =====================================================================
  // List
  // =====================================================================
  function showList() {
    $('#liveView').hidden = true;
    $('#listView').hidden = false;
    var list = $('#camList');
    $('#emptyState').hidden = !!cams.length;
    list.hidden = !cams.length;
    list.innerHTML = '<div class="list">' + cams.map(function (c) {
      return '<div class="list-row">' +
        '<a class="row grow" href="#cam=' + L.esc(c.room) + '" style="text-decoration:none;gap:12px" data-open="' + L.esc(c.room) + '">' +
        '<span class="icon-tile">' + L.icon('video') + '</span>' +
        '<span class="grow stack-4"><span class="body truncate">' + L.esc(c.name) + '</span>' +
        '<span class="small muted">' + (c.last ? 'Watched ' + L.ago(c.last) : 'Tap to watch') + '</span></span>' +
        '<span class="muted">' + L.icon('chevron') + '</span></a></div>';
    }).join('') + '</div>';
    var u = usage();
    $('#usageLine').textContent = u.bytes ? fmtMB(u.bytes) + ' of data used for video today' : '';
  }

  $('#camList').addEventListener('click', function (e) {
    if (e.target.closest('[data-open]')) ensureAudio(); // tap unlocks audio for later
  });
  function openAdd() {
    $('#addLink').value = '';
    $('#addErr').textContent = '';
    L.openSheet('addSheet');
  }
  $('#btnAdd').addEventListener('click', openAdd);
  $('#btnAddEmpty').addEventListener('click', openAdd);
  $('#addOk').addEventListener('click', function () {
    var v = $('#addLink').value.trim(), i = v.indexOf('#pair=');
    var d = i >= 0 ? L.decodeObj(v.slice(i + 6)) : null;
    if (!d || !d.r) { $('#addErr').textContent = 'That doesn\'t look like a Lookout pairing link.'; return; }
    var c = upsertCam({ room: d.r, name: d.n, ice: d.i || null });
    L.closeSheet('addSheet');
    ensureAudio();
    location.hash = 'cam=' + c.room;
  });

  // =====================================================================
  // Live view
  // =====================================================================
  function openLive(c) {
    cur = c;
    cur.last = Date.now();
    saveCams();
    $('#listView').hidden = true;
    $('#liveView').hidden = false;
    $('#liveName').textContent = c.name;
    camState = null;
    events = [];
    renderEvents();
    renderState();
    renderStats();
    window.scrollTo(0, 0);
    connect();
  }

  function closeLive() {
    if (!cur) return;
    gen++;
    teardown();
    clearTimeout(retryTimer);
    cur = null;
    var v = $('#video');
    v.srcObject = null;
  }

  $('#btnBack').addEventListener('click', function () {
    location.hash = '';
  });

  // ---- overlay ----
  function overlay(kind, title, text, opts) {
    var o = $('#overlay');
    if (!kind) { o.hidden = true; return; }
    o.hidden = false;
    $('#ovSpin').hidden = kind !== 'busy';
    $('#ovTitle').textContent = title || '';
    $('#ovText').textContent = text || '';
    $('#btnRetry').hidden = !(opts && opts.retry);
    $('#btnEnterPin').hidden = !(opts && opts.pin);
  }
  function setPill(kind, text) {
    $('#livePill').className = 'pill' + (kind === 'live' ? ' ok' : kind === 'bad' ? ' bad' : '');
    $('#liveDot').className = 'dot ' + (kind || '');
    $('#liveText').textContent = text;
  }

  $('#btnRetry').addEventListener('click', function () { retryCount = 0; connect(); });
  $('#btnEnterPin').addEventListener('click', function () { askPin(''); });

  // ---- PIN ----
  var pinCb = null;
  function askPin(err) {
    $('#pinFor').textContent = 'The PIN you set on "' + cur.name + '".';
    $('#pinErr').textContent = err || '';
    $('#pinInput').value = '';
    L.openSheet('pinSheet');
    setTimeout(function () { $('#pinInput').focus(); }, 250);
  }
  function submitPin() {
    var p = $('#pinInput').value.trim();
    if (!/^\d{4,8}$/.test(p)) { $('#pinErr').textContent = 'The PIN is 4 to 8 digits.'; return; }
    sessionPins[cur.room] = p;
    cur.pin = $('#pinRemember').checked ? p : null;
    saveCams();
    L.closeSheet('pinSheet');
    ensureAudio();
    retryCount = 0;
    connect();
  }
  $('#pinOk').addEventListener('click', submitPin);
  $('#pinInput').addEventListener('keydown', function (e) { if (e.key === 'Enter') submitPin(); });
  $('#pinCancel').addEventListener('click', function () {
    L.closeSheet('pinSheet');
    if (!authed) overlay('info', 'PIN needed', 'Enter the camera\'s PIN to start watching.', { pin: true });
  });

  // =====================================================================
  // Connection
  // =====================================================================
  function ensureAudio() {
    if (!audioCtx) {
      var AC = window.AudioContext || window.webkitAudioContext;
      if (AC) audioCtx = new AC();
    }
    if (audioCtx && audioCtx.state === 'suspended') audioCtx.resume().catch(function () {});
    return audioCtx;
  }
  function makeSilentStream() {
    var ctx = ensureAudio();
    if (!ctx) return new MediaStream();
    silentTrack = ctx.createMediaStreamDestination().stream.getAudioTracks()[0];
    return new MediaStream([silentTrack]);
  }

  function teardown() {
    clearTimeout(connectTimer);
    clearTimeout(dcTimer);
    clearInterval(pingTimer);
    clearInterval(statsTimer);
    if (talking) stopTalk(true);
    try { if (call) call.close(); } catch (e) {}
    try { if (conn) conn.close(); } catch (e) {}
    try { if (peer) peer.destroy(); } catch (e) {}
    call = conn = peer = null;
    mediaUp = false;
    authed = false;
    lastBytes = 0;
    stallReads = noFrameReads = 0;
    lastDecoded = null;
    lastTime = -1;
    rtt = null;
  }

  function connect() {
    if (!cur) return;
    var g = ++gen;
    clearTimeout(retryTimer);
    teardown();
    if (!window.RTCPeerConnection) {
      overlay('info', 'This browser can\'t play live video', 'Open Lookout in an up-to-date Chrome.');
      setPill('bad', 'Unsupported');
      return;
    }
    if (!pinOf(cur)) {
      setPill('', 'Locked');
      overlay('info', 'PIN needed', 'Enter the camera\'s PIN to start watching.', { pin: true });
      askPin('');
      return;
    }
    setPill('warn', 'Connecting');
    overlay('busy', retryCount ? 'Reconnecting…' : 'Connecting…', '');
    connectTimer = setTimeout(function () { if (g === gen && !mediaUp) fail(authed ? 'ice' : 'timeout'); }, 30000);
    L.getIce(cur.ice).then(function (ice) { if (g === gen) startPeerConn(g, ice); });
  }

  function startPeerConn(g, ice) {
    var p = new Peer({ config: L.rtcConfig(ice), debug: 1 });
    peer = p;
    p.on('open', function () {
      if (g !== gen) return;
      var c = p.connect(camPeerId(), { reliable: true, serialization: 'json' });
      conn = c;
      c.on('data', function (d) { if (g === gen) onData(d); });
      c.on('close', function () { if (g === gen) fail('lost'); });
      // Per-message errors shouldn't kill the stream; a real drop shows up as close or a ping timeout.
      c.on('error', function (e) { console.warn('[conn]', e && e.type, e && e.message); });
    });
    p.on('call', function (incoming) {
      if (g !== gen) return;
      // The call can arrive just before the "hello" message, so only the caller's ID is checked.
      if (incoming.peer !== camPeerId()) { try { incoming.close(); } catch (e) {} return; }
      onCall(incoming, g);
    });
    p.on('error', function (err) {
      if (g !== gen) return;
      console.warn('[peer]', err.type, err.message);
      if (err.type === 'peer-unavailable') fail('offline');
      else if (err.type === 'browser-incompatible') fail('unsupported');
      else if (!mediaUp) fail('network');
    });
    p.on('disconnected', function () {
      // Losing the signalling server doesn't matter once video is flowing.
      if (g !== gen || mediaUp) return;
      try { p.reconnect(); } catch (e) {}
    });
  }

  function fail(reason) {
    if (!cur) return;
    var wasUp = mediaUp;
    teardown();
    gen++;
    var delay = Math.min(30000, 2000 * Math.pow(1.5, retryCount));
    retryCount++;
    var siteCfg = window.LOOKOUT_CONFIG || {};
    var hasRelay = (cur.ice && cur.ice.length) || !!siteCfg.meteredKey;
    var title, text, auto = true;
    if (reason === 'offline') {
      title = 'Camera is offline';
      text = 'Make sure Lookout is open on the camera phone and it has internet.';
      setPill('bad', 'Offline');
    } else if (reason === 'ice' || reason === 'timeout') {
      title = 'Can\'t reach the camera';
      text = hasRelay
        ? 'The network is blocking the video. Retrying…'
        : 'Your mobile network may be blocking direct video. If this keeps happening, add a relay server in the camera\'s Advanced settings.';
      setPill('warn', 'Retrying');
    } else if (reason === 'unsupported') {
      title = 'This browser can\'t play live video'; text = 'Open Lookout in an up-to-date Chrome.'; auto = false;
      setPill('bad', 'Unsupported');
    } else {
      title = wasUp ? 'Connection dropped' : 'Can\'t connect';
      text = wasUp ? 'Reconnecting…' : 'Check your internet connection. Retrying…';
      if (wasUp) delay = 800;
      setPill('warn', 'Reconnecting');
    }
    overlay(wasUp ? 'busy' : 'info', title, text, { retry: !wasUp });
    if (auto) retryTimer = setTimeout(connect, delay);
  }

  function send(msg) { try { if (conn && conn.open) conn.send(msg); } catch (e) {} }
  function cmd(k, v) { send({ t: 'cmd', k: k, v: v }); }

  function onData(d) {
    if (!d || typeof d !== 'object') return;
    switch (d.t) {
      case 'challenge':
        var pin = pinOf(cur);
        if (!pin) { askPin(''); return; }
        L.pinProof(d.nonce, pin, cur.room).then(function (proof) { send({ t: 'auth', proof: proof }); });
        break;
      case 'hello':
        authed = true;
        lastPong = Date.now();
        if (d.name && d.name !== cur.name) { cur.name = d.name; saveCams(); $('#liveName').textContent = d.name; }
        camState = d.s;
        renderState();
        overlay('busy', 'Starting video…', '');
        startPing();
        break;
      case 'denied':
        delete sessionPins[cur.room];
        cur.pin = null;
        saveCams();
        gen++;
        teardown();
        setPill('bad', 'Wrong PIN');
        overlay('info', 'Wrong PIN', '', { pin: true });
        askPin('Wrong PIN. ' + d.left + ' ' + (d.left === 1 ? 'try' : 'tries') + ' left before the camera locks for 10 minutes.');
        break;
      case 'locked':
        gen++;
        teardown();
        clearTimeout(retryTimer);
        var until = new Date(d.until || Date.now() + 600000);
        setPill('bad', 'Locked');
        overlay('info', 'Camera locked', 'Too many wrong PINs. Try again after ' + L.clock(until).slice(0, 5) + '.', { retry: true });
        break;
      case 'state':
      case 'pong':
        if (d.t === 'pong') { lastPong = Date.now(); rtt = Date.now() - d.ts; }
        camState = d.s;
        renderState();
        renderStats();
        break;
      case 'event':
        addEvent(d.ev, d.initial);
        break;
      case 'note':
        L.toast(d.msg);
        break;
    }
  }

  function onCall(c, g) {
    call = c;
    c.answer(makeSilentStream());
    c.on('stream', function (s) {
      if (g !== gen) return;
      var v = $('#video');
      if (v.srcObject !== s) v.srcObject = s;
      v.muted = !soundOn;
      var p = v.play();
      if (p && p.catch) p.catch(function () { soundOn = false; v.muted = true; renderDock(); v.play().catch(function () {}); });
      mediaUp = true;
      retryCount = 0;
      clearTimeout(connectTimer);
      overlay(null);
      setPill('live', 'Live');
      startStats();
    });
    c.on('close', function () { if (g === gen) fail('lost'); });
    c.on('error', function () { if (g === gen) fail('lost'); });
    var pc = c.peerConnection;
    if (pc) {
      pc.addEventListener('iceconnectionstatechange', function () {
        if (g !== gen) return;
        var s = pc.iceConnectionState;
        if (s === 'failed') fail('ice');
        else if (s === 'disconnected') {
          setPill('warn', 'Weak signal');
          clearTimeout(dcTimer);
          dcTimer = setTimeout(function () { if (g === gen && pc.iceConnectionState === 'disconnected') fail('lost'); }, 8000);
        } else if (s === 'connected' || s === 'completed') {
          clearTimeout(dcTimer);
          if (mediaUp) setPill('live', 'Live');
        }
      });
    }
  }

  function startPing() {
    clearInterval(pingTimer);
    pingTimer = setInterval(function () {
      send({ t: 'ping', ts: Date.now() });
      if (Date.now() - lastPong > 16000) fail('lost');
    }, 4000);
    send({ t: 'ping', ts: Date.now() });
  }

  function startStats() {
    clearInterval(statsTimer);
    statsTimer = setInterval(readStats, 2000);
    readStats();
  }

  function readStats() {
    var pc = call && call.peerConnection;
    if (!pc || !pc.getStats) return;
    pc.getStats().then(function (rep) {
      var bytes = 0, pairId = null, w = 0, h = 0, decoded = null;
      rep.forEach(function (s) {
        if (s.type === 'inbound-rtp' || s.type === 'outbound-rtp') bytes += (s.type === 'inbound-rtp' ? s.bytesReceived : s.bytesSent) || 0;
        if (s.type === 'inbound-rtp' && (s.kind === 'video' || s.mediaType === 'video')) {
          w = s.frameWidth || 0; h = s.frameHeight || 0;
          if (typeof s.framesDecoded === 'number') decoded = s.framesDecoded;
        }
        if (s.type === 'transport' && s.selectedCandidatePairId) pairId = s.selectedCandidatePairId;
      });
      if (!pairId) rep.forEach(function (s) { if (s.type === 'candidate-pair' && s.state === 'succeeded' && (s.nominated || s.selected)) pairId = s.id; });
      var pair = pairId ? rep.get(pairId) : null;
      if (pair) {
        var lc = rep.get(pair.localCandidateId), rc = rep.get(pair.remoteCandidateId);
        relay = !!((lc && lc.candidateType === 'relay') || (rc && rc.candidateType === 'relay'));
        if (pair.currentRoundTripTime && !rtt) rtt = Math.round(pair.currentRoundTripTime * 1000);
      }
      addUsage(bytes - lastBytes);
      lastBytes = bytes;
      frameSize = w && h ? w + '×' + h : '';
      renderStats();
      checkStall(decoded);
    }).catch(function () {});
  }

  // Frozen-picture watchdog (runs every stats read, ~2 s).
  // Frames arriving but the picture not moving → re-attach the stream to the player.
  // No frames arriving at all for ~14 s → reconnect.
  var stallReads = 0, noFrameReads = 0, lastDecoded = null, lastTime = -1;
  function checkStall(decoded) {
    var v = $('#video');
    if (!mediaUp || document.visibilityState !== 'visible') { stallReads = noFrameReads = 0; lastDecoded = null; lastTime = -1; return; }
    var gotFrames = decoded == null || lastDecoded == null || decoded > lastDecoded;
    lastDecoded = decoded;
    noFrameReads = gotFrames ? 0 : noFrameReads + 1;
    if (noFrameReads >= 7) { noFrameReads = 0; console.warn('[watchdog] no video frames, reconnecting'); fail('lost'); return; }
    var t = v.currentTime;
    var frozen = gotFrames && (v.paused || t === lastTime);
    lastTime = t;
    stallReads = frozen ? stallReads + 1 : 0;
    if (stallReads === 2) {
      console.warn('[watchdog] picture frozen, re-attaching');
      var s = v.srcObject;
      v.srcObject = null;
      v.srcObject = s;
      kickVideo();
    } else if (stallReads >= 5) {
      stallReads = 0;
      console.warn('[watchdog] still frozen, reconnecting');
      fail('lost');
    }
  }

  // =====================================================================
  // Rendering
  // =====================================================================
  function renderStats() {
    var up = mediaUp;
    $('#stPath').textContent = !up ? 'Not connected' : relay === null ? 'Connected' : relay ? 'Via relay' : 'Direct';
    $('#stRtt').hidden = !(up && rtt);
    if (rtt) $('#stRtt').textContent = rtt + ' ms';
    $('#stData').textContent = fmtMB(usage().bytes) + ' today';
    var b = camState && camState.bat;
    $('#stBat').hidden = !b;
    if (b) {
      $('#stBat').textContent = 'Battery ' + b.level + '%' + (b.charging ? '' : ' · unplugged');
      $('#stBat').className = 'pill tnum' + (!b.charging ? ' warn' : '');
    }
  }

  function renderDock() {
    var s = camState || {}, live = mediaUp;
    $('#cSound').classList.toggle('on', soundOn);
    $('#cSoundIco').innerHTML = L.icon(soundOn ? 'sound' : 'mute');
    $('#cSoundLbl').textContent = soundOn ? 'Sound on' : 'Sound';
    $('#cSound').disabled = !live;
    $('#cTalk').classList.toggle('talking', talking);
    $('#cTalkLbl').textContent = talking ? 'Stop' : 'Talk';
    $('#cTalk').disabled = !live;
    $('#cSnap').disabled = !live;
    $('#cFlip').disabled = !live || !s.flipOk;
    $('#cTorch').disabled = !live || !s.torchOk;
    $('#cTorch').classList.toggle('on', !!s.torch);
    $('#talkFlash').hidden = !talking;
  }

  function renderState() {
    var s = camState;
    renderDock();
    var enabled = !!s && authed;
    $('#armSw').disabled = !enabled;
    $('#sens').disabled = !enabled;
    L.$$('#qualSeg button').forEach(function (b) { b.disabled = !enabled; });
    if (!s) { $('#motionSub').textContent = '—'; $('#zoomWrap').hidden = true; $('#btnTgSnap').hidden = true; return; }
    $('#armSw').checked = !!s.armed;
    if (document.activeElement !== $('#sens')) $('#sens').value = s.sens;
    $('#sensVal').textContent = s.sens;
    $('#sensWrap').hidden = !s.armed;
    var sub = s.armed ? 'On' : 'Off';
    if (s.last) sub += ' · last motion ' + L.ago(s.last);
    if (s.armed && s.tg) sub += ' · Telegram alerts';
    $('#motionSub').textContent = sub;
    L.$$('#qualSeg button').forEach(function (b) { b.classList.toggle('on', b.getAttribute('data-q') === s.q); });
    var q = L.QUALITY[s.q];
    if (q) $('#qualHint').textContent = (frameSize || (q.w + '×' + q.h)) + ' · about ' + L.mbPerHour(q.kbps) + ' MB per hour of watching';
    $('#zoomWrap').hidden = !s.zoom;
    if (s.zoom && document.activeElement !== $('#zoom')) {
      var z = $('#zoom');
      z.min = s.zoom.min; z.max = s.zoom.max; z.step = s.zoom.step; z.value = s.zoom.value;
      $('#zoomVal').textContent = (+s.zoom.value).toFixed(1) + '×';
    }
    $('#btnTgSnap').hidden = !s.tg;
  }

  function addEvent(ev, initial) {
    if (!ev || events.some(function (e) { return e.id === ev.id; })) return;
    events.unshift(ev);
    events.sort(function (a, b) { return b.t - a.t; });
    if (events.length > 24) events.length = 24;
    renderEvents();
    if (!initial) {
      var f = $('#motionFlash');
      f.hidden = false;
      clearTimeout(addEvent.t);
      addEvent.t = setTimeout(function () { f.hidden = true; }, 6000);
      if (navigator.vibrate) try { navigator.vibrate([120, 80, 120]); } catch (e) {}
    }
  }

  function renderEvents() {
    $('#eventsWrap').hidden = !events.length;
    $('#eventsCount').textContent = events.length ? events.length + ' saved on camera' : '';
    $('#events').innerHTML = events.map(function (ev) {
      return '<button class="thumb" data-ev="' + L.esc(ev.id) + '"><img src="' + ev.thumb + '" alt="">' +
        '<span class="tiny muted tnum">' + L.clock(new Date(ev.t)).slice(0, 5) + ' · ' + L.ago(ev.t) + '</span></button>';
    }).join('');
  }

  var openEv = null;
  $('#events').addEventListener('click', function (e) {
    var b = e.target.closest('[data-ev]');
    if (!b) return;
    var id = b.getAttribute('data-ev');
    openEv = events.filter(function (x) { return x.id === id; })[0];
    if (!openEv) return;
    $('#evImg').src = openEv.thumb;
    $('#evTime').textContent = L.stamp(new Date(openEv.t));
    L.openSheet('evSheet');
  });
  $('#evSave').addEventListener('click', function () {
    if (!openEv) return;
    download(openEv.thumb, 'lookout-motion-' + L.fileStamp(new Date(openEv.t)) + '.jpg');
  });

  // =====================================================================
  // Controls
  // =====================================================================
  $('#cSound').addEventListener('click', function () {
    ensureAudio();
    soundOn = !soundOn;
    var v = $('#video');
    v.muted = !soundOn;
    if (soundOn) v.play().catch(function () {});
    if (soundOn && camState && !camState.mic) L.toast('The camera\'s microphone is off');
    renderDock();
  });

  function audioSender() {
    var pc = call && call.peerConnection;
    if (!pc) return null;
    var tr = pc.getTransceivers ? pc.getTransceivers() : [];
    for (var i = 0; i < tr.length; i++) {
      var k = (tr[i].receiver && tr[i].receiver.track && tr[i].receiver.track.kind) || (tr[i].sender.track && tr[i].sender.track.kind);
      if (k === 'audio') return tr[i].sender;
    }
    var s = pc.getSenders();
    for (var j = 0; j < s.length; j++) if (s[j].track && s[j].track.kind === 'audio') return s[j];
    return null;
  }

  function startTalk() {
    ensureAudio();
    var sender = audioSender();
    if (!sender) { L.toast('Talk isn\'t available on this connection'); return; }
    navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } })
      .then(function (s) {
        micStream = s;
        return sender.replaceTrack(s.getAudioTracks()[0]);
      })
      .then(function () {
        talking = true;
        send({ t: 'talk', on: true });
        renderDock();
      })
      .catch(function (e) {
        L.toast(e && e.name === 'NotAllowedError' ? 'Allow the microphone to talk' : 'Couldn\'t start the microphone');
        stopTalk(true);
      });
  }
  function stopTalk(quiet) {
    var sender = audioSender();
    if (sender && silentTrack) sender.replaceTrack(silentTrack).catch(function () {});
    if (micStream) micStream.getTracks().forEach(function (t) { t.stop(); });
    micStream = null;
    talking = false;
    if (!quiet) send({ t: 'talk', on: false });
    renderDock();
  }
  $('#cTalk').addEventListener('click', function () { if (talking) stopTalk(); else startTalk(); });

  function download(href, name) {
    var a = document.createElement('a');
    a.href = href;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    setTimeout(function () { a.remove(); }, 100);
  }

  $('#cSnap').addEventListener('click', function () {
    var v = $('#video');
    if (!v.videoWidth) return;
    var c = document.createElement('canvas');
    c.width = v.videoWidth; c.height = v.videoHeight;
    c.getContext('2d').drawImage(v, 0, 0);
    var stage = $('#stage');
    stage.animate && stage.animate([{ filter: 'brightness(2)' }, { filter: 'none' }], { duration: 260 });
    c.toBlob(function (b) {
      var url = URL.createObjectURL(b);
      download(url, 'lookout-' + (cur ? cur.name.replace(/[^\w-]+/g, '-').toLowerCase() : 'camera') + '-' + L.fileStamp() + '.jpg');
      setTimeout(function () { URL.revokeObjectURL(url); }, 4000);
      L.toast('Photo saved');
    }, 'image/jpeg', 0.92);
  });

  $('#cFlip').addEventListener('click', function () { cmd('flip'); L.toast('Switching camera…'); });
  $('#cTorch').addEventListener('click', function () { cmd('torch', !(camState && camState.torch)); });
  $('#armSw').addEventListener('change', function (e) { cmd('armed', e.target.checked); });
  $('#sens').addEventListener('input', function (e) { $('#sensVal').textContent = e.target.value; });
  $('#sens').addEventListener('change', function (e) { cmd('sens', +e.target.value); });
  L.$$('#qualSeg button').forEach(function (b) {
    b.addEventListener('click', function () {
      cmd('quality', b.getAttribute('data-q'));
      L.$$('#qualSeg button').forEach(function (x) { x.classList.toggle('on', x === b); });
    });
  });
  var zoomT = null;
  $('#zoom').addEventListener('input', function (e) {
    $('#zoomVal').textContent = (+e.target.value).toFixed(1) + '×';
    clearTimeout(zoomT);
    zoomT = setTimeout(function () { cmd('zoom', +e.target.value); }, 120);
  });
  $('#btnTgSnap').addEventListener('click', function () { cmd('tgsnap'); L.toast('Asking the camera…'); });

  $('#btnForgetPin').addEventListener('click', function () {
    if (!cur) return;
    cur.pin = null;
    delete sessionPins[cur.room];
    saveCams();
    L.toast('PIN forgotten on this phone');
  });
  $('#btnRemove').addEventListener('click', function () {
    if (!cur || !confirm('Remove "' + cur.name + '" from this phone?')) return;
    var room = cur.room;
    closeLive();
    cams = cams.filter(function (c) { return c.room !== room; });
    saveCams();
    location.hash = '';
  });

  // Real fullscreen where the browser allows it; iPhone uses the native video player;
  // anything else gets a CSS full-window mode so the button always does something.
  function lockLandscape() { try { screen.orientation.lock('landscape').catch(function () {}); } catch (e) {} }
  function setPseudo(on) {
    $('#stage').classList.toggle('pseudo-full', on);
    document.body.style.overflow = on ? 'hidden' : '';
    if (on) lockLandscape();
  }
  function toggleFull() {
    var st = $('#stage'), v = $('#video');
    if (st.classList.contains('pseudo-full')) { setPseudo(false); return; }
    var fsEl = document.fullscreenElement || document.webkitFullscreenElement;
    if (fsEl) {
      var exit = document.exitFullscreen || document.webkitExitFullscreen;
      try { exit.call(document); } catch (e) {}
      try { screen.orientation.unlock(); } catch (e) {}
      return;
    }
    var req = st.requestFullscreen || st.webkitRequestFullscreen;
    if (req) {
      try {
        var p = req.call(st);
        if (p && p.then) { p.then(lockLandscape).catch(function () { fallback(); }); return; }
        lockLandscape();
        return;
      } catch (e) {}
    }
    fallback();
    function fallback() {
      if (v.webkitEnterFullscreen && !req) { try { v.webkitEnterFullscreen(); return; } catch (e) {} }
      setPseudo(true);
    }
  }
  // Phones often pause the <video> when leaving fullscreen, rotating, or closing
  // iPhone's native player. The stream is still alive, so just start playback again.
  function kickVideo() {
    var v = $('#video');
    if (!mediaUp || !v.srcObject) return;
    if (v.paused || v.ended) {
      var p = v.play();
      if (p && p.catch) p.catch(function () {
        // Autoplay with sound can be refused outside a tap; fall back to muted.
        v.muted = true; soundOn = false; renderDock();
        v.play().catch(function () {});
      });
    }
  }
  function kickSoon() { setTimeout(kickVideo, 250); setTimeout(kickVideo, 1200); }
  function onFsChange() {
    if (!(document.fullscreenElement || document.webkitFullscreenElement)) {
      try { screen.orientation.unlock(); } catch (e) {}
    }
    kickSoon();
  }
  document.addEventListener('fullscreenchange', onFsChange);
  document.addEventListener('webkitfullscreenchange', onFsChange);
  $('#video').addEventListener('webkitendfullscreen', kickSoon);
  $('#video').addEventListener('pause', function () { if (mediaUp) kickSoon(); });
  window.addEventListener('orientationchange', kickSoon);
  window.addEventListener('pageshow', kickSoon);
  $('#btnFull').addEventListener('click', toggleFull);
  $('#video').addEventListener('dblclick', toggleFull);

  // Reconnect fast when the phone comes back from the background or the network changes.
  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState !== 'visible' || !cur) return;
    if (!mediaUp) { retryCount = 0; connect(); } else { stallReads = 0; kickSoon(); }
  });
  window.addEventListener('online', function () { if (cur && !mediaUp) { retryCount = 0; connect(); } });

  setInterval(function () {
    $('#stageClock').textContent = L.clock();
    if (cur && events.length && new Date().getSeconds() % 20 === 0) renderEvents();
  }, 1000);

  route();
})();
