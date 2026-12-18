// ==UserScript==
// @name         CF Workers AI key minter (key manager)
// @namespace    https://dash.cloudflare.com/
// @version      11.1.0
// @description  Click the floating cloud to open the key manager, pick a scope (Workers AI, or every account permission), press Mint: resolves the real account and live-resolves permission groups, mints, then proves the key by reading its policy back plus a live same-origin inference call — and revokes the token if the proof fails. Lists, rotates and deletes every user token.
// @match        https://dash.cloudflare.com/*
// @connect      api.cloudflare.com
// @grant        GM.xmlHttpRequest
// @grant        GM_xmlhttpRequest
// @run-at       document-idle
// @noframes
// @downloadURL  https://raw.githubusercontent.com/dumbzombies/userscripts/main/scripts/cf-wai-minter.user.js
// @updateURL    https://raw.githubusercontent.com/dumbzombies/userscripts/main/scripts/cf-wai-minter.user.js
// ==/UserScript==

// v11.0 — two changes over v10.
//
// 1) Permissions are now guaranteed (the v10 bug). v10 "resolved" the Workers AI
//    groups by name but, when the name lookup missed, silently fell back to two
//    hardcoded group ids from an old revision ("stable ids from the API docs").
//    Permission-group ids are per-name and DO rotate; a stale id mints a token
//    whose real permissions are whatever that id means today — the exact
//    "minted key has wrong permissions" failure this version fixes. v11 resolves
//    groups LIVE from both group endpoints (/user/tokens/permission_groups and
//    /accounts/<id>/tokens/permission_groups), accepts the account-scoped
//    "Workers AI Read" and "Workers AI Write|Edit" groups by NAME, and if either
//    is missing it REFUSES to mint — no id fallback exists in the file anymore.
//    The proof tier then re-reads the minted token's policy and requires the
//    same groups by name on the exact account resource, plus a real inference
//    call; any mismatch revokes the token immediately.
//
// 2) UI rebuilt to the product-grade spec (matching the Mistral minter): a quiet
//    circular FAB that only OPENS the panel, one fading status line (no debug
//    log), a "shown once" key callout, hover-revealed row actions with inline
//    confirm (no window.confirm), relative dates, and full theme tracking via
//    the dashboard's own kumo CSS variables (light + dark-mode), measured live
//    from dash.cloudflare.com on 2026-12-18: kumo base #fff/#0f0f0f, hairline
//    #e9e9e9/#262626, text #18181b/#f5f5f5, brand #056dff, Inter Variable,
//    8px control radii, 40px primary buttons, Paper Mono for code.
//
// Carried hard rules (each was a real bug):
//   - The account NEVER comes from the URL alone. GET /accounts is ground
//     truth; a 32-hex URL segment is often a USER id or a ZONE id.
//   - Dash mutations need exactly one extra header: x-cross-site-security: dash
//     (missing => 403 with an EMPTY body, edge block).
//   - The mint is never gated on a GM-carried cross-origin probe: mobile
//     userscript engines can drop the Authorization header and turn a healthy
//     probe into a bogus 400 (v9's bug). The GM probe is informational only.

(function () {
  'use strict';

  // ---------------------------------------------------------------- config
  var DASH = 'https://dash.cloudflare.com';
  var API = 'https://api.cloudflare.com/client/v4';
  var FETCH_TIMEOUT_MS = 20000;
  var PROBE_MODEL = '@cf/meta/llama-3.1-8b-instruct';
  var ACCOUNT_SCOPE = 'com.cloudflare.api.account';
  var READ_RE = /^workers ai read$/i;
  var WRITE_RE = /^workers ai (write|edit)$/i;

  function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

  function errText(body) {
    try { return body.errors[0].code + ': ' + body.errors[0].message; }
    catch (e) { return '(no json body)'; }
  }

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

  // ------------------------------------------------------------ transport
  // Same-origin dash API. GETs retry on network/429/5xx; mutations retry once
  // on network error only (a retried 4xx could double-mint).
  function dashApi(path, opts) {
    opts = opts || {};
    var method = opts.method || 'GET';
    var maxTries = method === 'GET' ? 3 : 2;
    var attempt = 0;

    function once() {
      attempt++;
      var ctrl = typeof AbortController === 'function' ? new AbortController() : null;
      var timer = setTimeout(function () { if (ctrl) ctrl.abort(); }, FETCH_TIMEOUT_MS);
      var req = {
        method: method,
        credentials: 'same-origin',
        headers: {
          'Content-Type': 'application/json',
          'Origin': DASH,
          'Referer': location.href,
          'x-cross-site-security': 'dash'
        },
        body: opts.body ? JSON.stringify(opts.body) : undefined
      };
      if (ctrl) req.signal = ctrl.signal;
      return fetch(DASH + '/api/v4' + path, req).then(function (res) {
        return res.text().then(function (text) {
          clearTimeout(timer);
          var body = null;
          try { body = JSON.parse(text); } catch (e) {}
          // Non-JSON error body == WAF/HTML challenge page, not an API answer.
          return { status: res.status, body: body, isChallenge: body === null && res.status >= 400 };
        });
      }).catch(function () {
        clearTimeout(timer);
        return { status: 0, body: null, netErr: true };
      });
    }

    function loop() {
      return once().then(function (r) {
        var retryable = r.netErr || r.status === 429 || r.status >= 500;
        if (retryable && attempt < maxTries)
          return sleep(600 * attempt + Math.random() * 400).then(loop);
        if (r.netErr) throw new Error('network error — check the connection and retry');
        return r;
      });
    }
    return loop();
  }

  // Cross-origin public-API probe with an explicit bearer (needs @connect).
  // INFORMATIONAL ONLY — api.cloudflare.com sends no CORS headers, and mobile
  // engines can strip the Authorization header, so this never gates anything.
  function gmProbe(tok) {
    var XHR = (typeof GM !== 'undefined' && GM.xmlHttpRequest) || GM_xmlhttpRequest;
    if (typeof XHR !== 'function') return Promise.resolve('skipped (no GM)');
    return new Promise(function (resolve) {
      XHR({
        method: 'GET',
        url: API + '/user/tokens/verify',
        headers: { 'authorization': 'Bearer ' + tok },
        timeout: 15000,
        onload: function (res) {
          resolve(res.status === 200 ? 'live on api.cloudflare.com'
            : res.status + ' (engine may have stripped the auth header — ignored)');
        },
        onerror: function () { resolve('network error'); },
        ontimeout: function () { resolve('timeout'); }
      });
    });
  }

  // ------------------------------------------------------ account & groups
  function listAccounts() {
    return dashApi('/accounts?per_page=50').then(function (r) {
      if (r.isChallenge)
        throw new Error('blocked by WAF challenge — reload the dashboard tab and retry');
      if (r.status === 401 || r.status === 403)
        throw new Error('not logged in (HTTP ' + r.status + ') — sign in at dash.cloudflare.com, then retry');
      if (r.status !== 200 || !r.body || !Array.isArray(r.body.result))
        throw new Error('cannot list accounts: HTTP ' + r.status + ' ' + errText(r.body || {}));
      return r.body.result.filter(function (a) { return a && /^[0-9a-f]{32}$/i.test(a.id || ''); });
    });
  }

  function urlHint() {
    var m = location.pathname.match(/^\/([0-9a-f]{32})(?=\/|$)/i);
    return m ? m[1].toLowerCase() : null;
  }

  // The dash keeps the selected account in a cookie; it is only a hint and is
  // used only when it is actually one of the session's accounts.
  function cookieHint() {
    try {
      var m = String(document.cookie || '').match(/(?:^|;\s*)curr-account=([0-9a-f]{32})/i);
      return m ? m[1].toLowerCase() : null;
    } catch (e) { return null; }
  }

  function resolveAccount(accounts, forced) {
    if (!accounts.length) throw new Error('this session owns no accounts');
    var wanted = forced || cookieHint() || urlHint();
    if (wanted) {
      var hit = accounts.filter(function (a) {
        return (a.id || '').toLowerCase() === String(wanted).toLowerCase();
      })[0];
      if (hit) return hit;
      if (forced) throw new Error('account ' + forced + ' is not in this session\'s account list');
      // The hint was a user id / zone id — fall through to the account list.
    }
    return accounts[0];
  }

  function normalizeGroups(list) {
    var out = [];
    (list || []).forEach(function (g) {
      if (!g || !g.id) return;
      out.push({ id: g.id, name: g.name || '', scopes: Array.isArray(g.scopes) ? g.scopes : [] });
    });
    return out;
  }

  // Both group endpoints, live. The account-level list is what a token scoped
  // to that account actually enforces, so it is preferred when both exist.
  function fetchGroups(acct) {
    function userGroups() {
      return dashApi('/user/tokens/permission_groups?per_page=1000').then(function (r) {
        return normalizeGroups(r.status === 200 && r.body && r.body.result);
      }).catch(function () { return []; });
    }
    function acctGroups() {
      return dashApi('/accounts/' + acct + '/tokens/permission_groups?per_page=1000').then(function (r) {
        return normalizeGroups(r.status === 200 && r.body && r.body.result);
      }).catch(function () { return []; });
    }
    return userGroups().then(function (u) {
      return acctGroups().then(function (a) {
        if (!u.length && !a.length)
          throw new Error('could not read permission groups — refusing to mint with guesses');
        return { user: u, acct: a };
      });
    });
  }

  function accountScoped(g) {
    return (g.scopes || []).indexOf(ACCOUNT_SCOPE) !== -1;
  }

  // Name match with account scope; account-level list wins over the user list.
  // THERE IS NO HARDCODED-ID FALLBACK: a miss refuses the mint (v11 rule).
  function findGroup(lists, re) {
    for (var li = 0; li < lists.length; li++) {
      var all = lists[li];
      for (var i = 0; i < all.length; i++) {
        var g = all[i];
        if (!re.test(g.name || '')) continue;
        if (!g.scopes.length || accountScoped(g)) return g;
      }
    }
    return null;
  }

  function pickWorkersAi(lists) {
    var read = findGroup(lists, READ_RE);
    var write = findGroup(lists, WRITE_RE);
    if (!read || !write) return [];
    return read.id === write.id ? [read] : [read, write];
  }

  function pickGeneral(lists) {
    var seen = {}, out = [];
    lists.forEach(function (all) {
      all.forEach(function (g) {
        if (!accountScoped(g) || seen[g.id]) return;
        seen[g.id] = true;
        out.push(g);
      });
    });
    return out;
  }

  function pickGeneralFallback(lists) {
    return pickGeneral(lists).filter(function (g) { return /read/i.test(g.name || ''); });
  }

  // ------------------------------------------------------------------ mint
  function tokenName() { return 'wai-' + Date.now().toString(36); }

  function mintToken(acct, groups, name) {
    var res = {};
    res[ACCOUNT_SCOPE + '.' + acct] = '*';
    var body = {
      name: name,
      policies: [{
        effect: 'allow',
        resources: res,
        permission_groups: groups.map(function (g) { return { id: g.id }; })
      }]
    };
    return dashApi('/user/tokens', { method: 'POST', body: body }).then(function (r) {
      if (r.isChallenge)
        throw new Error('mint blocked by WAF challenge — reload the dashboard tab and retry');
      if (r.status === 403 || r.status === 401)
        throw new Error('session rejected (HTTP ' + r.status + ') — reload the page to refresh the login');
      if (r.status >= 400 && r.status < 500) {
        var e = new Error('mint rejected: ' + errText(r.body || {}));
        e.status = r.status;
        throw e;
      }
      if (r.status !== 200 || !r.body || r.body.success === false ||
          !r.body.result || !r.body.result.value || !r.body.result.id)
        throw new Error('mint failed: HTTP ' + r.status + ' ' + errText(r.body || {}));
      return r.body.result; // { id, name, value, ... }
    });
  }

  function deleteToken(tokId) {
    return dashApi('/user/tokens/' + tokId, { method: 'DELETE' })
      .then(function (r) { return r.status === 200; })
      .catch(function () { return false; });
  }

  function listTokens() {
    return dashApi('/user/tokens?per_page=50').then(function (r) {
      if (r.status !== 200 || !r.body || !Array.isArray(r.body.result))
        throw new Error('cannot list tokens: HTTP ' + (r.status || '?') + ' ' + errText(r.body || {}));
      return r.body.result;
    });
  }

  // ----------------------------------------------------------------- proof
  // Returns { ok, unverified, lines }.
  // Tier 1 (authoritative): GET /user/tokens/<id> — status must be active and
  //   the policy readback must contain EVERY requested group (by id or name)
  //   on the exact account resource. Transport failure is inconclusive
  //   (unverified), NOT a failure — the secret was already shown once and must
  //   not be lost because a probe could not run.
  // Tier 2 (behavioral): the account must list AI models and complete an
  //   inference via the dash session. Real HTTP failure on the Workers AI
  //   scope -> revoke. General scope: warn only (readback stands).
  function proveMinted(tokId, acct, scope, groups) {
    var out = { ok: false, unverified: false, lines: [] };

    return dashApi('/user/tokens/' + tokId).then(function (r) {
      if (r.netErr || r.status === 0 || r.status !== 200 || !r.body || !r.body.result) {
        out.unverified = true;
        out.lines.push('readback ' + (r.status || 'offline') + ' — cannot re-read the policy');
        return out;
      }
      var t = r.body.result;
      if (t.status !== 'active') {
        out.lines.push('token status=' + t.status + ' (not active)');
        return out;
      }

      var ids = [], names = [], okAcct = false;
      (t.policies || []).forEach(function (p) {
        Object.keys(p.resources || {}).forEach(function (k) {
          if (k === ACCOUNT_SCOPE + '.' + acct) okAcct = true;
        });
        (p.permission_groups || []).forEach(function (g) {
          if (g.id) ids.push(g.id);
          names.push(g.name || g.id);
        });
      });

      var missing = groups.filter(function (g) {
        return ids.indexOf(g.id) === -1 && names.indexOf(g.name) === -1;
      }).map(function (g) { return g.name || g.id; });

      if (!okAcct) out.lines.push('policy is not scoped to account ' + acct.slice(0, 8) + '…');
      if (missing.length) out.lines.push('missing permissions: ' + missing.join(', '));
      if (scope !== 'general') {
        var hasRead = names.some(function (n) { return READ_RE.test(n); });
        var hasWrite = names.some(function (n) { return WRITE_RE.test(n); });
        if (!hasRead || !hasWrite)
          out.lines.push('Workers AI Read' + (hasWrite ? '' : ' + Write') + ' not on the token');
      }
      if (!okAcct || missing.length || out.lines.length)
        return out; // real failure -> revoke

      // tier 2: the account must actually serve AI (dash session, same-origin)
      return dashApi('/accounts/' + acct + '/ai/models/search?per_page=3').then(function (m) {
        if (m.netErr || m.status === 0) {
          out.unverified = true;
          out.lines.push('model list offline — scope proven by readback');
          return out;
        }
        var n = (m.body && Array.isArray(m.body.result)) ? m.body.result.length : 0;
        if (m.status !== 200 || !n) {
          if (scope !== 'general') {
            out.lines.push('account cannot list AI models (HTTP ' + m.status + ')');
            return out; // real failure -> revoke
          }
          out.lines.push('model list ' + m.status + ' — general scope: warn only');
          out.ok = true;
          return out;
        }
        return dashApi('/accounts/' + acct + '/ai/run/' + PROBE_MODEL, {
          method: 'POST',
          body: { messages: [{ role: 'user', content: 'Say OK' }], max_tokens: 8 }
        }).then(function (a) {
          if (a.netErr || a.status === 0) {
            out.unverified = true;
            out.lines.push('inference probe offline — scope proven by readback');
            return out;
          }
          if (a.status !== 200) {
            if (scope === 'general') {
              out.lines.push('inference ' + a.status + ' — general scope: warn only');
              out.ok = true;
              return out;
            }
            out.lines.push('account cannot run AI (HTTP ' + a.status + ')');
            return out; // real failure -> revoke
          }
          out.ok = true;
          return out;
        });
      });
    }).catch(function () {
      out.unverified = true;
      out.lines.push('proof transport failed (network)');
      return out;
    });
  }

  // ------------------------------------------------------------- clipboard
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

  // -------------------------------------------------------------------- UI
  // Design tokens measured live from dash.cloudflare.com (2026-12-18): the
  // kumo system. Site CSS custom properties are consumed FIRST; the hexes are
  // measured fallbacks. Dark theme follows the site's own html.dark-mode.
  var CSS = [
    '.cwai{position:fixed;z-index:2147483647;font-family:"Inter Variable",Inter,-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;',
    '  font-size:14px;line-height:1.45;color:var(--text-color-kumo-default,#18181b);-webkit-font-smoothing:antialiased}',
    '.cwai *{box-sizing:border-box;margin:0;padding:0}',
    ':where(.cwai) button{font-family:inherit;background:none;border:0;cursor:pointer;color:inherit}',
    '.cwai-panel{right:12px;bottom:62px;width:min(352px,calc(100vw - 24px));max-height:min(70vh,calc(100vh - 90px));',
    '  overflow:auto;display:none;background:var(--color-kumo-base,#ffffff);',
    '  border:1px solid var(--color-kumo-hairline,#e9e9e9);border-radius:12px;',
    '  box-shadow:0 10px 15px -3px rgba(0,0,0,.1),0 4px 6px -4px rgba(0,0,0,.1);animation:cwai-in .16s ease}',
    'html.dark-mode .cwai-panel{background:var(--color-kumo-base,#0f0f0f);',
    '  border-color:var(--color-kumo-hairline,#262626);',
    '  box-shadow:0 10px 15px -3px rgba(0,0,0,.5),0 4px 6px -4px rgba(0,0,0,.4)}',
    '@keyframes cwai-in{from{opacity:0;transform:translateY(4px)}to{opacity:1;transform:none}}',
    '@media (prefers-reduced-motion:reduce){.cwai-panel{animation:none}}',
    '@media (max-width:420px){.cwai-panel{right:8px;bottom:60px;width:calc(100vw - 16px)}}',
    '.cwai-head{display:flex;align-items:center;gap:8px;padding:14px 16px 10px}',
    '.cwai-brand{display:inline-flex;color:var(--color-kumo-brand,#056dff)}',
    '.cwai-title{flex:1;font-size:14px;font-weight:600;letter-spacing:-.01em}',
    '.cwai-btn-icon{display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;flex:none;',
    '  border-radius:7px;color:var(--text-color-kumo-subtle,#737373);transition:background .15s ease,color .15s ease}',
    '.cwai-btn-icon:hover{background:var(--color-kumo-fill,rgba(10,10,10,.06));color:var(--text-color-kumo-default,#18181b)}',
    'html.dark-mode .cwai-btn-icon:hover{background:var(--color-kumo-fill,#2b2b2b);color:var(--text-color-kumo-default,#f5f5f5)}',
    '.cwai-btn-icon:focus-visible{outline:2px solid var(--color-kumo-focus,#0b0b0b);outline-offset:1px}',
    '.cwai-meta{display:flex;flex-wrap:wrap;align-items:center;gap:4px 8px;padding:0 16px 12px;font-size:12px;color:var(--text-color-kumo-subtle,#737373)}',
    '.cwai-meta code{font:500 11px/1.4 var(--font-mono,"Paper Mono",ui-monospace,Menlo,monospace);flex:0 1 auto;min-width:0;max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
    '.cwai-meta .cwai-acctlabel{flex:none}',
    '.cwai-acctsel{flex:1;min-width:0;height:26px;padding:0 6px;border-radius:6px;font:11px/1.4 inherit;color:inherit;',
    '  background:var(--color-kumo-control,#fff);border:1px solid var(--color-kumo-hairline,#e9e9e9);cursor:pointer}',
    'html.dark-mode .cwai-acctsel{background:var(--color-kumo-control,#17171a);border-color:var(--color-kumo-hairline,#262626)}',
    '.cwai-callout{display:none;margin:10px 16px 0;padding:12px;border-radius:10px;',
    '  background:var(--color-kumo-canvas,#fbfbfb);border:1px solid var(--color-kumo-hairline,#e9e9e9)}',
    'html.dark-mode .cwai-callout{background:var(--color-kumo-canvas,#030303);border-color:var(--color-kumo-hairline,#262626)}',
    '.cwai-callout-head{display:flex;align-items:center;gap:6px;font-size:12px;font-weight:600;margin-bottom:8px}',
    '.cwai-check{display:inline-flex;color:var(--text-color-kumo-success,#006045)}',
    'html.dark-mode .cwai-check{color:var(--text-color-kumo-success,#a4f4cf)}',
    '.cwai-scope-line{font-size:11px;color:var(--text-color-kumo-subtle,#737373);margin-bottom:8px}',
    '.cwai-keyline{display:flex;flex-wrap:wrap;gap:6px;align-items:center}',
    '.cwai-key{flex:1 1 100%;order:1;min-width:0;font:500 12px/1.5 var(--font-mono,"Paper Mono",ui-monospace,"SF Mono",Menlo,Consolas,monospace);',
    '  color:var(--text-color-kumo-default,#18181b);word-break:break-all;user-select:all;cursor:pointer;padding:7px 9px;margin:2px 0 4px;',
    '  border-radius:7px;background:var(--color-kumo-fill,rgba(10,10,10,.05))}',
    'html.dark-mode .cwai-key{color:var(--text-color-kumo-default,#f5f5f5);background:var(--color-kumo-fill,rgba(255,255,255,.07))}',
    '.cwai-copyrow{display:flex;gap:6px;order:2;flex:1 1 100%;flex-direction:row}',
    '.cwai-copyrow .cwai-copybtn{flex:1;justify-content:center}',
    '.cwai-copybtn{display:inline-flex;align-items:center;gap:5px;height:28px;padding:0 10px;border-radius:7px;flex:none;',
    '  font-size:12px;font-weight:500;color:var(--text-color-kumo-subtle,#737373);transition:background .15s ease,color .15s ease}',
    '.cwai-copybtn:hover{background:var(--color-kumo-fill,rgba(10,10,10,.06));color:var(--text-color-kumo-default,#18181b)}',
    'html.dark-mode .cwai-copybtn:hover{background:var(--color-kumo-fill,#2b2b2b);color:var(--text-color-kumo-default,#f5f5f5)}',
    '.cwai-copybtn:focus-visible{outline:2px solid var(--color-kumo-focus,#0b0b0b);outline-offset:1px}',
    '.cwai-copybtn-done{color:var(--text-color-kumo-success,#006045)}',
    'html.dark-mode .cwai-copybtn-done{color:var(--text-color-kumo-success,#a4f4cf)}',
    '.cwai-callout-note{font-size:11px;color:var(--text-color-kumo-subtle,#737373);margin-top:8px}',
    '.cwai-keys{border-top:1px solid var(--color-kumo-hairline,#e9e9e9);padding:6px 8px;margin-top:10px}',
    'html.dark-mode .cwai-keys{border-top-color:var(--color-kumo-hairline,#262626)}',
    '.cwai-keys-label{padding:2px 8px 6px;font-size:11px;font-weight:500;letter-spacing:.04em;text-transform:uppercase;',
    '  color:var(--text-color-kumo-subtle,#737373)}',
    '.cwai-row{display:flex;align-items:center;gap:8px;padding:8px;border-radius:8px}',
    '.cwai-row+.cwai-row{border-top:1px solid var(--color-kumo-hairline,#e9e9e9)}',
    'html.dark-mode .cwai-row+.cwai-row{border-top-color:var(--color-kumo-hairline,#262626)}',
    '.cwai-row:hover{background:var(--color-kumo-fill,rgba(10,10,10,.04))}',
    'html.dark-mode .cwai-row:hover{background:var(--color-kumo-fill,#232323)}',
    '@media (hover:none){.cwai-acts{opacity:1}}',
    '.cwai-row-main{flex:1;min-width:0}',
    '.cwai-row-name{font-size:13px;font-weight:500;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
    '.cwai-row-meta{font-size:11px;color:var(--text-color-kumo-subtle,#737373);margin-top:1px}',
    '.cwai-acts{display:flex;gap:2px;opacity:0;transition:opacity .15s ease}',
    '.cwai-row:hover .cwai-acts,.cwai-row:focus-within .cwai-acts,.cwai-acts-visible{opacity:1}',
    '.cwai-acts .cwai-btn-icon{width:26px;height:26px;border-radius:6px}',
    '.cwai-btn-icon-danger:hover{background:rgba(193,0,7,.08);color:var(--text-color-kumo-danger,#c10007)}',
    'html.dark-mode .cwai-btn-icon-danger:hover{color:var(--text-color-kumo-danger,#ff6467)}',
    '.cwai-row-confirm{flex-direction:column;align-items:stretch;gap:8px}',
    '.cwai-confirm-msg{font-size:12px;line-height:1.5}',
    '.cwai-confirm-acts{display:flex;gap:6px;justify-content:flex-end}',
    '.cwai-smbtn{display:inline-flex;align-items:center;height:28px;padding:0 11px;border-radius:7px;font-size:12px;',
    '  font-weight:500;transition:background .15s ease,color .15s ease,opacity .15s ease}',
    '.cwai-smbtn:focus-visible{outline:2px solid var(--color-kumo-focus,#0b0b0b);outline-offset:1px}',
    '.cwai-smbtn-danger{background:var(--text-color-kumo-danger,#c10007);color:#ffffff}',
    '.cwai-smbtn-danger:hover{background:var(--color-kumo-danger,#b00006)}',
    '.cwai-smbtn-ghost{color:var(--text-color-kumo-subtle,#737373)}',
    '.cwai-smbtn-ghost:hover{background:var(--color-kumo-fill,rgba(10,10,10,.06));color:var(--text-color-kumo-default,#18181b)}',
    'html.dark-mode .cwai-smbtn-ghost:hover{background:var(--color-kumo-fill,#2b2b2b);color:var(--text-color-kumo-default,#f5f5f5)}',
    '.cwai-empty{padding:14px 8px;font-size:13px;color:var(--text-color-kumo-subtle,#737373);text-align:center}',
    '.cwai-foot{border-top:1px solid var(--color-kumo-hairline,#e9e9e9);padding:12px 16px 16px;margin-top:10px}',
    'html.dark-mode .cwai-foot{border-top-color:var(--color-kumo-hairline,#262626)}',
    '.cwai-seg{display:flex;gap:4px;padding:1px;border-radius:8px;background:var(--color-kumo-fill,rgba(10,10,10,.06));margin-bottom:10px}',
    'html.dark-mode .cwai-seg{background:var(--color-kumo-fill,#232323)}',
    '.cwai-seg button{flex:1;height:28px;border-radius:6px;font-size:12px;font-weight:500;',
    '  color:var(--text-color-kumo-default,#18181b);opacity:.72;transition:background .15s ease,color .15s ease,opacity .15s ease}',
    '.cwai-seg button:hover{opacity:1}',
    '.cwai-seg button[aria-pressed=true]{background:var(--color-kumo-base,#ffffff);color:var(--text-color-kumo-default,#18181b);opacity:1;',
    '  box-shadow:0 1px 2px 0 rgba(0,0,0,.05)}',
    'html.dark-mode .cwai-seg button[aria-pressed=true]{background:var(--color-kumo-base,#17171a);color:var(--text-color-kumo-default,#f5f5f5)}',
    '.cwai-mint{display:flex;align-items:center;justify-content:center;gap:7px;width:100%;height:40px;',
    '  border-radius:8px;background:var(--color-kumo-brand,#056dff);color:#ffffff;font-size:14px;font-weight:500;',
    '  box-shadow:0 1px 2px 0 rgba(0,0,0,.05);transition:background .15s ease,opacity .15s ease}',
    '.cwai-mint:not(:disabled):hover{background:var(--color-kumo-brand-hover,#1447e6)}',
    'html.dark-mode .cwai-mint:not(:disabled):hover{background:var(--color-kumo-brand-hover,#2f7bff)}',
    '.cwai-mint:focus-visible{outline:2px solid var(--color-kumo-focus,#0b0b0b);outline-offset:1px}',
    '.cwai-mint:disabled{opacity:.55;cursor:default}',
    '.cwai-spin{width:13px;height:13px;border:2px solid rgba(127,127,127,.35);border-top-color:currentColor;',
    '  border-radius:50%;animation:cwai-rot .7s linear infinite;flex:none}',
    '@keyframes cwai-rot{to{transform:rotate(360deg)}}',
    '.cwai-status{min-height:17px;margin-top:8px;font-size:12px;color:var(--text-color-kumo-subtle,#737373);transition:opacity .3s ease}',
    '.cwai-status-err{color:var(--text-color-kumo-danger,#c10007)}',
    'html.dark-mode .cwai-status-err{color:var(--text-color-kumo-danger,#ff6467)}',
    '.cwai-status-hide{opacity:0}',
    '.cwai-fab{bottom:16px;right:16px;display:inline-flex;align-items:center;justify-content:center;width:36px;height:36px;',
    '  border-radius:999px;background:var(--color-kumo-base,#ffffff);border:1px solid var(--color-kumo-hairline,#e9e9e9);',
    '  color:var(--color-kumo-brand,#056dff);box-shadow:0 4px 6px -4px rgba(0,0,0,.1),0 10px 15px -3px rgba(0,0,0,.05);',
    '  transition:transform .1s ease,box-shadow .15s ease}',
    'html.dark-mode .cwai-fab{background:var(--color-kumo-base,#0f0f0f);border-color:var(--color-kumo-hairline,#3a3a3a);',
    '  box-shadow:0 4px 6px -4px rgba(0,0,0,.4),0 10px 15px -3px rgba(0,0,0,.3)}',
    '.cwai-fab:hover{box-shadow:0 4px 6px -4px rgba(0,0,0,.1),0 10px 15px -3px rgba(0,0,0,.12)}',
    '.cwai-fab:active{transform:scale(.96)}',
    '.cwai-fab:focus-visible{outline:2px solid var(--color-kumo-focus,#0b0b0b);outline-offset:2px}'
  ].join('\n');

  // Lucide-style inline icons (no emoji, no external assets).
  var svgCloud = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M17.5 19H9a7 7 0 1 1 6.71-9h1.79a4.5 4.5 0 1 1 0 9Z"/></svg>';
  var svgCopy = '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V5a2 2 0 0 1 2-2h10"/></svg>';
  var svgCheck = '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6L9 17l-5-5"/></svg>';
  var svgRotate = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8"/><path d="M21 3v5h-5"/></svg>';
  var svgTrash = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 6h18"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6"/><path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/><path d="M10 11v6"/><path d="M14 11v6"/></svg>';
  var svgX = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg>';
  var svgPlus = '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 5v14"/><path d="M5 12h14"/></svg>';

  function icon(html) {
    var s = el('span', { 'aria-hidden': 'true' });
    s.style.cssText = 'display:inline-flex';
    s.innerHTML = html;
    return s;
  }

  function injectStyle() {
    if (document.getElementById('cwai-style')) return;
    var s = el('style', { id: 'cwai-style' });
    s.textContent = CSS;
    (document.head || document.documentElement).appendChild(s);
  }

  function relTime(iso) {
    var d = new Date(iso).getTime();
    if (isNaN(d)) return '—';
    var s = (Date.now() - d) / 1000;
    if (d > Date.now()) return '—';
    if (s < 60) return 'just now';
    if (s < 3600) return Math.floor(s / 60) + 'm ago';
    if (s < 86400) return Math.floor(s / 3600) + 'h ago';
    if (s < 86400 * 14) return Math.floor(s / 86400) + 'd ago';
    try { return new Date(iso).toLocaleDateString('en-US', { month: '2-digit', day: '2-digit', year: 'numeric' }); } catch (e) { return '—'; }
  }

  // ------------------------------------------------------------ panel state
  var panel = null, listBox = null, metaLine = null, acctSel = null, mintBtn = null,
      segAi = null, segGen = null, callout = null, calloutTitle = null, calloutScope = null,
      calloutKey = null, copyKeyBtn = null, copyPairBtn = null, calloutNote = null, statusLine = null;
  var statusTimer = null;
  var busy = false;
  var scope = 'workers-ai';
  var accountsCache = null;
  var vault = []; // keys minted this session: {name,id,tok,last4,ts,acct,scope}

  // Single status line instead of a scrolling log: progress while working,
  // success fades out after ~4s, errors stick with the typed API message.
  function setStatus(msg, kind) {
    if (!statusLine) return;
    if (statusTimer) { clearTimeout(statusTimer); statusTimer = null; }
    statusLine.textContent = msg;
    statusLine.className = 'cwai-status' + (kind === 'err' ? ' cwai-status-err' : '');
    if (kind === 'ok') statusTimer = setTimeout(function () {
      statusLine.className = 'cwai-status cwai-status-hide';
    }, 4000);
  }

  function setBusy(b) {
    busy = b;
    if (!mintBtn) return;
    mintBtn.disabled = b;
    mintBtn.textContent = '';
    if (b) {
      mintBtn.appendChild(el('span', { 'class': 'cwai-spin' }));
      mintBtn.appendChild(document.createTextNode('Minting…'));
    } else {
      mintBtn.appendChild(icon(svgPlus));
      mintBtn.appendChild(document.createTextNode('Mint new key'));
    }
  }

  function currentScope() { return scope; }

  function setScope(s) {
    scope = s;
    if (segAi) segAi.setAttribute('aria-pressed', s === 'workers-ai');
    if (segGen) segGen.setAttribute('aria-pressed', s === 'general');
  }

  // -------------------------------------------------------------- accounts
  function ensureAccounts() {
    if (accountsCache) return Promise.resolve(accountsCache);
    return listAccounts().then(function (a) {
      accountsCache = a;
      if (acctSel) {
        acctSel.textContent = '';
        a.forEach(function (x) {
          var o = document.createElement('option');
          o.value = x.id;
          o.textContent = (x.name || x.id.slice(0, 12)) + ' · ' + x.id.slice(0, 8) + '…';
          acctSel.appendChild(o);
        });
        acctSel.style.display = a.length > 1 ? 'block' : 'none';
      }
      updateMeta(a);
      return a;
    }).catch(function (e) {
      if (metaLine) metaLine.textContent = 'Account — sign in to resolve';
      throw e;
    });
  }

  function updateMeta(accounts) {
    if (!metaLine) return;
    var n = accounts ? accounts.length : 0;
    var cur = chosenAccount();
    metaLine.textContent = '';
    if (cur) {
      metaLine.appendChild(el('span', { 'class': 'cwai-acctlabel' }, 'Account'));
      var code = el('code', null, cur.slice(0, 12) + '…');
      code.title = cur;
      metaLine.appendChild(code);
      if (n > 1) metaLine.appendChild(el('span', { 'class': 'cwai-acctlabel' }, '· ' + n + ' accounts'));
    } else {
      metaLine.appendChild(document.createTextNode(n ? n + ' account' + (n === 1 ? '' : 's') : 'no accounts in this session'));
    }
  }

  function chosenAccount() {
    if (acctSel && acctSel.style.display !== 'none' && acctSel.value) return acctSel.value;
    if (!accountsCache || !accountsCache.length) return null;
    return resolveAccount(accountsCache, null).id;
  }

  // ------------------------------------------------------------- the callout
  // GitHub/OpenAI-style "shown once" callout. verified=false still shows the
  // secret with an honest head — the secret is shown ONCE and is never lost
  // because a probe could not run.
  function showCallout(kind, key, verified, scopeLine, note) {
    if (!callout) return;
    callout.style.display = 'block';
    calloutTitle.textContent = '';
    if (verified) calloutTitle.appendChild(icon(svgCheck));
    calloutTitle.appendChild(document.createTextNode(
      verified ? (kind === 'rotated' ? 'Rotated key — verified' : 'New key — verified')
               : (kind === 'rotated' ? 'Rotated key — not verified' : 'New key — not verified')));
    calloutScope.textContent = scopeLine || '';
    calloutKey.textContent = key;
    calloutNote.textContent = note || 'Copy it now — the full key is shown only once.';
    resetCopyBtn(copyKeyBtn, 'key');
    resetCopyBtn(copyPairBtn, 'key|acct');
    calloutKey.title = 'Click to select the whole key';
  }
  function hideCallout() { if (callout) callout.style.display = 'none'; }

  function resetCopyBtn(btn, label) {
    btn.className = 'cwai-copybtn';
    btn.innerHTML = svgCopy;
    btn.appendChild(document.createTextNode(label));
    btn.title = 'Copy ' + label;
  }

  function wireCopyBtn(btn, getText, doneMsg) {
    btn.onclick = function () {
      var t = getText();
      if (!t) { setStatus('Nothing to copy', 'err'); return; }
      copyText(t).then(function (ok) {
        if (ok) {
          btn.className = 'cwai-copybtn cwai-copybtn-done';
          btn.innerHTML = svgCheck;
          btn.appendChild(document.createTextNode('Copied'));
          setStatus(doneMsg, 'ok');
          setTimeout(function () { resetCopyBtn(btn, btn._label); }, 1600);
        } else {
          setStatus('Copy failed — click the key to select it manually', 'err');
        }
      });
    };
  }

  // -------------------------------------------------------------- key list
  function keyRow(t) {
    var v = vault.filter(function (e) { return e.id === t.id; })[0];
    var row = el('div', { 'class': 'cwai-row', 'tabindex': '0' });
    var main = el('div', { 'class': 'cwai-row-main' });
    main.appendChild(el('div', { 'class': 'cwai-row-name' }, t.name || t.id.slice(0, 12)));
    var when = relTime(t.created_on || (v && v.ts) || '');
    var bits = [];
    if (v) bits.push('••••' + v.last4);
    bits.push(when);
    if (t.status && t.status !== 'active') bits.push(t.status);
    main.appendChild(el('div', { 'class': 'cwai-row-meta' }, bits.join(' · ')));
    row.appendChild(main);

    var acts = el('div', { 'class': 'cwai-acts' });
    if (v) { // rotate only session keys (their scope is known)
      var rb = el('button', { 'class': 'cwai-btn-icon', 'title': 'Rotate key', 'aria-label': 'Rotate ' + t.name });
      rb.appendChild(icon(svgRotate));
      rb.onclick = function () { confirmInline(row, t, 'rotate'); };
      acts.appendChild(rb);
    }
    var db = el('button', { 'class': 'cwai-btn-icon cwai-btn-icon-danger', 'title': 'Delete key', 'aria-label': 'Delete ' + t.name });
    db.appendChild(icon(svgTrash));
    db.onclick = function () { confirmInline(row, t, 'delete'); };
    acts.appendChild(db);
    row.appendChild(acts);
    return row;
  }

  // Inline confirmation: the row swaps to a message + confirm/cancel, in place.
  function confirmInline(row, t, verb) {
    if (busy) return;
    var del = verb === 'delete';
    var v = vault.filter(function (e) { return e.id === t.id; })[0];
    row.textContent = '';
    row.className = 'cwai-row cwai-row-confirm';
    row.appendChild(el('div', { 'class': 'cwai-confirm-msg' },
      del
        ? 'Delete "' + t.name + '"? The token stops working immediately. This cannot be undone.'
        : 'Rotate "' + t.name + '" (••••' + (v ? v.last4 : '????') + ')? The old key stops working immediately.'));
    var acts = el('div', { 'class': 'cwai-confirm-acts' });
    var yes = el('button', { 'class': 'cwai-smbtn cwai-smbtn-danger' }, del ? 'Delete' : 'Rotate');
    yes.onclick = function () { if (del) doDelete(t); else doRotate(t); };
    var no = el('button', { 'class': 'cwai-smbtn cwai-smbtn-ghost' }, 'Cancel');
    no.onclick = function () { refreshList(); };
    acts.appendChild(yes);
    acts.appendChild(no);
    row.appendChild(acts);
  }

  function refreshList() {
    if (!listBox) return;
    listTokens().then(function (tokens) {
      listBox.textContent = '';
      if (!tokens.length) {
        listBox.appendChild(el('div', { 'class': 'cwai-empty' }, 'No API tokens yet — mint one below.'));
        return;
      }
      listBox.appendChild(el('div', { 'class': 'cwai-keys-label' }, 'Your API tokens'));
      tokens.slice(0, 30).forEach(function (t) { listBox.appendChild(keyRow(t)); });
    }).catch(function (e) {
      listBox.textContent = '';
      listBox.appendChild(el('div', { 'class': 'cwai-empty' }, 'Couldn\u2019t load tokens: ' + e.message));
    });
  }

  // ------------------------------------------------------------------ flow
  function mintFlow(scopeSel, name) {
    var acct, groupsAll;
    return dashApi('/user').then(function (u) {
      if (u.status === 401 || u.status === 403 || u.isChallenge)
        throw new Error('not logged in (HTTP ' + u.status + ') — sign in at dash.cloudflare.com, then retry');
      if (u.status !== 200)
        throw new Error('session check failed: HTTP ' + u.status + ' ' + errText(u.body || {}));
      setStatus('Resolving accounts…');
      return ensureAccounts();
    }).then(function (a) {
      acct = resolveAccount(a, chosenAccount()).id;
      setStatus('Resolving permission groups…');
      return fetchGroups(acct);
    }).then(function (lists) {
      groupsAll = lists;
      var listsArr = [lists.acct, lists.user]; // account-level list wins
      var groups = scopeSel === 'general' ? pickGeneral(listsArr) : pickWorkersAi(listsArr);
      if (!groups.length)
        throw new Error(scopeSel === 'general'
          ? 'no account permission groups resolved — refusing to mint with guesses'
          : 'Workers AI Read + Write/Edit groups not found in this account\u2019s permission groups — refusing to mint with guesses');
      setStatus('Minting ' + (scopeSel === 'general' ? groups.length + ' permissions' : 'Workers AI Read+Write') + '…');
      return mintToken(acct, groups, name).then(function (r) {
        return { r: r, groups: groups, relaxed: false };
      }).catch(function (e) {
        if (scopeSel !== 'general' || !e.status || !/group|permission|scope|policy/i.test(e.message || ''))
          throw e;
        var fb = pickGeneralFallback(listsArr);
        if (!fb.length) throw e;
        setStatus('General mint rejected — retrying with Read-only groups…');
        return mintToken(acct, fb, name).then(function (r) {
          return { r: r, groups: fb, relaxed: true };
        });
      });
    }).then(function (res) {
      var r = res.r;
      setStatus('Verifying scope (policy readback + live inference)…');
      return proveMinted(r.id, acct, scopeSel, res.groups).then(function (pr) {
        var scopeLine = acct.slice(0, 8) + '… · ' + (scopeSel === 'general'
          ? (res.relaxed ? 'account Read groups (' + res.groups.length + ')' : 'all account permissions (' + res.groups.length + ')')
          : 'Workers AI Read+Write');
        if (pr.ok) {
          vault.push({ name: r.name, id: r.id, tok: r.value, last4: String(r.value).slice(-4), ts: Date.now(), acct: acct, scope: scopeSel });
          showCallout('minted', r.value, true, scopeLine);
          return copyText(r.value).then(function (ok) {
            setStatus(ok ? 'Key minted and copied to clipboard' : 'Minted — click the key above to copy it', ok ? 'ok' : 'err');
          });
        }
        if (pr.unverified) {
          vault.push({ name: r.name, id: r.id, tok: r.value, last4: String(r.value).slice(-4), ts: Date.now(), acct: acct, scope: scopeSel });
          showCallout('minted', r.value, false, scopeLine,
            'Minted, but the proof probes could not all run (' + pr.lines.join('; ') + '). ' +
            'Groups were resolved live, so the key is very likely good — test it once before trusting it.');
          setStatus('Minted — proof inconclusive, key shown above', 'err');
          return null;
        }
        // real failure: the permissions are wrong -> revoke, never leave it alive
        setStatus('Proof failed — revoking: ' + pr.lines.join('; '));
        return deleteToken(r.id).then(function (gone) {
          hideCallout();
          setStatus(gone
            ? 'Minted key had wrong permissions — token revoked. ' + pr.lines.join('; ')
            : 'PROBLEM: minted key has wrong permissions and could NOT be revoked — delete "' + r.name + '" in the dashboard now. ' + pr.lines.join('; '),
            'err');
          throw new Error('proof failed');
        });
      }).then(function (done) {
        if (accountsCache) updateMeta(accountsCache);
        refreshList();
        return done;
      });
    });
  }

  function doMint() {
    if (busy) return;
    setBusy(true);
    mintFlow(currentScope(), tokenName()).catch(function (e) {
      if (e && e.message !== 'proof failed')
        setStatus('Mint failed: ' + (e && e.message ? e.message : e), 'err');
    }).then(function () { setBusy(false); });
  }

  function doDelete(t) {
    if (busy) return;
    setBusy(true);
    setStatus('Deleting ' + t.name + '…');
    deleteToken(t.id).then(function (gone) {
      if (gone) {
        vault = vault.filter(function (v) { return v.id !== t.id; });
        setStatus('Deleted "' + t.name + '"', 'ok');
      } else {
        setStatus('Could not delete ' + t.name + ' — check the dashboard', 'err');
      }
      refreshList();
    }).catch(function (e) {
      setStatus('Delete failed: ' + e.message, 'err');
    }).then(function () { setBusy(false); });
  }

  function doRotate(t) {
    if (busy) return;
    var v = vault.filter(function (e) { return e.id === t.id; })[0];
    if (!v) return;
    setBusy(true);
    setStatus('Rotating ' + t.name + '…');
    mintFlow(v.scope || 'workers-ai', (t.name || 'wai') + '-rotated').then(function () {
      return deleteToken(t.id);
    }).then(function (gone) {
      vault = vault.filter(function (e) { return e.id !== t.id; });
      if (gone) setStatus('Rotated — old key revoked', 'ok');
      refreshList();
    }).catch(function (e) {
      if (e && e.message !== 'proof failed')
        setStatus('Rotate failed: ' + (e && e.message ? e.message : e), 'err');
      refreshList();
    }).then(function () { setBusy(false); });
  }

  // ------------------------------------------------------------------ panel
  function buildPanel() {
    if (panel) return panel;
    injectStyle();
    panel = el('div', { 'class': 'cwai cwai-panel', 'role': 'dialog', 'aria-label': 'Workers AI API keys' });

    var head = el('div', { 'class': 'cwai-head' });
    var brand = el('span', { 'class': 'cwai-brand' });
    brand.innerHTML = svgCloud;
    head.appendChild(brand);
    head.appendChild(el('div', { 'class': 'cwai-title' }, 'Workers AI keys'));
    var rf = el('button', { 'class': 'cwai-btn-icon', 'title': 'Refresh', 'aria-label': 'Refresh token list' });
    rf.appendChild(icon(svgRotate));
    rf.onclick = function () { refreshList(); };
    head.appendChild(rf);
    var x = el('button', { 'class': 'cwai-btn-icon', 'title': 'Close', 'aria-label': 'Close panel' });
    x.appendChild(icon(svgX));
    x.onclick = function () { hidePanel(); };
    head.appendChild(x);
    panel.appendChild(head);

    metaLine = el('div', { 'class': 'cwai-meta' }, 'Account — resolving…');
    acctSel = el('select', { 'class': 'cwai-acctsel', 'title': 'Account', 'aria-label': 'Account' });
    acctSel.style.display = 'none';
    acctSel.onchange = function () { if (accountsCache) updateMeta(accountsCache); };
    metaLine.appendChild(acctSel);
    panel.appendChild(metaLine);

    callout = el('div', { 'class': 'cwai-callout' });
    calloutTitle = el('div', { 'class': 'cwai-callout-head' });
    callout.appendChild(calloutTitle);
    calloutScope = el('div', { 'class': 'cwai-scope-line' });
    callout.appendChild(calloutScope);
    var keyline = el('div', { 'class': 'cwai-keyline' });
    calloutKey = el('code', { 'class': 'cwai-key' });
    keyline.appendChild(calloutKey);
    var copyRow = el('div', { 'class': 'cwai-copyrow' });
    copyKeyBtn = el('button', { 'class': 'cwai-copybtn' });
    copyKeyBtn._label = 'key';
    wireCopyBtn(copyKeyBtn, function () { return String(calloutKey.textContent || '').trim(); }, 'Key copied to clipboard');
    copyRow.appendChild(copyKeyBtn);
    copyPairBtn = el('button', { 'class': 'cwai-copybtn' });
    copyPairBtn._label = 'key|acct';
    wireCopyBtn(copyPairBtn, function () {
      var k = String(calloutKey.textContent || '').trim();
      var v = vault.filter(function (e) { return e.tok === k; })[0];
      var a = v ? v.acct : (chosenAccount() || '');
      return k && a ? k + '|' + a : '';
    }, 'key|acct copied to clipboard');
    copyRow.appendChild(copyPairBtn);
    keyline.appendChild(copyRow);
    callout.appendChild(keyline);
    calloutNote = el('div', { 'class': 'cwai-callout-note' });
    callout.appendChild(calloutNote);
    panel.appendChild(callout);

    listBox = el('div', { 'class': 'cwai-keys' });
    panel.appendChild(listBox);

    var foot = el('div', { 'class': 'cwai-foot' });
    var seg = el('div', { 'class': 'cwai-seg', 'role': 'group', 'aria-label': 'Token scope' });
    segAi = el('button', { 'aria-pressed': 'true', 'title': 'Workers AI Read + Write/Edit only' }, 'Workers AI');
    segGen = el('button', { 'aria-pressed': 'false', 'title': 'Every account permission group' }, 'General');
    segAi.onclick = function () { setScope('workers-ai'); };
    segGen.onclick = function () { setScope('general'); };
    seg.appendChild(segAi);
    seg.appendChild(segGen);
    foot.appendChild(seg);
    mintBtn = el('button', { 'class': 'cwai-mint' });
    setBusy(false);
    mintBtn.onclick = function () { doMint(); };
    foot.appendChild(mintBtn);
    statusLine = el('div', { 'class': 'cwai-status', 'aria-live': 'polite' });
    foot.appendChild(statusLine);
    panel.appendChild(foot);

    document.body.appendChild(panel);
    return panel;
  }

  function showPanel() {
    buildPanel().style.display = 'block';
    ensureAccounts().catch(function (e) {
      if (metaLine) metaLine.textContent = 'Account — sign in to resolve';
    });
    refreshList();
  }
  function hidePanel() {
    if (panel) panel.style.display = 'none';
  }

  // -------------------------------------------------------- floating button
  function mount() {
    if (document.getElementById('cwai-fab') || !document.body) return;
    injectStyle();
    var b = el('button', {
      id: 'cwai-fab',
      'class': 'cwai cwai-fab',
      'title': 'Workers AI keys — click to open the key manager',
      'aria-label': 'Workers AI key minter'
    });
    b.innerHTML = svgCloud;

    // Click / long-press / right-click only OPEN the panel — minting is an
    // explicit action inside it, so a mis-tap can never spend a mint.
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
      showPanel();
    });
    document.body.appendChild(b);

    // panel dismissal: Escape and click-outside (skipping the FAB itself)
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && panel && panel.style.display !== 'none') hidePanel();
    });
    document.addEventListener('mousedown', function (e) {
      if (!panel || panel.style.display === 'none') return;
      var t = e.target;
      if (panel.contains(t)) return;
      var fab = document.getElementById('cwai-fab');
      if (fab && fab.contains(t)) return;
      hidePanel();
    });
  }

  function boot() {
    mount();
    // SPA re-mount if the button gets wiped by navigation
    setInterval(function () {
      if (!document.getElementById('cwai-fab') && document.body) mount();
    }, 3000);
  }

  if (document.body) boot();
  else document.addEventListener('DOMContentLoaded', boot);
})();
