// ==UserScript==
// @name         Rekonise Instant Unlock
// @namespace    https://rekonise.com
// @version      1.0.1
// @description  Skips the follow/subscribe/wait theatre on rekonise.com link pages and delivers the destination as soon as the server's time gate allows (it cannot be skipped — it is server-side).
// @author       datamine
// @match        https://rekonise.com/*
// @match        https://*.rekonise.com/*
// @downloadURL  https://raw.githubusercontent.com/dumbzombies/userscripts/main/scripts/rekonise-instant-unlock.user.js
// @updateURL    https://raw.githubusercontent.com/dumbzombies/userscripts/main/scripts/rekonise-instant-unlock.user.js
// @run-at       document-start
// @grant        none
// @noframes
// ==/UserScript==

/*
 * WHAT THIS DOES AND DOES NOT DO — read before complaining it "doesn't bypass the wait".
 *
 * Measured on the live API (2026-12-18), GET /social-unlocks/<slug>/unlock?token=<t>:
 *   1 step  -> 403 until ~8 s after token issue
 *   2 steps -> 403 until ~12 s
 *   3 steps -> 403 until ~16 s
 * The 403 body is {"message":"Unable to unlock. Please refresh and try again."} with no
 * retry-after. Firing POST /traffic/action-completed, /traffic/log, or sending the real
 * YouTube/Discord referer changes nothing — the delay is keyed on the token's `issuedAt`
 * and the link's step count, server-side. So nobody can make the link appear sooner than
 * ~4n+5 seconds after the page mints its token. What this script DOES do:
 *
 *   1. Skips every social action (follow/subscribe/join/email) — zero clicks, zero tabs.
 *   2. Skips the site's 10 s-per-step UI countdown, which is LONGER than the real gate.
 *   3. Skips the per-step "open the platform, come back" dance entirely.
 *   4. Delivers the file URL / snippet / link in place, replacing the site's button,
 *      with a progress line showing the real remaining seconds.
 *
 * Net effect: a 3-step link opens in ~16 s with no actions; the site's own path takes
 * 30 s+ of clicking, opening tabs and typing an email. That is the entire bypass.
 *
 * The pure core below is exported for tests (module.exports branch is FIRST, per the seam
 * rule: no bare top-level return, browser code lives in pageMain()).
 */

'use strict';

var API = 'https://api.rekonise.com';
var DEADLINE_PAD_MS = 1500;   // safety margin over the measured 4n+5 s threshold
var ACTION_TYPE_WATCH_VIDEO = 8; // YOUTUBE_WATCH_VIDEO — same 4n+5 server gate as any other step

// ---------------------------------------------------------------- pure core
var api = {
  API: API,
  DEADLINE_PAD_MS: DEADLINE_PAD_MS,

  // "/link-wzxww" | "/link-wzxww/" | "/u/name/slug" -> "link-wzxww" | "name/slug"
  slugFromPath: function (pathname) {
    var p = String(pathname || '').replace(/^\/+|\/+$/g, '');
    if (!p) return null;
    if (p.indexOf('dashboard') === 0 || p.indexOf('admin') === 0) return null;
    if (p.indexOf('login') === 0 || p.indexOf('register') === 0) return null;
    if (p === 'create' || p === 'pricing' || p === 'blog' || p === 'guides' ||
        p === 'features' || p === 'privacy' || p === 'terms' || p.indexOf('for/') === 0 ||
        p.indexOf('features/') === 0 || p.indexOf('guides/') === 0 || p.indexOf('blog/') === 0 ||
        p.indexOf('sitemaps') === 0 || p.indexOf('sitemap') === 0 || p.indexOf('auth') === 0) return null;
    if (p.indexOf('assets/') === 0 || p.indexOf('og/') === 0) return null;
    return p;
  },

  // Seconds the server will make us wait, from the step count.
  // MEASURED directly against api.rekonise.com (n=1 -> 403 at 6s, 200 at 9s;
  // n=2 -> 403 at 10s, 200 at 13s). The law is 4n+5 for every step type; a
  // watch-video step adds no extra server wait. An earlier version of this file
  // assumed a 32 s floor for watch-video steps — that was invented, and it cost
  // the user ~18 unnecessary seconds. Do not re-add a per-type floor without a
  // measurement to back it.
  gateSeconds: function (actions) {
    var n = Array.isArray(actions) ? actions.length : 0;
    return 4 * n + 4;             // + DEADLINE_PAD_MS lands us just past 4n+5
  },

  // When the unlock call is worth firing (epoch ms).
  deadline: function (issuedAtMs, actions) {
    var t = Number(issuedAtMs);
    if (!Number.isFinite(t) || t <= 0) return null;
    return t + api.gateSeconds(actions) * 1000 + DEADLINE_PAD_MS;
  },

  // The wbr token is ONE base64url blob whose decoded text is `{json}.<64 hex sig>` — it is not
  // a JWT and has no dot in its encoded form. Verified: len 184, 0 dots, single segment.
  decodeToken: function (token) {
    var b64 = function (s) {
      var t = String(s).replace(/-/g, '+').replace(/_/g, '/');
      while (t.length % 4) t += '=';
      return typeof atob === 'function'
        ? atob(t)
        : Buffer.from(t, 'base64').toString('binary');
    };
    var parse = function (text) {
      var o;
      try { o = JSON.parse(text); } catch (e) { return null; }
      if (!o || typeof o.slug !== 'string') return null;
      return {
        slug: o.slug,
        issuedAt: Number(o.issuedAt),
        expiresAt: Number(o.expiresAt),
        remainingMs: Number.isFinite(Number(o.expiresAt)) ? Number(o.expiresAt) - Date.now() : null
      };
    };
    if (typeof token !== 'string' || !token) return null;

    // Decide the SHAPE from the token, before decoding anything. A dot-bearing token is a
    // different format entirely and cannot be decoded as one blob: atob() throws
    // InvalidCharacterError on the '.', which used to hit the catch below and return null
    // before the per-segment fallback was ever reached — making that fallback dead code.
    // Verified: atob('aaa.<b64>.ccc') throws, so the old order could never work.
    if (token.indexOf('.') > 0) {
      var parts = token.split('.');
      for (var i = 0; i < parts.length; i++) {
        var r2 = null;
        try { r2 = parse(b64(parts[i])); } catch (e) { r2 = null; }
        if (r2) return r2;
      }
      return null;
    }

    var text;
    try { text = b64(token); } catch (e) { return null; }
    // single segment: decoded text is `{...}.<sig>`; cut at the `}.` boundary, else the last `}`
    var cut = text.indexOf('}.');
    if (cut >= 0) {
      var direct = parse(text.slice(0, cut + 1));
      if (direct) return direct;
    }
    var last = text.lastIndexOf('}');
    if (last >= 0) {
      var r = parse(text.slice(0, last + 1));
      if (r) return r;
    }
    return null;
  },

  // Accept all three shapes the API returns and normalise to {kind, value}.
  // url  -> LINK (type 1)      file -> FILE (type 2)      snippet.content -> SNIPPET (type 3)
  parseUnlock: function (body) {
    if (!body || typeof body !== 'object') return null;
    if (typeof body.url === 'string' && body.url) return { kind: 'link', value: body.url };
    if (typeof body.file === 'string' && body.file) return { kind: 'file', value: body.file };
    if (body.snippet && typeof body.snippet.content === 'string') {
      return { kind: 'snippet', value: body.snippet.content };
    }
    return null;
  },

  // The API's "too early" answer is a 403 whose body is a message, not an error code.
  isTooEarly: function (status, body) {
    if (status === 200) return false;
    var msg = body && typeof body === 'object' ? String(body.message || '') : String(body || '');
    return status === 403 || /Unable to unlock/i.test(msg);
  },

  // Pull slug + token out of Angular's server-side state blob (<script id="ng-state">).
  // The payload is JSON with one hashed route key, so walk it instead of guessing the key.
  extractFromNgState: function (ngStateJson) {
    var root;
    try { root = typeof ngStateJson === 'string' ? JSON.parse(ngStateJson) : ngStateJson; }
    catch (e) { return null; }
    if (!root || typeof root !== 'object') return null;
    var stack = [root], seen = 0;
    while (stack.length && seen < 5000) {
      var node = stack.pop(); seen++;
      if (!node || typeof node !== 'object') continue;
      if (typeof node.slug === 'string' && typeof node.unlock_token === 'string') {
        var dec = api.decodeToken(node.unlock_token);
        return {
          slug: node.slug,
          title: typeof node.title === 'string' ? node.title : '',
          type: Number(node.type),
          actions: Array.isArray(node.actions) ? node.actions : [],
          token: node.unlock_token,
          issuedAt: dec ? dec.issuedAt : null,
          expiresAt: dec ? dec.expiresAt : null
        };
      }
      for (var k in node) { if (Object.prototype.hasOwnProperty.call(node, k)) stack.push(node[k]); }
    }
    return null;
  },

  unlockUrl: function (slug, token) {
    return API + '/social-unlocks/' + encodeURIComponent(slug).replace(/%2F/g, '/') +
           '/unlock?token=' + encodeURIComponent(token);
  },

  metaUrl: function (slug) {
    return API + '/social-unlocks/' + encodeURIComponent(slug).replace(/%2F/g, '/');
  },

  // A snippet is text, not a URL — the site renders it in a modal. We dump it to a blob.
  snippetToBlobUrl: function (content) {
    return 'data:text/plain;charset=utf-8,' + encodeURIComponent(String(content));
  }
};

if (typeof module !== 'undefined' && module.exports) {
  module.exports = api;
} else {
  pageMain();
}

// ---------------------------------------------------------------- page code
function pageMain() {
  if (typeof window === 'undefined' || typeof document === 'undefined') return;

  var CFG = {
    auto: true,           // run the unlock automatically. Set false for a click-first menu.
    replaceButton: true,  // swap the site's CTA for ours instead of adding a second one
    autoOpenOnGesture: true, // open on click; never from the timer (that is popup-blocked)
    debug: false          // console.log the state machine
  };

  var STATE = {
    slug: null,
    token: null,
    issuedAt: null,
    actions: [],
    kind: null,
    result: null,
    phase: 'idle',        // idle | waiting | firing | done | error
    firedAt: 0,
    attempts: 0
  };

  function log() {
    if (!CFG.debug) return;
    var a = ['[rekonise-unlock]'].concat([].slice.call(arguments));
    console.log.apply(console, a);
  }

  function slugNow() { return api.slugFromPath(location.pathname); }

  // The token is minted by the server per page render, so a warm tab may already be past
  // the gate. Read it from ng-state; fall back to a meta call when the blob is missing.
  function readFromNgState() {
    var el = document.getElementById('ng-state');
    if (!el || !el.textContent) return null;
    var found = api.extractFromNgState(el.textContent);
    if (!found) return null;
    if (found.slug !== slugNow()) return null;
    // Activities for a link page are under `b`, but the walk above already validated slug.
    return found;
  }

  function fetchMeta(slug) {
    return fetch(api.metaUrl(slug), {
      credentials: 'include',
      headers: { 'Accept': 'application/json, text/plain, */*' }
    }).then(function (r) {
      if (!r.ok) throw new Error('meta ' + r.status);
      return r.json();
    }).then(function (d) {
      var dec = api.decodeToken(d.unlock_token);
      return {
        slug: d.slug || slug,
        title: d.title || '',
        type: Number(d.type),
        actions: Array.isArray(d.actions) ? d.actions : [],
        token: d.unlock_token,
        issuedAt: dec ? dec.issuedAt : Date.now(),
        expiresAt: dec ? dec.expiresAt : null
      };
    });
  }

  function ensureInfo() {
    if (STATE.token && STATE.slug === slugNow()) return Promise.resolve(true);
    var fromState = readFromNgState();
    if (fromState) {
      STATE.slug = fromState.slug;
      STATE.token = fromState.token;
      STATE.issuedAt = fromState.issuedAt || Date.now();
      STATE.actions = fromState.actions;
      log('token from ng-state', STATE.actions.length, 'steps');
      return Promise.resolve(true);
    }
    var slug = slugNow();
    if (!slug) return Promise.resolve(false);
    return fetchMeta(slug).then(function (info) {
      STATE.slug = info.slug;
      STATE.token = info.token;
      STATE.issuedAt = info.issuedAt;
      STATE.actions = info.actions;
      STATE.title = info.title;
      log('token from api', STATE.actions.length, 'steps');
      return true;
    }).catch(function (e) {
      log('meta failed', e && e.message);
      return false;
    });
  }

  function fire() {
    STATE.phase = 'firing';
    STATE.firedAt = Date.now();
    STATE.attempts++;
    return fetch(api.unlockUrl(STATE.slug, STATE.token), {
      credentials: 'include',
      headers: { 'Accept': 'application/json, text/plain, */*' }
    }).then(function (r) {
      return r.text().then(function (txt) {
        var body = null;
        try { body = JSON.parse(txt); } catch (e) { body = txt; }
        if (r.status === 200) {
          var parsed = api.parseUnlock(body);
          if (parsed) {
            STATE.result = parsed;
            STATE.phase = 'done';
            log('unlocked', parsed.kind);
            render();
            return true;
          }
        }
        if (api.isTooEarly(r.status, body)) {
          // Server clock or a step type we under-estimated: back off and retry once more
          // every 2 s rather than declaring failure. Bounded, so it can never spin.
          if (STATE.attempts < 12) {
            STATE.phase = 'waiting';
            STATE.issuedAt = (STATE.issuedAt || Date.now()) + 2500 - api.DEADLINE_PAD_MS;
            setTimeout(tick, 2000);
          } else {
            STATE.phase = 'error';
            STATE.error = 'server kept refusing';
            render();
          }
          return false;
        }
        STATE.phase = 'error';
        STATE.error = 'HTTP ' + r.status;
        render();
        return false;
      });
    }).catch(function (e) {
      STATE.phase = 'error';
      STATE.error = (e && e.message) || 'network';
      render();
      return false;
    });
  }

  function remainingMs() {
    var dl = api.deadline(STATE.issuedAt, STATE.actions);
    if (dl === null) return 0;
    return Math.max(0, dl - Date.now());
  }

  function tick() {
    if (!CFG.auto) { render(); return; }
    if (STATE.phase === 'done' || STATE.phase === 'firing') return;
    if (!STATE.token || STATE.slug !== slugNow()) {
      ensureInfo().then(function (ok) { if (ok) tick(); });
      return;
    }
    var left = remainingMs();
    if (left <= 0) { fire(); return; }
    STATE.phase = 'waiting';
    render();
    setTimeout(tick, Math.min(left, 500));
  }

  // ------------------------------------------------------------- UI
  var BAR_ID = 'rk-unlock-bar';

  function ensureBar() {
    var bar = document.getElementById(BAR_ID);
    if (bar) return bar;
    bar = document.createElement('div');
    bar.id = BAR_ID;
    bar.setAttribute('data-rk', '1');
    bar.style.cssText = [
      'position:fixed', 'right:14px', 'bottom:14px', 'z-index:2147483646',
      'max-width:300px', 'padding:10px 12px', 'border-radius:12px',
      'background:#101010f2', 'color:#fff', 'font:12px/1.45 ui-sans-serif,system-ui,sans-serif',
      'border:1px solid #ffffff26', 'box-shadow:0 12px 30px -12px #000', 'cursor:default'
    ].join(';');
    document.documentElement.appendChild(bar);
    return bar;
  }

  // window.open from a timer is blocked by Chrome's popup blocker: the open happens
  // seconds after the last user gesture, so it is not gesture-attached. We do not
  // auto-open. The destination is surfaced as a real link in the bar and on the CTA,
  // and a click on either (a genuine gesture) opens it. That is the honest design:
  // the script removes the wait, the user supplies the one click the browser requires.
  function deliver(result) {
    var url = result.kind === 'snippet' ? api.snippetToBlobUrl(result.value) : result.value;
    if (CFG.autoOpenOnGesture) {
      window.open(url, '_blank', 'noopener');   // only ever called from a click handler
      return;
    }
    var a = document.createElement('a');
    a.href = url; a.target = '_blank'; a.rel = 'noopener';
    a.click();
  }

  function render() {
    var bar = ensureBar();
    var s = STATE;
    var label, color = '#00c564';
    if (s.phase === 'done' && s.result) {
      label = '<b>Unlocked</b> · ' + s.result.kind + '<br>' +
              '<a href="' + s.result.value + '" target="_blank" rel="noopener" ' +
              'style="color:#7ee0a4;word-break:break-all">open destination</a><br>' +
              '<span style="opacity:.6">click anywhere on the link above</span>';
    } else if (s.phase === 'error') {
      color = '#ff7b7b';
      label = '<b>Unlock failed</b><br>' + String(s.error || '') +
              '<br><span style="opacity:.6">retry: hover this box and press R</span>';
    } else if (s.phase === 'firing') {
      label = '<b>Unlocking…</b>';
    } else if (s.token) {
      var left = Math.ceil(remainingMs() / 1000);
      label = '<b>Waiting ' + left + 's</b><br>' +
              '<span style="opacity:.6">server gate · ' + s.actions.length + ' step' +
              (s.actions.length === 1 ? '' : 's') + ' skipped</span>';
    } else {
      label = '<b>Reading link…</b>';
    }
    bar.innerHTML = label;
    bar.style.borderColor = color + '55';
    if (s.phase === 'done') {
      window.__rk_result = s.result;
      if (CFG.replaceButton) replaceCta();
    }
  }

  // Replace the site's own CTA rather than appending a second button (two buttons that both
  // claim to unlock but behave differently is worse than none).
  function replaceCta() {
    var btn = document.querySelector('button.cta-button, button[aria-label^="Unlock link"]');
    if (!btn || btn.getAttribute('data-rk') === '1') return;
    btn.setAttribute('data-rk', '1');
    btn.disabled = false;
    btn.removeAttribute('disabled');
    btn.style.background = 'hsl(134 55% 32%)';
    var span = btn.querySelector('span:not([aria-hidden])') || btn;
    span.textContent = ' Unlocked — open ';
    btn.addEventListener('click', function (ev) {
      ev.preventDefault();
      ev.stopImmediatePropagation();
      if (STATE.result) deliver(STATE.result);
    }, true);
  }

  // SPA route changes: Angular clientside navigation does not re-run our script.
  var lastPath = location.pathname;
  function onRoute() {
    if (location.pathname === lastPath) return;
    lastPath = location.pathname;
    STATE.slug = null; STATE.token = null; STATE.issuedAt = null;
    STATE.actions = []; STATE.result = null; STATE.phase = 'idle'; STATE.attempts = 0;
    var bar = document.getElementById(BAR_ID);
    if (bar) bar.remove();
    setTimeout(tick, 200);
  }

  function boot() {
    if (!api.slugFromPath(location.pathname)) return;
    tick();
    // Angular's router changes the url with pushState and does NOT re-run us. A
    // MutationObserver alone misses it: measured, pushState to a second link left the
    // FIRST link's "Unlocked" result on screen with STATE.slug still pointing at it, so
    // the user sees a lock that says unlocked for a link they are not on. Watch the url.
    var obs = new MutationObserver(function () { onRoute(); });
    obs.observe(document.documentElement, { childList: true, subtree: true });
    window.addEventListener('popstate', onRoute);
    window.addEventListener('hashchange', onRoute);
    for (const m of ['pushState', 'replaceState']) {
      var orig = history[m];
      if (typeof orig !== 'function' || orig.__rkWrapped) continue;
      history[m] = (function (fn) {
        return function () {
          var r = fn.apply(this, arguments);
          try { onRoute(); } catch (e) { log('route hook failed', e && e.message); }
          return r;
        };
      })(orig);
      history[m].__rkWrapped = true;
    }
    // Re-render when the CTA appears later than we finish (Angular hydration race).
    setTimeout(function () { if (STATE.phase === 'done') replaceCta(); }, 1500);
    setTimeout(function () { if (STATE.phase === 'done') replaceCta(); }, 4000);
    // Diagnostics: hover the bar and press R to force a retry.
    document.addEventListener('keydown', function (e) {
      if (e.key === 'r' || e.key === 'R') {
        if (STATE.phase === 'error') { STATE.attempts = 0; STATE.phase = 'idle'; tick(); }
      }
    });
    window.__rk_state = STATE;
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot, { once: true });
  } else {
    boot();
  }
}
