// ==UserScript==
// @name         Adaption key minter (session / one click)
// @namespace    local.hermes.adaption
// @version      2.0.0
// @description  Mints an Adaption API key with the adaptionlabs.ai session, grabs the org ID, verifies the key against the API, and copies it. Floating button opens the key manager: credits, org id, key list, delete.
// @match        https://adaptionlabs.ai/app/*
// @match        https://adaptionlabs.ai/*
// @run-at       document-start
// @grant        none
// @noframes
// @downloadURL  https://raw.githubusercontent.com/dumbzombies/userscripts/main/scripts/adaption-key-minter.user.js
// @updateURL    https://raw.githubusercontent.com/dumbzombies/userscripts/main/scripts/adaption-key-minter.user.js
// ==/UserScript==

// Adaption's app (/app, Vite SPA) talks to https://api.prod.adaptionlabs.ai/api/v1
// with an OAuth-style bearer JWT kept in sessionStorage (key "access_token"),
// refreshed through POST /auth/refresh (cookie, credentials:include) -> {access_token}.
// CORS from https://adaptionlabs.ai is open for authorization, content-type and
// x-organization-id (verified with OPTIONS 2026-12-17), so no GM grant is needed.
//
// Contract (verified against the app bundle + live 401 probes):
//   GET  /api-keys                          -> [{id, name, keyPrefix, createdAt, lastUsedAt}]
//   POST /api-keys {name, organizationId}   -> {rawKey, id?, ...}   rawKey shown once
//   DELETE /api-keys/{id}                   -> 204/200
//   GET  /organizations/{id}/credits        -> {available, spent}
//   GET  /models (Authorization: Bearer <key>, X-Organization-Id) -> {object:"list", data:[...]}
//        a bogus key answers 401 {"error":"Unauthorized","message":"Invalid or revoked API key"}
//
// Org ID sources, in order: sessionStorage "session-store" (zustand persist:
// state.user.organizations[0].organization_id) -> JWT userId claim -> GET /users/{id}
// -> intercepted /api/v1/organizations/<uuid> URLs (the original badge's trick).
//
// Proof tiers (same doctrine as the Mistral minter):
//   1. readback: GET /api-keys must contain the new key (by id, or keyPrefix = rawKey prefix)
//   2. functional: the RAW key itself must get 200 from GET /models — no credits are spent
// No secret is persisted: the minted key lives in the panel DOM + clipboard only.
//
// UI: matches the Adaption app. Tokens read from the site's own CSS custom
// properties (measured 2026-12-17: bg #fafafa, ink #1a1718, muted #7a7a7a,
// hairline #c4c4c4, CTA #373737 r4, card r8; dark .dark vars yield #1a1718
// surface, #ffffff ink, #7a7a7a hairline). Width min(352px, 100vw - 24px) and a
// max-width:420px media query keep it inside a 360dp phone; hover:none keeps row
// actions visible on touch.

(function () {
  'use strict';

  var API = 'https://api.prod.adaptionlabs.ai/api/v1';
  var TOKEN_KEY = 'access_token';
  var STORE_KEY = 'session-store';
  var ORG_CACHE_KEY = 'akm.org';
  var TOKEN_LEEWAY_S = 30;
  var FETCH_TIMEOUT_MS = 20000;
  var ORG_RE = /\/api\/v1\/organizations\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i;

  var orgId = null;

  function el(tag, attrs, text) {
    var e = document.createElement(tag);
    attrs = attrs || {};
    for (var k in attrs) {
      if (k === 'style') e.style.cssText = attrs[k];
      else e.setAttribute(k, attrs[k]);
    }
    if (text != null) e.textContent = text;
    return e;
  }

  function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

  // ---- org id discovery -----------------------------------------------------------

  function setOrg(id) {
    if (!id || id === orgId) return orgId;
    orgId = id;
    try { localStorage.setItem(ORG_CACHE_KEY, id); } catch (e) {}
    // an intercepted URL can reveal the org before the session store is written —
    // mount the button as soon as the tree exists rather than waiting for the tick
    if (document.body) setTimeout(mount, 0);
    return orgId;
  }

  function seen(url) {
    if (!url) return;
    var m = String(url).match(ORG_RE);
    if (m) setOrg(m[1]);
  }

  function orgFromStore() {
    try {
      var s = JSON.parse(sessionStorage.getItem(STORE_KEY) || 'null');
      var u = s && s.state && s.state.user;
      var orgs = u && (u.organizations || u.organisations);
      if (orgs && orgs.length) return orgs[0].organization_id || orgs[0].id || orgs[0].organizationId || null;
    } catch (e) {}
    return null;
  }

  // ---- token ----------------------------------------------------------------------

  function decodeJwt(t) {
    try {
      var part = String(t).split('.')[1];
      if (!part) return null;
      var b64 = part.replace(/-/g, '+').replace(/_/g, '/');
      while (b64.length % 4) b64 += '=';
      var json = decodeURIComponent(atob(b64).split('').map(function (c) {
        return '%' + ('00' + c.charCodeAt(0).toString(16)).slice(-2);
      }).join(''));
      return JSON.parse(json);
    } catch (e) { return null; }
  }

  function tokenExpired(t) {
    var p = decodeJwt(t);
    return !p || !p.exp || p.exp <= Date.now() / 1000 + TOKEN_LEEWAY_S;
  }

  var refreshing = null;

  function getToken(force) {
    var t = null;
    try { t = sessionStorage.getItem(TOKEN_KEY); } catch (e) {}
    if (!force && t && !tokenExpired(t)) return Promise.resolve(t);
    if (refreshing) return refreshing;
    refreshing = fetch(API + '/auth/refresh', { method: 'POST', credentials: 'include' })
      .then(function (res) {
        if (!res.ok) throw new Error('session rejected (' + res.status + ') — sign in at adaptionlabs.ai and retry');
        return res.json();
      })
      .then(function (d) {
        var nt = d && d.access_token;
        if (!nt) throw new Error('session refresh returned no token — sign in again');
        try { sessionStorage.setItem(TOKEN_KEY, nt); } catch (e) {}
        return nt;
      });
    refreshing = refreshing.then(function (v) { refreshing = null; return v; },
      function (e) { refreshing = null; throw e; });
    return refreshing;
  }

  // ---- API --------------------------------------------------------------------------

  function errFrom(res, j, txt) {
    var msg = '';
    if (j && typeof j === 'object') {
      if (j.message && j.error && String(j.error) !== String(j.message)) msg = j.error + ': ' + j.message;
      else msg = j.message || j.error || '';
    }
    if (!msg) msg = String(txt || '').slice(0, 120);
    var e = new Error(msg || ('HTTP ' + res.status));
    e.status = res.status;
    return e;
  }

  function api(path, opts) {
    opts = opts || {};
    var url = API + path;

    function once(token) {
      var headers = { 'Accept': 'application/json', 'Authorization': 'Bearer ' + token };
      if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
      if (orgId) headers['X-Organization-Id'] = orgId;
      var ctrl = typeof AbortController === 'function' ? new AbortController() : null;
      var timer = setTimeout(function () { if (ctrl) ctrl.abort(); }, FETCH_TIMEOUT_MS);
      return fetch(url, {
        method: opts.method || 'GET',
        headers: headers,
        body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
        credentials: 'omit',
        signal: ctrl ? ctrl.signal : undefined
      }).then(function (res) {
        return res.text().then(function (txt) {
          clearTimeout(timer);
          var j = null;
          try { j = txt ? JSON.parse(txt) : null; } catch (e) {}
          if (!res.ok) throw errFrom(res, j, txt);
          return j;
        });
      }, function (e) {
        clearTimeout(timer);
        if (e && e.name === 'AbortError') throw new Error('timeout — check the connection and retry');
        throw e;
      });
    }

    return getToken(false).then(once).catch(function (e) {
      if (e && e.status === 401) return getToken(true).then(once);
      throw e;
    });
  }

  function listKeys() {
    return api('/api-keys').then(function (d) {
      if (Array.isArray(d)) return d;
      if (d && Array.isArray(d.data)) return d.data;
      if (d && Array.isArray(d.apiKeys)) return d.apiKeys;
      return [];
    });
  }

  function getCredits() {
    return api('/organizations/' + encodeURIComponent(orgId) + '/credits');
  }

  // The functional key test: the raw key itself calls GET /models (no credits spent).
  function testKey(rawKey) {
    var ctrl = typeof AbortController === 'function' ? new AbortController() : null;
    var timer = setTimeout(function () { if (ctrl) ctrl.abort(); }, FETCH_TIMEOUT_MS);
    var headers = { 'Authorization': 'Bearer ' + rawKey };
    if (orgId) headers['X-Organization-Id'] = orgId;
    return fetch(API + '/models', { headers: headers, credentials: 'omit', signal: ctrl ? ctrl.signal : undefined })
      .then(function (res) {
        return res.text().then(function (txt) {
          clearTimeout(timer);
          var j = null;
          try { j = txt ? JSON.parse(txt) : null; } catch (e) {}
          if (!res.ok) {
            var e = errFrom(res, j, txt);
            throw new Error('key rejected (' + res.status + '): ' + e.message);
          }
          var list = j && (j.data || j.models);
          if (!list || typeof list.length !== 'number') throw new Error('models probe returned an unexpected body');
          return { models: list.length };
        });
      }, function (e) {
        clearTimeout(timer);
        if (e && e.name === 'AbortError') throw new Error('timeout — key test did not answer');
        throw e;
      });
  }

  // ---- org resolution (complete chain) ------------------------------------------------

  var orgPromise = null;

  function orgFromToken() {
    return getToken(false).then(function (t) {
      var p = decodeJwt(t);
      if (!p || !p.userId) return null;
      return api('/users/' + encodeURIComponent(p.userId)).then(function (d) {
        var u = (d && d.user) || d;
        var orgs = u && (u.organizations || u.organisations);
        if (orgs && orgs.length) return orgs[0].organization_id || orgs[0].id || orgs[0].organizationId || null;
        return null;
      });
    }).catch(function () { return null; });
  }

  function resolveOrg() {
    if (orgId) return Promise.resolve(orgId);
    var s = orgFromStore();
    if (s) return Promise.resolve(setOrg(s));
    var cached = null;
    try { cached = localStorage.getItem(ORG_CACHE_KEY); } catch (e) {}
    if (cached) return Promise.resolve(setOrg(cached));
    if (!orgPromise) {
      orgPromise = orgFromToken().then(function (o) {
        orgPromise = null;
        return o ? setOrg(o) : null;
      }, function () { orgPromise = null; return null; });
    }
    return orgPromise;
  }

  // ---- clipboard ---------------------------------------------------------------

  function copyText(text) {
    if (navigator.clipboard && navigator.clipboard.writeText)
      return navigator.clipboard.writeText(text).then(function () { return true; }, function () { return legacyCopy(text); });
    return Promise.resolve(legacyCopy(text));
  }
  function legacyCopy(text) {
    var ta = el('textarea', { style: 'position:fixed;opacity:0;top:0;left:0' });
    ta.value = text; document.body.appendChild(ta);
    ta.focus(); ta.select();
    var ok = false;
    try { ok = document.execCommand('copy'); } catch (e) {}
    ta.remove();
    return ok;
  }

  // ---- UI styling -------------------------------------------------------------

  // Design tokens measured from adaptionlabs.ai/app (2026-12-17) — the site's own
  // custom properties are consumed first, measured hexes are fallbacks.
  var CSS = [
    '.vmp{position:fixed;z-index:2147483647;font-family:var(--font-sans,ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif);',
    '  font-size:14px;line-height:1.45;color:var(--typography-primary,#1a1718);-webkit-font-smoothing:antialiased}',
    '.vmp *{box-sizing:border-box;margin:0;padding:0}',
    ':where(.vmp) button{font-family:inherit;background:none;border:0;cursor:pointer;color:inherit}',
    '.vmp-panel{right:12px;bottom:62px;width:min(352px,calc(100vw - 24px));max-height:min(70vh,calc(100vh - 90px));',
    '  overflow:auto;display:none;background:var(--background-secondary,#fafafa);',
    '  border:1px solid var(--stroke-tertiary,#c4c4c4);border-radius:8px;',
    '  box-shadow:0 10px 15px -3px rgba(0,0,0,.12),0 4px 6px -4px rgba(0,0,0,.08);animation:vmp-in .16s ease}',
    '.dark .vmp-panel{box-shadow:0 10px 15px -3px rgba(0,0,0,.55),0 4px 6px -4px rgba(0,0,0,.4)}',
    '@keyframes vmp-in{from{opacity:0;transform:translateY(4px)}to{opacity:1;transform:none}}',
    '@media (prefers-reduced-motion:reduce){.vmp-panel{animation:none}}',
    '@media (max-width:420px){.vmp-panel{right:8px;bottom:60px;width:calc(100vw - 16px)}}',
    '.vmp-head{display:flex;align-items:center;gap:8px;padding:14px 16px 10px}',
    '.vmp-brand{display:inline-flex;color:var(--color-blue-4,#46a5d8)}',
    '.vmp-title{flex:1;font-size:14px;font-weight:600;letter-spacing:-.01em}',
    '.vmp-btn-icon{display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;flex:none;',
    '  border-radius:4px;color:var(--typography-secondary,#7a7a7a);transition:background .15s ease,color .15s ease}',
    '.vmp-btn-icon:hover{background:var(--vmp-hover,rgba(26,23,24,.06));color:var(--typography-primary,#1a1718)}',
    '.dark .vmp-btn-icon:hover{background:var(--vmp-hover,rgba(255,255,255,.08))}',
    '.vmp-btn-icon:focus-visible{outline:2px solid var(--color-blue-4,#46a5d8);outline-offset:1px}',
    '.vmp-usage{padding:0 16px 12px}',
    '.vmp-orgline{font:500 11px/1.45 ui-monospace,SFMono-Regular,"SF Mono",Menlo,Consolas,monospace;',
    '  color:var(--typography-secondary,#7a7a7a);word-break:break-all;cursor:pointer;user-select:all;',
    '  padding:2px 0;margin-bottom:2px}',
    '.vmp-orgline:hover{color:var(--typography-primary,#1a1718)}',
    '.vmp-usagetext{font-size:12px;color:var(--typography-secondary,#7a7a7a)}',
    '.vmp-callout{display:none;margin:10px 16px 0;padding:12px;border-radius:6px;background:var(--background-primary,#fafafa);',
    '  border:1px solid var(--stroke-tertiary,#c4c4c4)}',
    '.dark .vmp-callout{background:var(--background-primary,#373737)}',
    '.vmp-callout-head{display:flex;align-items:center;gap:6px;font-size:12px;font-weight:600;margin-bottom:8px}',
    '.vmp-check{display:inline-flex;color:var(--color-green-5,#64b48f)}',
    '.vmp-keyline{display:flex;gap:6px;align-items:center}',
    '.vmp-key{flex:1;min-width:0;font:500 12px/1.4 ui-monospace,SFMono-Regular,"SF Mono",Menlo,Consolas,monospace;',
    '  color:var(--typography-primary,#1a1718);word-break:break-all;user-select:all;cursor:pointer;padding:2px 0}',
    '.vmp-copybtn{display:inline-flex;align-items:center;gap:5px;height:28px;padding:0 10px;border-radius:4px;flex:none;',
    '  font-size:12px;font-weight:500;color:var(--typography-secondary,#7a7a7a);transition:background .15s ease,color .15s ease}',
    '.vmp-copybtn:hover{background:var(--vmp-hover,rgba(26,23,24,.06));color:var(--typography-primary,#1a1718)}',
    '.dark .vmp-copybtn:hover{background:var(--vmp-hover,rgba(255,255,255,.08))}',
    '.vmp-copybtn:focus-visible{outline:2px solid var(--color-blue-4,#46a5d8);outline-offset:1px}',
    '.vmp-copybtn-done{color:var(--color-green-5,#64b48f)}',
    '.dark .vmp-copybtn-done{color:#6cd2a7}',
    '.vmp-callout-note{font-size:11px;color:var(--typography-secondary,#7a7a7a);margin-top:8px}',
    '.vmp-keys{border-top:1px solid var(--stroke-tertiary,#c4c4c4);padding:6px 8px}',
    '.dark .vmp-keys{border-top-color:var(--stroke-tertiary,#7a7a7a)}',
    '.vmp-orgline,.vmp-usagetext{color:var(--typography-secondary,#7a7a7a)}',
    '.vmp-row{display:flex;align-items:center;gap:8px;padding:8px 8px;border-radius:4px}',
    '.vmp-row:hover{background:var(--vmp-hover,rgba(26,23,24,.04))}',
    '.dark .vmp-row:hover{background:var(--vmp-hover,rgba(255,255,255,.06))}',
    '@media (hover:none){.vmp-acts{opacity:1}}',
    '.vmp-row-main{flex:1;min-width:0}',
    '.vmp-row-name{font-size:13px;font-weight:500;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
    '.vmp-row-meta{font-size:11px;color:var(--typography-secondary,#7a7a7a);margin-top:1px}',
    '.vmp-acts{display:flex;gap:2px;opacity:0;transition:opacity .15s ease}',
    '.vmp-row:hover .vmp-acts,.vmp-row:focus-within .vmp-acts,.vmp-acts-visible{opacity:1}',
    '.vmp-acts .vmp-btn-icon{width:26px;height:26px;border-radius:4px}',
    '.vmp-btn-icon-danger:hover{background:rgba(247,102,102,.12);color:var(--color-red-5,#f76666)}',
    '.vmp-row-confirm{flex-direction:column;align-items:stretch;gap:8px}',
    '.vmp-confirm-msg{font-size:12px;line-height:1.5}',
    '.vmp-confirm-acts{display:flex;gap:6px;justify-content:flex-end}',
    '.vmp-smbtn{display:inline-flex;align-items:center;height:28px;padding:0 11px;border-radius:4px;font-size:12px;',
    '  font-weight:500;transition:background .15s ease,color .15s ease,opacity .15s ease}',
    '.vmp-smbtn:focus-visible{outline:2px solid var(--color-blue-4,#46a5d8);outline-offset:1px}',
    '.vmp-smbtn-danger{background:var(--color-red-5,#f76666);color:#ffffff}',
    '.vmp-smbtn-danger:hover{background:#e05555}',
    '.vmp-smbtn-ghost{color:var(--typography-secondary,#7a7a7a)}',
    '.vmp-smbtn-ghost:hover{background:var(--vmp-hover,rgba(26,23,24,.06));color:var(--typography-primary,#1a1718)}',
    '.dark .vmp-smbtn-ghost:hover{background:var(--vmp-hover,rgba(255,255,255,.08))}',
    '.vmp-empty{padding:14px 8px;font-size:13px;color:var(--typography-secondary,#7a7a7a);text-align:center}',
    '.vmp-foot{border-top:1px solid var(--stroke-tertiary,#c4c4c4);padding:12px 16px 14px}',
    '.dark .vmp-foot{border-top-color:var(--stroke-tertiary,#7a7a7a)}',
    '.vmp-mint{display:flex;align-items:center;justify-content:center;gap:7px;width:100%;height:40px;',
    '  border-radius:4px;background:var(--vmp-primary,#373737);color:#ffffff;font-size:14px;font-weight:500;',
    '  transition:background .15s ease,opacity .15s ease}',
    '.vmp-mint:not(:disabled):hover{background:var(--vmp-primary-hover,#1a1718)}',
    '.dark .vmp-mint{background:var(--vmp-primary,#ffffff);color:#1a1718}',
    '.dark .vmp-mint:not(:disabled):hover{background:var(--vmp-primary-hover,#dedede)}',
    '.vmp-mint:focus-visible{outline:2px solid var(--color-blue-4,#46a5d8);outline-offset:1px}',
    '.vmp-mint:disabled{opacity:.55;cursor:default}',
    '.vmp-spin{width:13px;height:13px;border:2px solid rgba(127,127,127,.35);border-top-color:currentColor;',
    '  border-radius:50%;animation:vmp-rot .7s linear infinite;flex:none}',
    '@keyframes vmp-rot{to{transform:rotate(360deg)}}',
    '.vmp-status{min-height:17px;margin-top:8px;font-size:12px;color:var(--typography-secondary,#7a7a7a);transition:opacity .3s ease}',
    '.vmp-status-err{color:#b3261e}',
    '.dark .vmp-status-err{color:#ff9d9d}',
    '.vmp-status-hide{opacity:0}',
    '.vmp-fab{bottom:16px;right:16px;display:inline-flex;align-items:center;justify-content:center;width:36px;height:36px;',
    '  border-radius:999px;background:var(--background-secondary,#fafafa);border:1px solid var(--stroke-tertiary,#c4c4c4);',
    '  color:var(--typography-primary,#1a1718);box-shadow:0 4px 6px -4px rgba(0,0,0,.1),0 10px 15px -3px rgba(0,0,0,.05);',
    '  transition:transform .1s ease,box-shadow .15s ease}',
    '.dark .vmp-fab{background:var(--background-secondary,#1a1718);border-color:var(--stroke-tertiary,#7a7a7a);',
    '  box-shadow:0 4px 6px -4px rgba(0,0,0,.5),0 10px 15px -3px rgba(0,0,0,.35)}',
    '.vmp-fab:hover{box-shadow:0 4px 6px -4px rgba(0,0,0,.1),0 10px 15px -3px rgba(0,0,0,.12)}',
    '.vmp-fab:active{transform:scale(.96)}',
    '.vmp-fab:focus-visible{outline:2px solid var(--color-blue-4,#46a5d8);outline-offset:2px}'
  ].join('\n');

  // Lucide-style inline icons (no emoji, no external assets).
  var svgKey = '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="7.5" cy="15.5" r="4.5"/><path d="m10.7 12.3 8.8-8.8"/><path d="m16 7 3 3"/><path d="m18.5 4.5 3 3"/></svg>';
  var svgCopy = '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V5a2 2 0 0 1 2-2h10"/></svg>';
  var svgCheck = '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6L9 17l-5-5"/></svg>';
  var svgRefresh = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8"/><path d="M21 3v5h-5"/></svg>';
  var svgTrash = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 6h18"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6"/><path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/><path d="M10 11v6"/><path d="M14 11v6"/></svg>';
  var svgX = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg>';

  function icon(html) {
    var s = el('span', { 'aria-hidden': 'true' });
    s.style.cssText = 'display:inline-flex';
    s.innerHTML = html;
    return s;
  }

  function injectStyle() {
    if (document.getElementById('avk-style')) return;
    var s = el('style', { id: 'avk-style' });
    s.textContent = CSS;
    (document.head || document.documentElement).appendChild(s);
  }

  // ---- panel state ---------------------------------------------------------------

  var panel = null, listBox = null, usageWrap = null, orgLine = null, usageText = null,
      mintBtn = null, callout = null, calloutTitle = null, calloutKey = null,
      copyBtn = null, calloutNote = null, statusLine = null;
  var statusTimer = null;
  var busy = false;

  function setStatus(msg, kind) {
    if (!statusLine) return;
    if (statusTimer) { clearTimeout(statusTimer); statusTimer = null; }
    statusLine.textContent = msg;
    statusLine.className = 'vmp-status' + (kind === 'err' ? ' vmp-status-err' : '');
    if (kind === 'ok') statusTimer = setTimeout(function () {
      statusLine.className = 'vmp-status vmp-status-hide';
    }, 4000);
  }

  function fmtDate(iso) {
    try {
      return new Date(iso).toLocaleString('en-US', {
        year: 'numeric', month: '2-digit', day: '2-digit',
        hour: 'numeric', minute: '2-digit', hour12: true
      });
    } catch (e) { return iso; }
  }

  function relTime(iso) {
    if (!iso) return '';
    var d = new Date(iso).getTime();
    if (isNaN(d)) return '';
    var s = (Date.now() - d) / 1000;
    if (s < 0) return fmtDate(iso);
    if (s < 60) return 'just now';
    if (s < 3600) return Math.floor(s / 60) + 'm ago';
    if (s < 86400) return Math.floor(s / 3600) + 'h ago';
    if (s < 86400 * 14) return Math.floor(s / 86400) + 'd ago';
    try { return new Date(iso).toLocaleDateString('en-US', { month: '2-digit', day: '2-digit', year: 'numeric' }); } catch (e) { return ''; }
  }

  function setBusy(b) {
    busy = b;
    if (!mintBtn) return;
    mintBtn.disabled = b;
    mintBtn.textContent = '';
    if (b) {
      mintBtn.appendChild(el('span', { 'class': 'vmp-spin' }));
      mintBtn.appendChild(document.createTextNode('Minting…'));
    } else {
      mintBtn.appendChild(icon(svgKey));
      mintBtn.appendChild(document.createTextNode('Mint new key'));
    }
  }

  // GitHub/OpenAI-style "shown once" callout.
  function showCallout(key, verified) {
    if (!callout) return;
    callout.style.display = 'block';
    calloutTitle.textContent = '';
    if (verified) calloutTitle.appendChild(icon(svgCheck));
    calloutTitle.appendChild(document.createTextNode(verified ? 'New key — verified' : 'New key — not verified'));
    calloutKey.textContent = key;
    calloutNote.textContent = verified
      ? 'Copy it now — the full key is shown only once.'
      : 'Copy it now — the full key is shown only once. The API test did not pass.';
    copyBtn.className = 'vmp-copybtn';
    copyBtn.innerHTML = svgCopy;
    copyBtn.title = 'Copy';
  }

  // ---- key list ---------------------------------------------------------------

  function keyRow(k) {
    var row = el('div', { 'class': 'vmp-row', 'tabindex': '0' });
    var main = el('div', { 'class': 'vmp-row-main' });
    main.appendChild(el('div', { 'class': 'vmp-row-name' }, k.name || '(unnamed)'));
    var meta = '';
    if (k.keyPrefix) meta += k.keyPrefix + '•••• · ';
    meta += 'created ' + (relTime(k.createdAt) || '—');
    meta += k.lastUsedAt ? ' · used ' + relTime(k.lastUsedAt) : ' · never used';
    main.appendChild(el('div', { 'class': 'vmp-row-meta' }, meta));
    row.appendChild(main);
    var acts = el('div', { 'class': 'vmp-acts' });
    var db = el('button', { 'class': 'vmp-btn-icon vmp-btn-icon-danger', 'title': 'Delete key', 'aria-label': 'Delete ' + (k.name || '') });
    db.appendChild(icon(svgTrash));
    db.onclick = function () { confirmInline(row, k); };
    acts.appendChild(db);
    row.appendChild(acts);
    return row;
  }

  // Inline confirmation: the row swaps to a message + confirm/cancel, in place.
  function confirmInline(row, k) {
    if (busy) return;
    row.textContent = '';
    row.className = 'vmp-row vmp-row-confirm';
    row.appendChild(el('div', { 'class': 'vmp-confirm-msg' },
      'Delete "' + (k.name || '(unnamed)') + '"? Any integration using it stops working. This cannot be undone.'));
    var acts = el('div', { 'class': 'vmp-confirm-acts' });
    var yes = el('button', { 'class': 'vmp-smbtn vmp-smbtn-danger' }, 'Delete');
    yes.onclick = function () { doDelete(k); };
    var no = el('button', { 'class': 'vmp-smbtn vmp-smbtn-ghost' }, 'Cancel');
    no.onclick = function () { refreshList(); };
    acts.appendChild(yes);
    acts.appendChild(no);
    row.appendChild(acts);
  }

  function refreshList() {
    if (!listBox) return;
    resolveOrg().then(function () {
      return listKeys();
    }).then(function (keys) {
      listBox.textContent = '';
      if (!keys || !keys.length) {
        listBox.appendChild(el('div', { 'class': 'vmp-empty' }, 'No API keys yet — mint one below.'));
        return;
      }
      keys.forEach(function (k) { listBox.appendChild(keyRow(k)); });
    }).catch(function (e) {
      listBox.textContent = '';
      listBox.appendChild(el('div', { 'class': 'vmp-empty' }, 'Couldn\u2019t load keys: ' + e.message));
    });
    if (usageWrap) {
      resolveOrg().then(function (oid) {
        if (orgLine) orgLine.textContent = oid ? 'org ' + oid : 'org not found — open the app while signed in';
        if (!oid) return null;
        return getCredits();
      }).then(function (c) {
        if (!c || !usageText) return;
        var parts = [];
        if (typeof c.available === 'number') parts.push('$' + c.available.toFixed(2) + ' available');
        if (typeof c.spent === 'number') parts.push('$' + c.spent.toFixed(2) + ' spent');
        usageText.textContent = parts.length ? 'credits ' + parts.join(' · ') : 'credits —';
      }).catch(function () {
        if (usageText) usageText.textContent = 'credits —';
      });
    }
  }

  // ---- panel --------------------------------------------------------------------

  function buildPanel() {
    if (panel) return panel;
    injectStyle();
    panel = el('div', { 'class': 'vmp vmp-panel', 'role': 'dialog', 'aria-label': 'Adaption API keys' });

    var head = el('div', { 'class': 'vmp-head' });
    var brand = el('span', { 'class': 'vmp-brand' });
    brand.innerHTML = svgKey;
    head.appendChild(brand);
    head.appendChild(el('div', { 'class': 'vmp-title' }, 'Adaption keys'));
    var rf = el('button', { 'class': 'vmp-btn-icon', 'title': 'Refresh', 'aria-label': 'Refresh' });
    rf.appendChild(icon(svgRefresh));
    rf.onclick = function () { refreshList(); };
    head.appendChild(rf);
    var x = el('button', { 'class': 'vmp-btn-icon', 'title': 'Close', 'aria-label': 'Close panel' });
    x.appendChild(icon(svgX));
    x.onclick = function () { hidePanel(); };
    head.appendChild(x);
    panel.appendChild(head);

    usageWrap = el('div', { 'class': 'vmp-usage' });
    orgLine = el('div', { 'class': 'vmp-orgline', 'title': 'Click to copy the organization ID' }, 'org …');
    orgLine.onclick = function () {
      var oid = orgId;
      if (!oid) return;
      copyText(oid).then(function (ok) {
        setStatus(ok ? 'Organization ID copied' : 'Copy failed — select the ID manually', ok ? 'ok' : 'err');
      });
    };
    usageWrap.appendChild(orgLine);
    usageText = el('div', { 'class': 'vmp-usagetext' }, '—');
    usageWrap.appendChild(usageText);
    panel.appendChild(usageWrap);

    callout = el('div', { 'class': 'vmp-callout' });
    calloutTitle = el('div', { 'class': 'vmp-callout-head' });
    callout.appendChild(calloutTitle);
    var keyline = el('div', { 'class': 'vmp-keyline' });
    calloutKey = el('code', { 'class': 'vmp-key', 'title': 'Click to select the whole key' });
    keyline.appendChild(calloutKey);
    copyBtn = el('button', { 'class': 'vmp-copybtn', 'title': 'Copy' });
    copyBtn.innerHTML = svgCopy;
    copyBtn.onclick = function () {
      var key = calloutKey.textContent;
      if (!key) return;
      copyText(key).then(function (ok) {
        if (ok) {
          copyBtn.className = 'vmp-copybtn vmp-copybtn-done';
          copyBtn.innerHTML = svgCheck + 'Copied';
          copyBtn.title = 'Copied';
          setStatus('Key copied to clipboard', 'ok');
          setTimeout(function () {
            copyBtn.className = 'vmp-copybtn';
            copyBtn.innerHTML = svgCopy;
            copyBtn.title = 'Copy';
          }, 1600);
        } else {
          setStatus('Copy failed — click the key to select it manually', 'err');
        }
      });
    };
    keyline.appendChild(copyBtn);
    callout.appendChild(keyline);
    calloutNote = el('div', { 'class': 'vmp-callout-note' });
    callout.appendChild(calloutNote);
    panel.appendChild(callout);

    listBox = el('div', { 'class': 'vmp-keys' });
    panel.appendChild(listBox);

    var foot = el('div', { 'class': 'vmp-foot' });
    mintBtn = el('button', { 'class': 'vmp-mint' });
    mintBtn.appendChild(icon(svgKey));
    mintBtn.appendChild(document.createTextNode('Mint new key'));
    mintBtn.onclick = function () { doMint(); };
    foot.appendChild(mintBtn);
    statusLine = el('div', { 'class': 'vmp-status', 'aria-live': 'polite' });
    foot.appendChild(statusLine);
    panel.appendChild(foot);

    document.body.appendChild(panel);
    return panel;
  }

  function showPanel() {
    buildPanel().style.display = 'block';
    refreshList();
  }
  function hidePanel() {
    if (panel) panel.style.display = 'none';
  }

  // ---- actions --------------------------------------------------------------------

  function doMint() {
    if (busy) return;
    setBusy(true);
    var name = 'adaption-' + Math.random().toString(36).slice(2, 8);
    var minted = null;
    var readback = false;
    setStatus('Minting ' + name + '…');
    resolveOrg().then(function (oid) {
      if (!oid) throw new Error('org ID not found — open adaptionlabs.ai/app signed in');
      return api('/api-keys', { method: 'POST', body: { name: name, organizationId: oid } });
    }).then(function (r) {
      minted = r && (r.rawKey || r.key || r.apiKey);
      if (!minted) throw new Error('create returned no key: ' + JSON.stringify(r).slice(0, 120));
      setStatus('Verifying…');
      // tier 1: readback in the key list (id match, or keyPrefix = raw key prefix)
      return listKeys().then(function (keys) {
        var hit = null;
        for (var i = 0; i < keys.length; i++) {
          var k = keys[i];
          if ((r.id && k.id === r.id) || (k.keyPrefix && minted.indexOf(k.keyPrefix) === 0)) { hit = k; break; }
        }
        if (!hit) throw new Error('readback MISSING — new key is not in the key list');
        readback = true;
        // tier 2: the raw key itself calls the API
        return testKey(minted);
      }).then(function (t) {
        showCallout(minted, true);
        return copyText(minted).then(function (ok) {
          setStatus('Minted and verified (' + t.models + ' models reachable) — ' +
            (ok ? 'copied to clipboard' : 'click the key above to copy it'), ok ? 'ok' : 'err');
          refreshList();
        });
      });
    }).catch(function (e) {
      if (minted) showCallout(minted, false);
      var msg = e && e.message ? e.message : String(e);
      if (readback && !minted) msg = msg;
      setStatus('Mint failed: ' + msg, 'err');
    }).then(function () { setBusy(false); });
  }

  function doDelete(k) {
    if (busy) return;
    setBusy(true);
    setStatus('Deleting ' + (k.name || 'key') + '…');
    api('/api-keys/' + encodeURIComponent(k.id), { method: 'DELETE' }).then(function () {
      setStatus('Deleted "' + (k.name || 'key') + '"', 'ok');
      refreshList();
    }).catch(function (e) {
      setStatus('Delete failed: ' + e.message, 'err');
    }).then(function () { setBusy(false); });
  }

  // ---- floating button ---------------------------------------------------------

  function mount() {
    if (document.getElementById('avk-btn')) return;
    injectStyle();
    var b = el('button', {
      id: 'avk-btn',
      'class': 'vmp vmp-fab',
      'title': 'Adaption API keys — click to open the key manager',
      'aria-label': 'Adaption key manager'
    });
    b.innerHTML = svgKey;

    var pressTimer = null, longPressed = false;
    function longPress() { longPressed = true; showPanel(); }
    b.addEventListener('mousedown', function () { longPressed = false; pressTimer = setTimeout(longPress, 500); });
    b.addEventListener('mouseup', function () { clearTimeout(pressTimer); });
    b.addEventListener('mouseleave', function () { clearTimeout(pressTimer); });
    b.addEventListener('touchstart', function () { longPressed = false; pressTimer = setTimeout(longPress, 500); }, { passive: true });
    b.addEventListener('touchend', function () { clearTimeout(pressTimer); });
    b.addEventListener('contextmenu', function (e) { e.preventDefault(); showPanel(); });
    b.addEventListener('click', function () {
      if (longPressed) { longPressed = false; return; }
      // Opening the manager never mints — minting is an explicit press in the panel.
      showPanel();
    });
    document.body.appendChild(b);

    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && panel && panel.style.display !== 'none') hidePanel();
    });
    document.addEventListener('mousedown', function (e) {
      if (!panel || panel.style.display === 'none') return;
      var t = e.target;
      if (panel.contains(t)) return;
      var fab = document.getElementById('avk-btn');
      if (fab && fab.contains(t)) return;
      hidePanel();
    });
  }

  var resolvingForMount = false;
  function hasSessionToken() {
    try { return !!sessionStorage.getItem(TOKEN_KEY); } catch (e) { return false; }
  }

  function tryMount() {
    if (orgId || orgFromStore()) {
      if (!orgId) setOrg(orgFromStore());
      if (document.body) mount();
      return;
    }
    // no session-store yet: ask the token's userId via /users/{id} (fallback chain)
    if (!resolvingForMount && hasSessionToken()) {
      resolvingForMount = true;
      resolveOrg().then(function (o) {
        resolvingForMount = false;
        if (o && document.body) mount();
      }, function () { resolvingForMount = false; });
    }
  }

  // ---- bootstrap ------------------------------------------------------------------

  // URL interception (the original badge trick) — catches org IDs on any API call.
  var origFetch = window.fetch;
  if (origFetch && !origFetch.__akmWrapped) {
    var wrapped = function (input) {
      try {
        if (typeof input === 'string') seen(input);
        else if (input && input.url) seen(input.url);
      } catch (e) {}
      return origFetch.apply(this, arguments);
    };
    wrapped.__akmWrapped = true;
    window.fetch = wrapped;
  }
  var origOpen = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function (method, url) {
    try { seen(url); } catch (e) {}
    return origOpen.apply(this, arguments);
  };

  function scanPerf() {
    try {
      var list = performance.getEntriesByType('resource');
      for (var i = 0; i < list.length; i++) seen(list[i].name);
    } catch (e) {}
  }

  function onReady(fn) {
    if (document.body) fn();
    else document.addEventListener('DOMContentLoaded', fn);
  }

  scanPerf();
  onReady(function () {
    scanPerf();
    tryMount();
  });
  setInterval(function () {
    if (!orgId) scanPerf();
    tryMount();
  }, 1500);
})();
