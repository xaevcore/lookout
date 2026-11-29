/* Lookout — shared helpers (camera + viewer) */
(function () {
  'use strict';

  var PEER_PREFIX = 'lookout-v1-';

  var DEFAULT_ICE = [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
    { urls: 'stun:stun.cloudflare.com:3478' }
  ];

  // Video presets. kbps drives the sender bitrate cap and the data estimate.
  var QUALITY = {
    low:  { label: 'Low',    w: 640,  h: 360, fps: 12, kbps: 350 },
    med:  { label: 'Medium', w: 960,  h: 540, fps: 15, kbps: 800 },
    high: { label: 'High',   w: 1280, h: 720, fps: 24, kbps: 1600 }
  };

  function mbPerHour(kbps) { return Math.round(kbps * 3600 / 8 / 1000); }

  // ---- storage (never throws) ----
  function load(key, fallback) {
    try {
      var raw = localStorage.getItem(key);
      return raw ? JSON.parse(raw) : fallback;
    } catch (e) { return fallback; }
  }
  function save(key, value) {
    try { localStorage.setItem(key, JSON.stringify(value)); return true; } catch (e) { return false; }
  }

  // ---- ids / crypto ----
  var ALPHA = 'abcdefghijkmnpqrstuvwxyz23456789';
  function randomId(len) {
    var bytes = new Uint8Array(len);
    crypto.getRandomValues(bytes);
    var out = '';
    for (var i = 0; i < len; i++) out += ALPHA[bytes[i] % ALPHA.length];
    return out;
  }

  function sha256hex(str) {
    var data = new TextEncoder().encode(str);
    return crypto.subtle.digest('SHA-256', data).then(function (buf) {
      var arr = new Uint8Array(buf), hex = '';
      for (var i = 0; i < arr.length; i++) hex += ('0' + arr[i].toString(16)).slice(-2);
      return hex;
    });
  }

  // Proof the viewer knows the PIN without ever sending it.
  function pinProof(nonce, pin, room) { return sha256hex(nonce + '|' + pin + '|' + room); }

  // ---- base64url JSON (UTF-8 safe) ----
  function encodeObj(obj) {
    var bytes = new TextEncoder().encode(JSON.stringify(obj)), bin = '';
    for (var i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }
  function decodeObj(str) {
    try {
      var b64 = str.replace(/-/g, '+').replace(/_/g, '/');
      while (b64.length % 4) b64 += '=';
      var bin = atob(b64), bytes = new Uint8Array(bin.length);
      for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      return JSON.parse(new TextDecoder().decode(bytes));
    } catch (e) { return null; }
  }

  function baseUrl() {
    return location.origin + location.pathname.replace(/[^\/]*$/, '');
  }

  // The pairing link lives in the #fragment, so it is never sent to any server.
  function pairLink(room, name, ice) {
    var payload = { r: room, n: name };
    if (ice && ice.length) payload.i = ice;
    return baseUrl() + 'viewer.html#pair=' + encodeObj(payload);
  }

  function iceServers(custom) {
    return (custom && custom.length) ? DEFAULT_ICE.concat(custom) : DEFAULT_ICE.slice();
  }

  // Fetch relay (TURN) servers from Metered if configured; cached for 30 minutes.
  var relayCache = null, relayCacheAt = 0;
  function fetchRelay() {
    var c = window.LOOKOUT_CONFIG || {};
    if (!c.meteredApp || !c.meteredKey) return Promise.resolve([]);
    if (relayCache && Date.now() - relayCacheAt < 1800000) return Promise.resolve(relayCache);
    var ctrl = window.AbortController ? new AbortController() : null;
    var timer = ctrl ? setTimeout(function () { ctrl.abort(); }, 6000) : null;
    var url = 'https://' + c.meteredApp + '.metered.live/api/v1/turn/credentials?apiKey=' + encodeURIComponent(c.meteredKey);
    return fetch(url, { signal: ctrl ? ctrl.signal : undefined }).then(function (r) { return r.json(); }).then(function (list) {
      clearTimeout(timer);
      if (!Array.isArray(list)) throw new Error('bad relay response');
      relayCache = list.filter(function (s) { return s && s.urls; });
      relayCacheAt = Date.now();
      return relayCache;
    }).catch(function (e) {
      clearTimeout(timer);
      console.warn('[relay] unavailable', e && e.message);
      return relayCache || [];
    });
  }
  // Full ICE list: public STUN + Metered relay + any servers pasted on the camera.
  function getIce(custom) {
    return fetchRelay().then(function (relay) { return iceServers((custom || []).concat(relay)); });
  }
  function rtcConfig(ice) {
    var cfg = { iceServers: ice };
    if (/[?&]relay=1/.test(location.search)) cfg.iceTransportPolicy = 'relay'; // test mode: relay only
    return cfg;
  }

  function parseIce(text) {
    text = (text || '').trim();
    if (!text) return { ok: true, value: null };
    try {
      var v = JSON.parse(text);
      if (v && v.iceServers) v = v.iceServers;
      if (!Array.isArray(v)) v = [v];
      for (var i = 0; i < v.length; i++) {
        if (!v[i] || !v[i].urls) return { ok: false, error: 'Each server needs a "urls" field.' };
      }
      return { ok: true, value: v };
    } catch (e) {
      return { ok: false, error: 'That isn\'t valid JSON.' };
    }
  }

  // ---- time ----
  function pad(n) { return (n < 10 ? '0' : '') + n; }
  function clock(d) {
    d = d || new Date();
    return pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds());
  }
  function stamp(d) {
    d = d || new Date();
    return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' + clock(d);
  }
  function fileStamp(d) {
    d = d || new Date();
    return '' + d.getFullYear() + pad(d.getMonth() + 1) + pad(d.getDate()) + '-' +
      pad(d.getHours()) + pad(d.getMinutes()) + pad(d.getSeconds());
  }
  function ago(ts) {
    var s = Math.max(0, Math.round((Date.now() - ts) / 1000));
    if (s < 60) return s + 's ago';
    var m = Math.round(s / 60);
    if (m < 60) return m + 'm ago';
    var h = Math.round(m / 60);
    if (h < 24) return h + 'h ago';
    return Math.round(h / 24) + 'd ago';
  }
  function duration(ms) {
    var s = Math.floor(ms / 1000), h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60);
    if (h) return h + 'h ' + m + 'm';
    if (m) return m + 'm';
    return s + 's';
  }
  function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

  // ---- DOM ----
  function $(sel, root) { return (root || document).querySelector(sel); }
  function $$(sel, root) { return Array.prototype.slice.call((root || document).querySelectorAll(sel)); }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  var toastTimer = null;
  function toast(msg, ms) {
    var el = $('#toast');
    if (!el) {
      el = document.createElement('div');
      el.id = 'toast';
      el.className = 'toast';
      el.setAttribute('role', 'status');
      document.body.appendChild(el);
    }
    el.textContent = msg;
    el.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { el.classList.remove('show'); }, ms || 2600);
  }

  function copyText(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      return navigator.clipboard.writeText(text).then(function () { return true; }, function () { return fallback(); });
    }
    return Promise.resolve(fallback());
    function fallback() {
      var ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      var ok = false;
      try { ok = document.execCommand('copy'); } catch (e) {}
      ta.remove();
      return ok;
    }
  }

  function openSheet(id) {
    var s = document.getElementById(id);
    if (!s) return;
    s.hidden = false;
    requestAnimationFrame(function () { s.classList.add('open'); });
  }
  function closeSheet(id) {
    var s = document.getElementById(id);
    if (!s) return;
    s.classList.remove('open');
    setTimeout(function () { s.hidden = true; }, 220);
  }
  document.addEventListener('click', function (e) {
    var t = e.target.closest ? e.target.closest('[data-close]') : null;
    if (t) closeSheet(t.getAttribute('data-close'));
  });

  // ---- icons (stroke, 24 grid) ----
  var P = {
    back: '<path d="m15 18-6-6 6-6"/>',
    sound: '<path d="M11 5 6 9H2v6h4l5 4V5z"/><path d="M15.5 8.5a5 5 0 0 1 0 7"/><path d="M19 5a10 10 0 0 1 0 14"/>',
    mute: '<path d="M11 5 6 9H2v6h4l5 4V5z"/><path d="m22 9-6 6"/><path d="m16 9 6 6"/>',
    mic: '<rect x="9" y="2" width="6" height="12" rx="3"/><path d="M19 10v2a7 7 0 0 1-14 0v-2"/><path d="M12 19v3"/>',
    snap: '<path d="M14.5 4h-5L7 7H4a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-3l-2.5-3z"/><circle cx="12" cy="13" r="3.5"/>',
    flip: '<path d="M20 11a8 8 0 0 0-14.3-4.9L4 8"/><path d="M4 3v5h5"/><path d="M4 13a8 8 0 0 0 14.3 4.9L20 16"/><path d="M20 21v-5h-5"/>',
    torch: '<path d="M18 6c0 2-2 2-2 4v10a2 2 0 0 1-2 2h-4a2 2 0 0 1-2-2V10c0-2-2-2-2-4V2h12z"/><path d="M6 6h12"/><path d="M12 12v2"/>',
    full: '<path d="M8 3H5a2 2 0 0 0-2 2v3"/><path d="M21 8V5a2 2 0 0 0-2-2h-3"/><path d="M3 16v3a2 2 0 0 0 2 2h3"/><path d="M16 21h3a2 2 0 0 0 2-2v-3"/>',
    plus: '<path d="M12 5v14M5 12h14"/>',
    trash: '<path d="M3 6h18"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6"/><path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/>',
    qr: '<rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><path d="M14 14h3v3h-3zM20 14v.01M14 20h.01M17 17h4v4h-4"/>',
    moon: '<path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"/>',
    sliders: '<path d="M4 21v-7M4 10V3M12 21v-9M12 8V3M20 21v-5M20 12V3M1 14h6M9 8h6M17 16h6"/>',
    video: '<path d="m22 8-6 4 6 4V8Z"/><rect x="2" y="6" width="14" height="12" rx="2"/>',
    eye: '<path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12Z"/><circle cx="12" cy="12" r="3"/>',
    copy: '<rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>',
    motion: '<path d="M22 12h-4l-3 9L9 3l-3 9H2"/>',
    chevron: '<path d="m9 18 6-6-6-6"/>',
    lock: '<rect x="4" y="11" width="16" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/>',
    send: '<path d="m22 2-7 20-4-9-9-4Z"/><path d="M22 2 11 13"/>',
    power: '<path d="M12 2v10"/><path d="M18.4 6.6a9 9 0 1 1-12.8 0"/>',
    close: '<path d="M18 6 6 18M6 6l12 12"/>',
    zoom: '<circle cx="11" cy="11" r="7"/><path d="m21 21-4.3-4.3M11 8v6M8 11h6"/>'
  };
  function icon(name, size) {
    size = size || 20;
    return '<svg width="' + size + '" height="' + size + '" viewBox="0 0 24 24" fill="none" stroke="currentColor" ' +
      'stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + (P[name] || '') + '</svg>';
  }
  function hydrateIcons(root) {
    $$('[data-icon]', root).forEach(function (el) {
      el.innerHTML = icon(el.getAttribute('data-icon'), +el.getAttribute('data-size') || 20) + el.innerHTML;
      el.removeAttribute('data-icon');
    });
  }
  document.addEventListener('DOMContentLoaded', function () { hydrateIcons(document); });

  // ---- PWA ----
  if ('serviceWorker' in navigator && location.protocol === 'https:') {
    window.addEventListener('load', function () { navigator.serviceWorker.register('sw.js').catch(function () {}); });
  }

  window.LO = {
    PEER_PREFIX: PEER_PREFIX, DEFAULT_ICE: DEFAULT_ICE, QUALITY: QUALITY, mbPerHour: mbPerHour,
    load: load, save: save, randomId: randomId, sha256hex: sha256hex, pinProof: pinProof,
    encodeObj: encodeObj, decodeObj: decodeObj, pairLink: pairLink, iceServers: iceServers, parseIce: parseIce,
    getIce: getIce, rtcConfig: rtcConfig,
    clock: clock, stamp: stamp, fileStamp: fileStamp, ago: ago, duration: duration, sleep: sleep,
    $: $, $$: $$, esc: esc, toast: toast, copyText: copyText, openSheet: openSheet, closeSheet: closeSheet,
    icon: icon, hydrateIcons: hydrateIcons
  };
})();
