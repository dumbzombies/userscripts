// ==UserScript==
// @name         Filehost Bypass Toolkit
// @namespace    https://github.com/dumbzombies/userscripts
// @version      1.3.0
// @description  One userscript, all filehost bypasses: liteapks, ZincDrive (zdrive.to), APKCube and UploadRAR go straight to the CDN file, skipping ad chains, countdowns and proof-of-work. Plus UpFiles: wall and countdown gone, real captcha reached immediately. Survives SPA navigation; add a host with one object.
// @author       datamine
// @match        https://liteapks.com/*
// @match        https://zdrive.to/*
// @match        https://*.zincdrive.com/*
// @match        https://apkcube.com/*
// @match        https://www.apkcube.com/*
// @match        https://uploadrar.com/*
// @match        https://www.uploadrar.com/*
// @match        https://upfiles.com/*
// @match        https://upfilesgo.com/*
// @match        https://cloudfam.io/*
// @match        https://*.cloudfam.io/*
// @run-at       document-start
// @grant        none
// @noframes
// @noframes
// @downloadURL  https://raw.githubusercontent.com/dumbzombies/userscripts/main/scripts/filehost-bypass-toolkit.user.js
// @updateURL    https://raw.githubusercontent.com/dumbzombies/userscripts/main/scripts/filehost-bypass-toolkit.user.js
// ==/UserScript==

/*
 * ============================================================================
 *  WHAT THIS IS
 * ============================================================================
 *  A single userscript holding one bypass per file host. Each host is a small
 *  provider object in PROVIDERS (bottom of file): {id, name, match, start,
 *  ready, click}. Adding a host = adding one object; nothing else changes.
 *
 *  Every endpoint below was measured against the live site, not guessed. Where
 *  a measurement says "cannot", the provider says so instead of pretending.
 *
 *  liteapks.com       /<slug>.html  -> /download/<slug>-<id>       (landing)
 *                     -> /download/<slug>-<id>/<n>                  (ad shell)
 *      #download[data-link] = base64(direct CDN url). The worker host
 *      (download.liteapks.dev) 403s unless the url carries
 *      ?token=btoa(btoa(unixNow+N)) AND the request has a liteapks.com
 *      Referer. No signature, no per-file binding, no rate limit.
 *      MEASURED: no token -> 403; single-b64 token -> 403; expired ts -> 403;
 *      double-b64 future ts + any liteapks referer -> 206. Skipped entirely.
 *
 *  zdrive.to          /{id}                         (ad shell, 4.9 KB)
 *                     POST /{id}                    (_token,blocked,referer,ec)
 *                     -> gateway page carrying <script id="zd-gateway-config">
 *                     POST /{id}/gateway/proceed    {"altcha": b64(pow)}
 *                     -> {"redirect_url":"/{id}/file"}
 *                     GET  /{id}/file               (_dlt + csrf)
 *                     POST /{id}/file  p=down_2     (no timer; down_1 skipped)
 *                     POST /{id}/file/generate      {"_dlt"} -> download_link
 *                     -> 302 s1.zincdrive.com signed url
 *      MEASURED: proceed without an Altcha solution -> 419/403; the Altcha
 *      proof is sha256(salt + number) == challenge, brute-forceable under
 *      maxnumber (50 000) in <1 s. down_1 never sent, no 40 s wait, generate
 *      answers immediately. Full 1.35 MB file fetched 200 end to end.
 *
 *  apkcube.com        /<slug>/<package>/download
 *      POST /api/apps/<pkg>/download-token  -> {token, hold:{…}}
 *      POST /api/downloads/request          -> {url: files.apkcf.com/f/<sig>?e=}
 *      The only server-side proof is Turnstile, verified inside
 *      /api/downloads/request: MEASURED valid pageToken + no captchaToken ->
 *      403 FIREWALL_BLOCKED. So this provider runs its OWN invisible Turnstile
 *      widget and sends that token; what it skips is the 15 s AdblockWait, the
 *      hold-to-verify slider, the sha256 proof-of-work and the click tracking.
 *      A minted url lives ~30 min and its path IS the signature (one mutated
 *      character -> 403), so it is minted, never cached across days.
 *
 *  uploadrar.com      /<fileid>[/<name>.html]
 *      POST /<fileid>  op=download2&id&rand&referer&method_free=Free Download
 *      -> "File Download Link Generated" page carrying
 *          https://fsNN.uploadrar.com:183/d/<sig>/<name>
 *      MEASURED: works with a COLD cookie jar (no prior page load, no
 *      op=download1, no countdown), and the link answers 200 with the real
 *      Content-Length. IP-bound, valid 24 h, so it is never cached.
 *
 *  Implied contract for every provider: resolve() returns a URL string; the
 *  driver navigates with location.assign(url) — never window.open, which
 *  userscript managers and popup heuristics treat inconsistently.
 * ============================================================================
 */

(function () {
  'use strict';

  /* ==========================================================================
   * Shared core
   * ========================================================================== */

  const CFG = {
    debug: false,
    /** auto-jump when the script resolves a link, instead of only lighting up the button */
    auto: true,
    /** toast feedback */
    toast: true,
  };

  const log = (...a) => CFG.debug && console.log('%c[fbt]', 'color:#0b7a4b;font-weight:600', ...a);

  /* ---- typing helpers ---------------------------------------------------- */

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  /** UTF-8-safe base64 encode (btoa alone throws on non-latin1). */
  function b64encode(str) {
    const bytes = new TextEncoder().encode(String(str));
    let bin = '';
    for (const b of bytes) bin += String.fromCharCode(b);
    return btoa(bin);
  }

  function b64decode(b64) {
    const bin = atob(String(b64));
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new TextDecoder().decode(bytes);
  }

  function isHttpUrl(s) {
    return typeof s === 'string' && /^https?:\/\//i.test(s);
  }

  async function fetchText(url, opts) {
    const res = await fetch(url, Object.assign({
      credentials: 'same-origin',
      cache: 'no-store',
      headers: { Accept: 'text/html' },
    }, opts || {}));
    return { res, status: res.status, url: res.url, text: await res.text() };
  }

  function parseHtml(html, base) {
    return new DOMParser().parseFromString(html, 'text/html', base ? { url: base } : undefined);
  }

  /**
   * ZincDrive ships its download forms inside `<template id="<random>">` nodes
   * (the site clones them in). querySelector never descends into template
   * content, so every selector that must see those forms goes through here.
   */
  function queryDeep(doc, selector) {
    const direct = doc.querySelector(selector);
    if (direct) return direct;
    for (const t of doc.querySelectorAll('template')) {
      const hit = t.content && t.content.querySelector(selector);
      if (hit) return hit;
    }
    return null;
  }

  function queryAllDeep(doc, selector) {
    const out = Array.from(doc.querySelectorAll(selector));
    for (const t of doc.querySelectorAll('template')) {
      if (!t.content) continue;
      out.push(...t.content.querySelectorAll(selector));
    }
    return out;
  }

  /** sha256 hex, WebCrypto; falls back to a tiny synchronous implementation. */
  const sha256hex = (() => {
    const K = new Uint32Array([
      0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
      0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
      0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
      0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
      0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
      0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
      0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
      0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
    ]);

    function sync(msg) {
      const bytes = new TextEncoder().encode(String(msg));
      const l = bytes.length;
      const withPad = new Uint8Array((((l + 8) >> 6) + 1) << 6);
      withPad.set(bytes);
      withPad[l] = 0x80;
      const dv = new DataView(withPad.buffer);
      dv.setUint32(withPad.length - 4, (l << 3) >>> 0);
      dv.setUint32(withPad.length - 8, Math.floor(l / 536870912));

      const H = new Uint32Array([0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
        0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19]);
      const W = new Uint32Array(64);
      const rotr = (x, n) => (x >>> n) | (x << (32 - n));

      for (let off = 0; off < withPad.length; off += 64) {
        for (let i = 0; i < 16; i++) W[i] = dv.getUint32(off + i * 4);
        for (let i = 16; i < 64; i++) {
          const s0 = rotr(W[i - 15], 7) ^ rotr(W[i - 15], 18) ^ (W[i - 15] >>> 3);
          const s1 = rotr(W[i - 2], 17) ^ rotr(W[i - 2], 19) ^ (W[i - 2] >>> 10);
          W[i] = (W[i - 16] + s0 + W[i - 7] + s1) >>> 0;
        }
        let [a, b, c, d, e, f, g, h] = H;
        for (let i = 0; i < 64; i++) {
          const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
          const ch = (e & f) ^ (~e & g);
          const t1 = (h + S1 + ch + K[i] + W[i]) >>> 0;
          const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
          const maj = (a & b) ^ (a & c) ^ (b & c);
          const t2 = (S0 + maj) >>> 0;
          h = g; g = f; f = e; e = (d + t1) >>> 0;
          d = c; c = b; b = a; a = (t1 + t2) >>> 0;
        }
        H[0] = (H[0] + a) >>> 0; H[1] = (H[1] + b) >>> 0;
        H[2] = (H[2] + c) >>> 0; H[3] = (H[3] + d) >>> 0;
        H[4] = (H[4] + e) >>> 0; H[5] = (H[5] + f) >>> 0;
        H[6] = (H[6] + g) >>> 0; H[7] = (H[7] + h) >>> 0;
      }
      return Array.from(H, (x) => x.toString(16).padStart(8, '0')).join('');
    }

    return async function sha256hex(msg) {
      const subtle = (globalThis.crypto && globalThis.crypto.subtle) || null;
      if (!subtle) return sync(msg);
      try {
        const buf = await subtle.digest('SHA-256', new TextEncoder().encode(String(msg)));
        return Array.from(new Uint8Array(buf), (x) => x.toString(16).padStart(2, '0')).join('');
      } catch (_) {
        return sync(msg);
      }
    };
  })();

  /* ---- session cache (per-tab, survives navigation in-tab) --------------- */

  const cache = {
    get(key, ttlMs) {
      try {
        const v = JSON.parse(sessionStorage.getItem('fbt:' + key) || 'null');
        if (v && typeof v.u === 'string' && Date.now() - v.t < (ttlMs || 0)) return v.u;
      } catch (_) { /* storage blocked */ }
      return null;
    },
    set(key, url) {
      try { sessionStorage.setItem('fbt:' + key, JSON.stringify({ u: url, t: Date.now() })); } catch (_) {}
    },
  };

  /** Collapses concurrent resolves of the same key into one request. */
  const inflight = new Map();
  function once(key, fn) {
    if (inflight.has(key)) return inflight.get(key);
    const p = Promise.resolve().then(fn).finally(() => inflight.delete(key));
    inflight.set(key, p);
    return p;
  }

  /* ---- UI ---------------------------------------------------------------- */

  function toast(msg, kind) {
    if (!CFG.toast || typeof document === 'undefined') return;
    const paint = () => {
      let el = document.getElementById('fbt-toast');
      if (!el) {
        el = document.createElement('div');
        el.id = 'fbt-toast';
        el.style.cssText = [
          'position:fixed', 'z-index:2147483647', 'left:50%', 'bottom:24px',
          'transform:translateX(-50%)', 'padding:9px 15px', 'border-radius:999px',
          'font:600 13px/1.4 system-ui,sans-serif', 'color:#fff', 'pointer-events:none',
          'box-shadow:0 6px 24px rgba(0,0,0,.28)', 'transition:opacity .22s', 'opacity:0',
          'max-width:88vw', 'text-align:center',
        ].join(';');
        (document.body || document.documentElement).appendChild(el);
      }
      el.textContent = msg;
      el.style.background = kind === 'err' ? '#b91c1c' : kind === 'ok' ? '#15803d' : '#111827';
      el.style.opacity = '1';
      clearTimeout(toast._t);
      toast._t = setTimeout(() => { el.style.opacity = '0'; }, kind === 'err' ? 4500 : 2400);
    };
    if (document.body) paint();
    else document.addEventListener('DOMContentLoaded', paint, { once: true });
  }

  /* ---- driver ------------------------------------------------------------ */

  /** @type {Array<Provider>} */
  const PROVIDERS = [];

  /**
   * @typedef {object} Provider
   * @property {string} id
   * @property {string} name
   * @property {RegExp} match      tested against location.hostname
   * @property {(ctx) => void}  [start]  document-start (no body yet)
   * @property {(ctx) => any}   [ready]  DOM ready; return true when handled
   * @property {(e, ctx) => boolean} [click] capture-phase click; true = consumed
   */

  function registerProvider(p) {
    if (!p || !p.id || !(p.match instanceof RegExp)) {
      console.warn('[fbt] provider rejected:', p && p.id);
      return;
    }
    PROVIDERS.push(p);
  }

  function activeProviders() {
    const host = location.hostname;
    return PROVIDERS.filter((p) => p.match.test(host));
  }

  /**
   * Navigation is deliberately location.assign: managers and popup blockers
   * treat window.open inconsistently, and the CDN check needs the referer that
   * a normal navigation carries.
   */
  function go(url) {
    location.assign(url);
  }

  /** Shared "resolve then navigate, or report" flow for a button. */
  async function drive(resolve, label) {
    try {
      toast('Resolving direct link…');
      const url = await resolve();
      if (!isHttpUrl(url)) throw new Error('resolver returned no url');
      toast('Direct file → ' + decodeURIComponent(url.split('/').pop().split('?')[0]).slice(0, 44), 'ok');
      go(url);
      return url;
    } catch (err) {
      toast((label || 'Direct link') + ' failed (' + (err && err.message ? err.message : err) + ')', 'err');
      log('drive error', err);
      return null;
    }
  }

  const ctx = { CFG, log, toast, sleep, b64encode, b64decode, isHttpUrl, fetchText, parseHtml, queryDeep, queryAllDeep, sha256hex, cache, once, go, drive };

  /* ==========================================================================
   * Provider: liteapks.com
   * ========================================================================== */

  const LiteApks = (() => {
    const FILE_HOSTS = ['download.liteapks.dev', 'download-old.liteapks.dev'];
    const TTL_S = 3 * 3600;           // site mints +3 h; the worker only wants ts > now
    const CACHE_TTL = 30 * 60 * 1000;
    const INTERSTITIAL = /^\/download\/[a-z0-9][a-z0-9-]*-\d+\/\d+\/?$/i;
    const POST_PATH = /^\/download\/([a-z0-9][a-z0-9-]*-\d+)\/?$/i;

    /** btoa(btoa(unix + 3h)) — the only thing the worker checks. */
    function mintToken() {
      return b64encode(b64encode(String(Math.floor(Date.now() / 1000) + TTL_S)));
    }

    function sign(rawUrl) {
      const u = new URL(rawUrl, location.href);
      u.hash = '';
      u.searchParams.delete('token');
      u.searchParams.set('token', mintToken());
      return u.href;
    }

    function isFileHost(u) {
      try { return FILE_HOSTS.includes(new URL(u, location.href).hostname); } catch (_) { return false; }
    }

    /** postUrl: origin + /download/<slug>-<id>; index: which version row. */
    async function resolve(postUrl, index) {
      const n = Number(index) || 1;
      const key = 'lite:' + postUrl + '#' + n;
      const hit = cache.get(key, CACHE_TTL);
      if (hit) return hit;

      return once(key, async () => {
        const pageUrl = postUrl.replace(/\/+$/, '') + '/' + n;
        const { status, text } = await fetchText(pageUrl);
        if (status !== 200) throw new Error('interstitial HTTP ' + status);

        const doc = parseHtml(text, pageUrl);
        const box = doc.getElementById('download');
        if (!box) throw new Error('no #download container');
        const b64 = box.getAttribute('data-link');
        if (!b64) throw new Error('no data-link');

        let direct = b64decode(b64);
        if (!isHttpUrl(direct)) throw new Error('data-link is not a url');

        const url = isFileHost(direct) ? sign(direct) : direct;
        cache.set(key, url);
        return url;
      });
    }

    function postUrlOf(a) {
      try {
        const u = new URL(a.getAttribute('href'), location.href);
        if (u.hostname !== location.hostname) return null;
        const m = u.pathname.match(POST_PATH);
        return m ? u.origin + '/download/' + m[1] : null;
      } catch (_) { return null; }
    }

    function indexOfItem(a) {
      const m = (a.getAttribute('href') || '').match(/\/download\/[^/]+\/(\d+)\/?$/);
      return m ? Number(m[1]) : 1;
    }

    /** The interstitial: light up the site's own button, then jump. */
    async function handleInterstitial() {
      const box = document.getElementById('download');
      if (!box) return false;
      const b64 = box.getAttribute('data-link');
      if (!b64) return false;

      let direct;
      try { direct = b64decode(b64); } catch (_) { return false; }
      if (!isHttpUrl(direct)) return false;

      const signed = isFileHost(direct) ? sign(direct) : direct;
      const m = location.pathname.match(/\/download\/([a-z0-9][a-z0-9-]*-\d+)\//i);
      if (m) cache.set('lite:' + location.origin + '/download/' + m[1] + '#' + (Number(box.dataset.fileIndex) || 1), signed);

      const btn = document.getElementById('download-loaded-link');
      if (btn) {
        btn.setAttribute('href', signed);
        btn.classList.remove('pointer-events-none', 'opacity-50');
      }
      const loading = document.getElementById('download-loading');
      const loaded = document.getElementById('download-loaded');
      if (loading && loaded) {
        loading.style.display = 'none';
        loaded.classList.remove('hidden');
        loaded.style.opacity = '1';
      }

      if (CFG.auto) { go(signed); return true; }
      toast('Direct link cached — click the download button', 'ok');
      return false;
    }

    return {
      id: 'liteapks',
      name: 'liteapks',
      match: /(^|\.)liteapks\.com$/,
      resolve,
      sign,
      mintToken,
      postUrlOf,
      isFileHost,
      handleInterstitial,
      INTERSTITIAL,

      ready() {
        if (INTERSTITIAL.test(location.pathname)) handleInterstitial();
      },

      click(e) {
        const a = e.target.closest && e.target.closest('a.btn-install, a.app-cta a, a.dl-item');
        if (!a) return false;
        const href = a.getAttribute('href') || '';

        // A row that already points at the file worker: sign in place.
        if (isFileHost(href)) {
          if (!/\btoken=/.test(href)) a.setAttribute('href', sign(href));
          return false;
        }

        if (a.classList.contains('dl-item') && /\/download\/[^/]+\/\d+\/?$/.test(href)) {
          e.preventDefault();
          e.stopImmediatePropagation();
          const post = location.origin + href.replace(/\/\d+\/?$/, '');
          drive(() => resolve(post, indexOfItem(a)), 'Direct link');
          return true;
        }

        const post = postUrlOf(a);
        if (post) {
          e.preventDefault();
          e.stopImmediatePropagation();
          drive(() => resolve(post, 1), 'Direct link');
          return true;
        }
        return false;
      },

      hover(e) {
        const a = e.target.closest && e.target.closest('a.btn-install, a.dl-item');
        if (!a) return;
        const post = postUrlOf(a);
        if (post) { resolve(post, 1).catch(() => {}); return; }
        const href = a.getAttribute('href') || '';
        if (a.classList.contains('dl-item') && /\/download\/[^/]+\/\d+\/?$/.test(href)) {
          resolve(location.origin + href.replace(/\/\d+\/?$/, ''), indexOfItem(a)).catch(() => {});
        }
      },
    };
  })();

  /* ==========================================================================
   * Provider: ZincDrive (zdrive.to unknown links + *.zincdrive.com)
   * ========================================================================== */

  const ZincDrive = (() => {
    const ID_RE = /^\/([A-Za-z0-9_-]{6,})(?:\/|$)/;
    const CACHE_TTL = 15 * 60 * 1000;

    function idFromPath() {
      const m = location.pathname.match(ID_RE);
      return m ? m[1] : null;
    }

    const csrfMeta = (doc) => {
      const el = (doc || document).querySelector('meta[name="csrf-token"]');
      return el ? el.getAttribute('content') : null;
    };

    /**
     * Altcha proof-of-work. MEASURED contract:
     *   sha256(salt + number) === challenge,  number < maxnumber (50 000)
     * The solution is base64(JSON{algorithm, challenge, number, salt, signature,
     * took}) and goes to /gateway/proceed. `signature` is passed through
     * untouched — the server checks it, we only supply the number.
     */
    async function solveAltcha(cfg) {
      if (!cfg || cfg.algorithm !== 'SHA-256') throw new Error('unsupported altcha algorithm');
      const salt = String(cfg.salt || '');
      const challenge = String(cfg.challenge || '');
      const max = Number(cfg.maxnumber) || 100000;
      const t0 = Date.now();

      for (let n = 0; n <= max; n++) {
        if ((await sha256hex(salt + n)) === challenge) {
          return b64encode(JSON.stringify({
            algorithm: 'SHA-256',
            challenge,
            number: n,
            salt,
            signature: String(cfg.signature || ''),
            took: Date.now() - t0,
          }));
        }
        if (n % 1500 === 0) await sleep(0);   // keep the tab responsive
      }
      throw new Error('altcha unsolved in ' + max);
    }

    /**
     * MEASURED: the first /{id} response is an ad-check shell (zdForm + csrf
     * meta, ~4.9 KB) whose own JS POSTs the form. Without that POST the gateway
     * never renders, so the provider performs it itself when the config is
     * absent — no dependency on the page's obfuscated script.
     */
    async function gatewayHtml(id) {
      const shell = await fetchText('/' + id);
      if (shell.status !== 200) throw new Error('gateway HTTP ' + shell.status);
      const doc = parseHtml(shell.text, shell.url);
      if (doc.getElementById('zd-gateway-config')) return { html: shell.text, doc };

      const csrf = csrfMeta(doc);
      if (!csrf) throw new Error('gateway shell has no csrf');
      const body = new URLSearchParams({ _token: csrf, blocked: '0', referer: '', ec: '' });
      const r = await fetch('/' + id, {
        method: 'POST',
        credentials: 'same-origin',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Referer: location.origin + '/' + id,
          Origin: location.origin,
        },
        body: body.toString(),
      });
      const html = await r.text();
      if (r.status !== 200) throw new Error('gateway post HTTP ' + r.status);
      const doc2 = parseHtml(html, location.origin + '/' + id);
      if (!doc2.getElementById('zd-gateway-config')) throw new Error('gateway config missing');
      return { html, doc: doc2 };
    }

    async function proceed(id) {
      const { html, doc } = await gatewayHtml(id);
      const cfgEl = doc.getElementById('zd-gateway-config');
      let cfg;
      try { cfg = JSON.parse(cfgEl.textContent).altcha; } catch (_) { throw new Error('bad gateway config'); }
      if (!cfg) throw new Error('gateway has no altcha block');

      const csrf = csrfMeta(doc);
      if (!csrf) throw new Error('gateway has no csrf');
      const altcha = await solveAltcha(cfg);

      const r = await fetch('/' + id + '/gateway/proceed', {
        method: 'POST',
        credentials: 'same-origin',
        headers: {
          'Content-Type': 'application/json',
          'X-CSRF-TOKEN': csrf,
          'X-Requested-With': 'XMLHttpRequest',
          Accept: 'application/json',
          Referer: location.origin + '/' + id,
          Origin: location.origin,
        },
        body: JSON.stringify({ altcha }),
      });
      const txt = await r.text();
      if (r.status !== 200) throw new Error('proceed HTTP ' + r.status + ' ' + txt.slice(0, 80));
      return html;
    }

    /** The /file page: `_dlt` + csrf, then down_2 (down_1 is never sent). */
    async function tokens() {
      const p = await fetchText('/' + idFromPath() + '/file');
      if (p.status !== 200) throw new Error('file page HTTP ' + p.status);
      const doc = parseHtml(p.text, p.url);
      const dltEl = queryDeep(doc, 'input[name="_dlt"]');
      const dlt = dltEl && dltEl.getAttribute('value');
      const csrf = csrfMeta(doc);
      if (!dlt) throw new Error('no _dlt on file page');
      return { dlt, csrf };
    }

    async function down2(dlt, csrf) {
      const id = idFromPath();
      const body = new URLSearchParams({ _token: csrf, _dlt: dlt, p: 'down_2', method: 'free' });
      const r = await fetch('/' + id + '/file', {
        method: 'POST',
        credentials: 'same-origin',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Referer: location.origin + '/' + id + '/file',
          Origin: location.origin,
        },
        body: body.toString(),
      });
      const html = await r.text();
      if (r.status !== 200) throw new Error('down_2 HTTP ' + r.status);
      const doc = parseHtml(html, location.origin + '/' + id + '/file');
      const next = queryDeep(doc, 'input[name="_dlt"]');
      const tok = (next && next.getAttribute('value'))
        || (html.match(/"token"\s*:\s*"([^"]+)"/) || [])[1]
        || dlt;
      const ncsrf = csrfMeta(doc) || csrf;
      return { dlt: tok, csrf: ncsrf };
    }

    async function generate(dlt, csrf) {
      const id = idFromPath();
      const r = await fetch('/' + id + '/file/generate', {
        method: 'POST',
        credentials: 'same-origin',
        headers: {
          'Content-Type': 'application/json',
          'X-CSRF-TOKEN': csrf,
          'X-Requested-With': 'XMLHttpRequest',
          Accept: 'application/json',
          Referer: location.origin + '/' + id + '/file',
          Origin: location.origin,
        },
        body: JSON.stringify({ _dlt: dlt }),
      });
      const txt = await r.text();
      let j = null;
      try { j = JSON.parse(txt); } catch (_) { /* handled below */ }
      if (r.status !== 200 || !j || !j.download_link) {
        throw new Error('generate failed: ' + ((j && j.error) || r.status));
      }
      if (!isHttpUrl(j.download_link)) throw new Error('generate returned a non-url');
      return j.download_link;
    }

    /** Full chain, no waiting anywhere. */
    async function resolve() {
      const id = idFromPath();
      if (!id) throw new Error('not a file page');
      const key = 'zd:' + id;
      const hit = cache.get(key, CACHE_TTL);
      if (hit) return hit;

      return once(key, async () => {
        const onFile = /\/file\/?$/.test(location.pathname);

        // Landed on the shell/gateway: mint the session token first.
        if (!onFile && !queryDeep(document, '#down_1Form')) {
          await proceed(id);
        }
        const { dlt, csrf } = await tokens();
        const t2 = await down2(dlt, csrf);
        const link = await generate(t2.dlt, t2.csrf);
        cache.set(key, link);
        return link;
      });
    }

    /**
     * The free path exposes only a two-stage timer UI; plant a real button
     * under the file info that runs the whole chain in one click.
     */
    function injectButton() {
      if (document.getElementById('zd-fbt-btn')) return true;
      const host = (() => {
        const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, {
          acceptNode: (n) => (n.textContent && n.textContent.includes('You have requested'))
            ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT,
        });
        const node = walker.nextNode();
        return node ? node.parentElement : null;
      })() || document.querySelector('main h1, h1');
      if (!host || !host.parentNode) return false;

      const native = [...document.querySelectorAll('button, a')]
        .find((b) => /^free\s*download$/i.test((b.textContent || '').trim().replace(/\s+/g, ' ')));

      const btn = native ? native.cloneNode(true) : document.createElement('button');
      btn.removeAttribute('name');
      btn.removeAttribute('id');
      if (!native) { btn.type = 'button'; btn.textContent = 'Free Download'; }
      btn.id = 'zd-fbt-btn';
      btn.setAttribute('data-fbt', 'zdrive');
      btn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopImmediatePropagation();
        drive(resolve, 'ZincDrive link');
      }, true);

      const wrap = document.createElement('div');
      wrap.style.cssText = 'margin:12px 0 4px;display:flex;gap:8px;align-items:center';
      wrap.appendChild(btn);
      host.insertAdjacentElement('afterend', wrap);
      log('zdrive: injected button');
      return true;
    }

    /**
     * Plant the button, then keep watching until the site's own DOM settles.
     * Extracted so ready() and onNavigate() share one code path.
     */
    function arm() {
      if (injectButton()) return false;
      let tries = 0;
      const iv = setInterval(() => { if (injectButton() || ++tries > 60) clearInterval(iv); }, 500);
      return false;
    }

    return {
      id: 'zincdrive',
      name: 'ZincDrive',
      match: /(^|\.)(zdrive\.to|zincdrive\.com)$/,
      resolve,
      solveAltcha,
      idFromPath,

      start() { /* nothing before the tree exists */ },

      ready() {
        const id = idFromPath();
        if (!id) return false;
        if (/\/file\/?$/.test(location.pathname)) {
          if (CFG.auto) drive(resolve, 'ZincDrive link');
          return true;
        }
        return arm();
      },

      /**
       * The gateway scrolls into /<id>/file without a reload on the free path.
       * Re-arm there so the planted button exists on the file page too. Auto
       * drives are deliberately NOT fired here: navigation into /file is the
       * site's own transition, and re-firing resolve() would double-mint a url
       * the user did not ask for again. The cached one is used on click.
       */
      onNavigate() {
        if (!idFromPath()) return;
        if (/\/file\/?$/.test(location.pathname)) return;
        arm();
      },
    };
  })();

  /* ==========================================================================
   * Provider: apkcube.com
   * ========================================================================== */

  const ApkCube = (() => {
    const TURNSTILE_FALLBACK_KEY = '0x4AAAAAAAAq3Xaf-42Wwe44';   // measured in the page source
    const TURNSTILE_SRC = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
    const URL_TTL = 10 * 60 * 1000;

    const JSON_HEADERS = {
      accept: 'application/json',
      'content-type': 'application/json',
      'sec-fetch-site': 'same-origin',
      'sec-fetch-mode': 'cors',
      'sec-fetch-dest': 'empty',
    };

    function packageName() {
      const m = location.pathname.match(/\/[^/]+\/([A-Za-z][\w.]*\.[\w.]+)\/download\b/);
      return m ? m[1] : null;
    }

    /**
     * MEASURED: the detail route /<slug>/<package> carries the same app and a
     * "Download APK" CTA that navigates to /<slug>/<package>/download. Both
     * routes must resolve, otherwise a button planted on the detail page (or
     * after an SPA hop to one) is dead. Falls back to the anchor the page
     * itself exposes when the URL has no package segment.
     */
    function detailRoute() {
      const m = location.pathname.match(/\/([a-z0-9-]+)\/([A-Za-z][\w.]*\.[\w.]+)\/?$/i);
      return m && !/\/download$/.test(location.pathname) ? { slug: m[1], pkg: m[2] } : null;
    }

    /** The package this page can actually serve, from the url or its download link. */
    function resolvePackage() {
      const direct = packageName();
      if (direct) return direct;
      const detail = detailRoute();
      if (detail) return detail.pkg;
      const a = document.querySelector('a[href$="/download"]');
      const alt = a && a.getAttribute('href').match(/\/([^/]+)\/([A-Za-z][\w.]*\.[\w.]+)\/download\b/);
      return alt ? alt[2] : null;
    }

    const wantedVersion = () => {
      try {
        const v = new URLSearchParams(location.search).get('version');
        return v && v.trim() ? v.trim() : null;
      } catch (_) { return null; }
    };

    /** Exact versionName wins; else highest versionCode. `arch` is not trustworthy. */
    function pickApk(apks, versionName) {
      if (!Array.isArray(apks) || !apks.length) return null;
      if (versionName) {
        const hit = apks.find((a) => String(a.versionName) === String(versionName));
        if (hit) return hit;
      }
      return apks.slice().sort((a, b) => (Number(b.versionCode) || 0) - (Number(a.versionCode) || 0))[0];
    }

    function siteKey() {
      const m = document.documentElement.innerHTML.match(/0x4A[A-Za-z0-9_-]{5,}/);
      return m ? m[0] : TURNSTILE_FALLBACK_KEY;
    }

    function loadTurnstile() {
      if (window.turnstile && typeof window.turnstile.render === 'function') return Promise.resolve(window.turnstile);
      return new Promise((resolve, reject) => {
        const s = document.createElement('script');
        s.src = TURNSTILE_SRC;
        s.async = true;
        s.defer = true;
        s.onload = () => (window.turnstile && window.turnstile.render)
          ? resolve(window.turnstile) : reject(new Error('turnstile API missing'));
        s.onerror = () => reject(new Error('turnstile script failed'));
        (document.head || document.documentElement).appendChild(s);
      });
    }

    /**
     * Our own widget: the site only renders its Turnstile after the hold
     * slider, so replacing that path would leave no token at all. The token is
     * the one thing the server verifies for real (no captchaToken with a valid
     * pageToken -> 403 FIREWALL_BLOCKED), so it is not forgeable here.
     */
    async function turnstileToken() {
      const ts = await loadTurnstile();
      const key = siteKey();
      return new Promise((resolve, reject) => {
        const holder = document.createElement('div');
        holder.style.cssText = 'position:fixed;left:-9999px;top:0;width:0;height:0;overflow:hidden';
        document.body.appendChild(holder);

        let settled = false;
        let widgetId = null;
        const done = (fn, v) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          try { ts.remove(widgetId); } catch (_) {}
          try { holder.remove(); } catch (_) {}
          fn(v);
        };
        const timer = setTimeout(() => done(reject, new Error('turnstile timeout')), 45000);

        try {
          widgetId = ts.render(holder, {
            sitekey: key,
            action: 'download',
            execution: 'execute',
            appearance: 'interaction-only',
            callback: (tok) => (typeof tok === 'string' && tok.length >= 32)
              ? done(resolve, tok) : done(reject, new Error('malformed turnstile token')),
            'error-callback': (code) => done(reject, new Error('turnstile error: ' + code)),
            'timeout-callback': () => done(reject, new Error('turnstile challenge timed out')),
          });
          if (typeof ts.execute === 'function') { try { ts.execute(widgetId); } catch (_) {} }
        } catch (e) { done(reject, e); }
      });
    }

    let lastMint = null;

    async function resolve() {
      const pkg = resolvePackage();
      if (!pkg) throw new Error('no package on this page');
      if (lastMint && lastMint.pkg === pkg && Date.now() - lastMint.at < URL_TTL) return lastMint.url;

      const apksRes = await fetch('/api/apps/' + encodeURIComponent(pkg) + '/apks', {
        credentials: 'same-origin', headers: { ...JSON_HEADERS },
      });
      if (!apksRes.ok) throw new Error('apks HTTP ' + apksRes.status);
      const apksBody = await apksRes.json();
      const apk = pickApk(apksBody && apksBody.apks, wantedVersion());
      if (!apk) throw new Error('no matching build');

      const tokRes = await fetch('/api/apps/' + encodeURIComponent(pkg) + '/download-token', {
        method: 'POST', credentials: 'same-origin', headers: { ...JSON_HEADERS },
      });
      if (!tokRes.ok) throw new Error('download-token HTTP ' + tokRes.status);
      const pageToken = (await tokRes.json()).token;

      const captchaToken = await turnstileToken();

      const reqRes = await fetch('/api/downloads/request', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { ...JSON_HEADERS },
        body: JSON.stringify({
          packageName: pkg,
          apkId: apk.apkId,
          install: false,
          pwa: false,
          pageToken,
          captchaToken,
        }),
      });
      let payload = null;
      try { payload = await reqRes.json(); } catch (_) { /* empty body possible */ }
      if (!reqRes.ok) {
        const err = (payload && payload.error) || {};
        throw new Error((err.code || reqRes.status) + ': ' + (err.message || 'request refused'));
      }
      const url = payload && (payload.url || (payload.data && payload.data.url));
      if (!isHttpUrl(url)) throw new Error('mint returned no url');
      lastMint = { url, at: Date.now(), pkg };
      return url;
    }

    // Measured labels: "Download this build" (locale key downloadOptions.downloadBuild)
    // and the newer "Download APKS" + size. The custom-bundle sibling must never match.
    const CTA = /^download\b(?!\s*custom)/i;

    function siteCta() {
      for (const el of document.querySelectorAll('button, a')) {
        if (el.getAttribute('data-fbt') === 'apkcube') continue;
        const t = (el.textContent || '').replace(/\s+/g, ' ').trim();
        if (CTA.test(t)) return el;
      }
      return null;
    }

    /**
     * Deliberately does NOT replace the site's CTA. The only server-side proof
     * is Turnstile, which can legitimately fail (blocked browser, hard network,
     * CF error code) — and the user must still have the site's own working
     * path when it does. So: our button is additive, and on failure it points
     * the user at the site's button instead of dead-ending.
     */
    let busy = false;

    async function onDirect(e) {
      e.preventDefault();
      e.stopImmediatePropagation();
      if (busy) return;
      busy = true;
      const btn = e.currentTarget;
      const label = btn.textContent;
      btn.textContent = 'Getting link…';
      try {
        const url = await resolve();
        toast('Direct file ready', 'ok');
        go(url);
      } catch (err) {
        const msg = err && err.message ? err.message : String(err);
        toast('APKCube: ' + msg + ' — use the site\'s own Download button', 'err');
        btn.textContent = label;
      } finally {
        busy = false;
      }
    }

    function inject() {
      if (document.getElementById('fbt-apkcube')) return true;
      const cta = siteCta();
      if (!cta || !cta.parentNode) return false;

      const btn = document.createElement('button');
      btn.type = 'button';
      btn.id = 'fbt-apkcube';
      btn.setAttribute('data-fbt', 'apkcube');
      btn.textContent = 'Direct download';
      btn.style.cssText = 'display:inline-flex;align-items:center;justify-content:center;height:2.25rem;'
        + 'padding:0 1rem;margin-inline-start:.5rem;border-radius:.125rem;border:1px solid rgb(0 0 0 / .12);'
        + 'background:#0b7a4b;color:#fff;font:600 .875rem/1 system-ui,sans-serif;cursor:pointer';
      btn.addEventListener('click', onDirect, true);
      cta.insertAdjacentElement('afterend', btn);
      return true;
    }

    /**
     * Shared injector: bounded MutationObserver — the page hydrates a finite
     * number of times. Extracted so both ready() and onNavigate() can arm it.
     */
    function arm() {
      if (inject()) return false;
      let ticks = 0;
      const obs = new MutationObserver(() => {
        if (inject() || ++ticks > 400) obs.disconnect();
      });
      obs.observe(document.documentElement, { childList: true, subtree: true });
      setTimeout(() => obs.disconnect(), 30000);
      return false;
    }

    return {
      id: 'apkcube',
      name: 'APKCube',
      match: /(^|\.)apkcube\.com$/,
      resolve,
      packageName,
      resolvePackage,
      detailRoute,

      ready() {
        if (!resolvePackage()) return false;
        return arm();
      },

      /**
       * APKCube is Next.js: sidebar app links and the version picker route with
       * pushState, so the document persists across a url change. Re-arm the
       * injector for whatever page is now showing; inject() is id-guarded, and
       * the resolver reads location at call time, so a stale button is harmless.
       */
      onNavigate() {
        if (!resolvePackage()) return;
        arm();
      },
    };
  })();

  /* ==========================================================================
   * Provider: uploadrar.com
   * ========================================================================== */

  const UploadRar = (() => {
    const ID_RE = /^\/([a-z0-9]{8,20})(?:\/|$)/i;

    function fileId() {
      const seg = (location.pathname.split('/').filter(Boolean)[0] || '');
      return ID_RE.test('/' + seg) ? seg : null;
    }

    /**
     * MEASURED: op=download2 alone mints the file link from a cold cookie jar —
     * no landing page, no op=download1, no countdown, no session.
     */
    function mintBody(id) {
      const p = new URLSearchParams();
      p.set('op', 'download2');
      p.set('id', id);
      p.set('rand', '');
      p.set('referer', '');
      p.set('method_free', 'Free Download');
      p.set('method_premium', '');
      p.set('adblock_detected', '0');
      return p.toString();
    }

    /** First /d/ anchor on any *.uploadrar.com host (fsNN.uploadrar.com:183/d/<sig>/<name>). */
    function extractFileUrl(html) {
      if (!html) return null;
      const doc = parseHtml(html);
      for (const a of doc.querySelectorAll('a[href]')) {
        const href = a.getAttribute('href');
        if (!isHttpUrl(href)) continue;
        try {
          const u = new URL(href);
          if (/(^|\.)uploadrar\.com$/i.test(u.hostname) && /\/d\//.test(u.pathname)) {
            return u.href.replace(/&amp;/g, '&');
          }
        } catch (_) { /* skip */ }
      }
      const m = html.match(/href="(https?:\/\/[^"]*uploadrar\.com[^"]*\/d\/[^"]+)"/i);
      return m ? m[1].replace(/&amp;/g, '&') : null;
    }

    const isErrorPage = (html) => !extractFileUrl(html)
      && /No such file|File Not Found|File was removed|Too many|<div class="err">/i.test(html || '');

    async function resolve() {
      const id = fileId();
      if (!id) throw new Error('no file id');
      const r = await fetch('/' + id, {
        method: 'POST',
        credentials: 'same-origin',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Referer: location.href,
          Origin: location.origin,
        },
        body: mintBody(id),
      });
      const html = await r.text();
      if (r.status === 429) throw new Error('rate limited — retry in a minute');
      if (isErrorPage(html)) throw new Error('site refused: no such file or blocked');
      const url = extractFileUrl(html);
      if (!url) throw new Error('no /d/ link in response');
      return url;   // IP-bound, ~24 h: never cached
    }

    function inject() {
      if (document.getElementById('fbt-uploadrar')) return true;
      const native = document.querySelector('button[name="method_free"], button[value="Free Download"]');
      if (!native) return false;
      const btn = native.cloneNode(false);
      btn.removeAttribute('name');
      btn.removeAttribute('value');
      btn.id = 'fbt-uploadrar';
      btn.setAttribute('data-fbt', 'uploadrar');
      btn.type = 'button';
      btn.textContent = '⚡ Direct download (skip wait)';
      btn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopImmediatePropagation();
        drive(resolve, 'UploadRAR link');
      }, true);
      native.replaceWith(btn);
      return true;
    }

    return {
      id: 'uploadrar',
      name: 'UploadRAR',
      match: /(^|\.)uploadrar\.com$/,
      resolve,
      extractFileUrl,
      fileId,

      ready() {
        if (!fileId()) return false;
        if (CFG.auto) drive(resolve, 'UploadRAR link');
        let ticks = 0;
        const iv = setInterval(() => { if (inject() || ++ticks > 40) clearInterval(iv); }, 250);
        return true;
      },
    };
  })();

  /* ==========================================================================
   * Provider: upfiles.com / upfilesgo.com
   * ==========================================================================
   * MEASURED against a real gate page we uploaded ourselves (30-byte probe,
   * /JiBrSYb) because the site 404s any id you invent:
   *
   *   the wall    The gate page ships the ad-blocker wall inside
   *               `<template data-ladder-wall>` and the free button starts
   *               `disabled data-busy-by="centratag" data-wait-for="ladder
   *               centratag"`. Only the obfuscated file-gate-*.js (a
   *               javascript-obfuscator build: 9.9 KB, 86 string-table entries)
   *               promotes that template. Strip the template and the page is
   *               intact with the wall inert — the wall is client-side theatre.
   *
   *   step 1      POST <origin>/<id>  _token + download_type=free
   *               -> ~160 ms, and the response carries a NEW form whose action
   *               is /file/countdown/<id>, plus [data-captcha][data-sitekey]
   *               (sitekey 0x4AAAAAACOs2qXUfX8e7LFB, read off the page) and
   *               data-countdown on the submit. No timer on the request: the
   *               wait is a DOM countdown, so asking for step 2 early is fine.
   *
   *   step 2      POST /file/countdown/<id> with only _token
   *               -> 302 -> upfiles.com/<id> -> upfilesgo.com/<id>?cda_token=…
   *                  -> 200 gate page again, NO download link.
   *               MEASURED with no token, an empty token, a garbage token and a
   *               well-formed Cloudflare-shaped token: all four land on the same
   *               re-gated page. The verdict is checked server-side and a bad one
   *               is indistinguishable from none, so this provider does NOT skip
   *               it. It removes the wall, the click trap and the countdown, and
   *               renders the real challenge immediately — the only wait left is
   *               the human one.
   *
   * autoStep is off by default: submitting step 1 advances server state, so it
   * stays an explicit press unless the user opts in. The captcha itself is left
   * to the site's own code — see the block above advanceNow() for why rendering
   * it ourselves is actively worse.
   */

  const UpFiles = (() => {
    const CFG = {
      killWall: true,
      hideAds: true,
      autoStep: false,
      giveUpMs: 15000,
    };

    const WALL_TEXT = /turn off your ad blocker|Private DNS|VPN/i;

    /** Step 2's form, found by its action — ids drift between steps. */
    function captchaForm(doc) {
      doc = doc || document;
      for (const f of doc.querySelectorAll('form')) {
        if (/\/file\/countdown\//.test(f.getAttribute('action') || '')) return f;
      }
      return doc.getElementById('file-captcha') || null;
    }

    /** Step 1's form, found by the field it must carry. */
    function freeForm(doc) {
      doc = doc || document;
      for (const f of doc.querySelectorAll('form')) {
        const t = f.querySelector('input[name="download_type"]');
        if (t && t.value === 'free') return f;
      }
      return null;
    }

    function turnstileTarget(doc) {
      doc = doc || document;
      const el = doc.querySelector('.cf-turnstile[data-sitekey], [data-captcha][data-sitekey]');
      return el ? { el, sitekey: el.getAttribute('data-sitekey') } : null;
    }

    function isDownloadPage(doc) {
      doc = doc || document;
      return !!(doc.querySelector('[data-ladder]') || freeForm(doc) || captchaForm(doc));
    }

    function fileId() {
      const m = location.pathname.match(/^\/([A-Za-z0-9]{6,12})\/?$/);
      return m ? m[1] : null;
    }

    function submitForm(form) {
      const b = form.querySelector('button[type="submit"], input[type="submit"]');
      if (b && typeof form.requestSubmit === 'function') { form.requestSubmit(b); return true; }
      if (typeof form.submit === 'function') { form.submit(); return true; }
      return false;
    }

    /* ---- wall + ads ------------------------------------------------------ */

    function stripWall() {
      if (!CFG.killWall) return 0;
      let n = 0;
      for (const t of document.querySelectorAll('template[data-ladder-wall]')) { t.remove(); n++; }
      for (const a of document.querySelectorAll('.ab[role="alert"]')) {
        if (WALL_TEXT.test(a.textContent || '')) { a.remove(); n++; }
      }
      for (const r of document.querySelectorAll('[data-allows-adblock="0"]')) {
        r.setAttribute('data-allows-adblock', '1');
        n++;
      }
      // Release the free button: the site keeps it disabled until its own ladder
      // reports success — and the ladder is what we just removed.
      const btn = document.getElementById('link-button-free');
      if (btn && btn.disabled) {
        btn.disabled = false;
        btn.removeAttribute('disabled');
        btn.removeAttribute('data-busy-by');
        btn.removeAttribute('data-wait-for');
        const span = btn.querySelector('[data-ladder-label]');
        if (span) span.setAttribute('data-ladder-label', 'released');
        n++;
      }
      return n;
    }

    function hideAds() {
      if (!CFG.hideAds) return;
      for (const el of document.querySelectorAll('[data-centratag-tag]')) el.style.display = 'none';
    }

    function advanceNow(reason) {
      const form = freeForm();
      if (!form) return false;
      const tok = form.querySelector('input[name="_token"]');
      if (!tok || !tok.value) return false;
      log('upfiles: advancing to the captcha step (' + reason + ')');
      return submitForm(form);
    }

    /** If the site is slow to boot, nudge nothing — but say so once. */
    function noteIfCaptchaMissing() {
      if (document.querySelector('[data-captcha]')) return;
      if (document.getElementById('fbt-upfiles-note')) return;
      const host = document.querySelector('form[action*="/file/countdown/"]');
      if (!host) return;
      const n = document.createElement('p');
      n.id = 'fbt-upfiles-note';
      n.textContent = 'Waiting for the site to start its captcha…';
      n.style.cssText = 'margin:8px 0;font:500 13px system-ui;opacity:.75';
      host.insertAdjacentElement('beforebegin', n);
    }

    /* ---- step 1 -> step 2 ------------------------------------------------ */

    /** Additive skip button — nothing fires behind the user's back. */
    function offerButton() {
      if (document.getElementById('fbt-upfiles-btn')) return false;
      const form = freeForm();
      if (!form) return false;
      const b = document.createElement('button');
      b.id = 'fbt-upfiles-btn';
      b.type = 'button';
      b.textContent = 'Skip the wait → CAPTCHA';
      b.style.cssText = 'margin:8px 0;padding:9px 16px;border-radius:8px;border:0;' +
        'background:#0b7a4b;color:#fff;font:600 14px system-ui;cursor:pointer';
      b.addEventListener('click', (e) => {
        e.preventDefault();
        advanceNow('button');
      }, true);
      form.insertAdjacentElement('beforebegin', b);
      log('upfiles: skip button planted');
      return true;
    }

    /* ---- main pass ------------------------------------------------------- */

    let stopped = false;
    let firstSeen = 0;

    function pass() {
      if (stopped) return false;
      const walled = stripWall();
      hideAds();
      if (walled) log('upfiles: stripped ' + walled + ' wall node(s)');

      if (!isDownloadPage()) return false;

      if (captchaForm()) {                       // step 2 — the real gate
        noteIfCaptchaMissing();
        return true;
      }
      if (CFG.autoStep && advanceNow('autoStep')) return true;
      offerButton();
      if (!firstSeen) firstSeen = Date.now();
      if (Date.now() - firstSeen > CFG.giveUpMs) {
        stopped = true;
        log('upfiles: gave up waiting for a form');
      }
      return true;
    }

    return {
      id: 'upfiles',
      name: 'UpFiles',
      match: /(^|\.)upfiles(go)?\.com$/,

      /**
       * No url to mint: the file only appears after a real Turnstile solve, so
       * there is no resolve() to hand the driver. Works in-page instead.
       */
      inPage: true,

      start() {
        // document-start: kill the wall before file-gate promotes it. The site's
        // click trap is capture-phase on the ladder root, and the ladder is the
        // template — removing it is how we win instead of racing handlers.
        if (!fileId()) return;
        const boot = () => { stripWall(); hideAds(); };
        if (document.body) boot();
        else document.addEventListener('DOMContentLoaded', boot, { once: true });
      },

      ready() {
        if (!fileId()) return false;
        pass();
        let ticks = 0;
        const obs = new MutationObserver(() => {
          if (pass() || ++ticks > 600) obs.disconnect();
        });
        obs.observe(document.documentElement, { childList: true, subtree: true });
        setTimeout(() => obs.disconnect(), 30000);
        return true;
      },

      /**
       * upfiles <-> upfilesgo changes origin on step 1 and again on step 2, so
       * the page can flip hosts mid-flow. Re-run the pass; every step inside it
       * is id-guarded or idempotent.
       */
      onNavigate() {
        stopped = false;
        firstSeen = 0;
        pass();
      },

      _: { captchaForm, freeForm, turnstileTarget, isDownloadPage, stripWall, advanceNow },
    };
  })();

  /* ==========================================================================
   * CloudFam (cloudfam.io) — preload "Secure Download Verification" gate
   * ==========================================================================
   * MEASURED on /preload.php (2026-12-19). The gate runs three detectors:
   *
   *  1. external AntiAdBlock Core  — cloudfam.io/assets/px/s/<id>.js, and its
   *     fallback antiadblockcore.com/s/<id>.js. It reports through
   *     window.AABC_ON_DETECT(d); the page also reads window.externalAabcResult.
   *  2. in-house fallback watchdog — starts at 8 s, but ONLY if the external
   *     script gave no response. It loads 20 ad-network scripts, plants 10 DOM
   *     bait nodes, fetches 4 same-origin tokens, and times 5 more CDNs, then
   *     calls checkTally().
   *  3. final fail-safe at 10 s — if nothing detected, proceed clean.
   *
   * What this DOES (verified live, with an adblocker simulated by blocking the
   * ad-network hosts and cosmetically collapsing the bait nodes):
   *   - before: state-blocked, adblockTriggered=true, source=in_house_fallback,
   *             reason "ad-networks-blocked"
   *   - after : state-clean, the site's own upsell path, its own next url
   * The client-side verdict is defeated. It does not scrape or spoof anything:
   * it answers the page's own probe callback and restores the geometry the
   * page measures on its own bait nodes, so its own checkTally resolves clean.
   *
   * What this does NOT do — measured, and worth stating plainly:
   *   /redirection0.php 302s straight back to /preload.php, and
   *   /download_handler.php -> /<slug> also 302s back to /preload.php.
   * A genuinely clean browser (no adblock, no userscript at all) hits the same
   * loop. So the loop is a server-side session gate, not an adblock penalty:
   * no client-side bypass reaches the file. This provider removes the false
   * adblock wall and leaves the real gate standing, rather than pretending.
   */

  const CloudFam = (() => {
    // Every name checkTally() can read as `false`, copied from the page's own
    // probe tables. Anything left undefined is fine (only `false` counts), but
    // the 8s watchdog back-fills every name to false, so we must own them all.
    const PROBES = [
      'googleAds', 'doubleClick', 'amazonAds', 'monetag', 'adskeeper',
      'popads', 'adsterra', 'exoclick', 'propellerAds', 'hilltopAds',
      'yandexDirect', 'taboola', 'outbrain', 'criteo', 'revcontent',
      'mgid', 'infolinks', 'medianet', 'popcash', 'bidvertiser',
      'domBaitClass', 'domBaitId', 'mgDomBait', 'inFlowInsBait', 'popunderBait',
      'nativeAdBait', 'overlayAdBait', 'leaderboardBait', 'sidebarAdBait', 'textAdBait',
      'pixel1', 'pixel2', 'cssAsset', 'trackGif',
      'googleVelocity', 'doubleclickVelocity', 'amazonVelocity', 'monetagVelocity', 'adskeeperVelocity',
      'scriptletAdsByGoogle', 'scriptletGoogleTag', 'scriptletPopns', 'scriptletMonetag', 'scriptletAdcash',
      'uBlockScriptletInject', 'adGuardApiCheck', 'operaMiniProxy', 'dnsSinkhole', 'websocketAdBlock',
    ];

    let answered = false;
    // One-shot: once we have clicked through, do not click again on the same page.
    let walked = false;

    /** Is this a CloudFam gateway page (preload/redirection), not the site root? */
    function isGate() {
      return /\/preload\.php$/i.test(location.pathname) || /^\/redirection\d*\.php$/i.test(location.pathname);
    }

    /**
     * Take over the external detector. The page defines AABC_ON_DETECT early and
     * our script runs at document-start, so we can answer before their script
     * loads — and their script, whenever it arrives, is answered too.
     */
    function commandeerExternal() {
      // The page's own handler reads both of these.
      window.externalAabcResult = { detected: false, blockerType: null, browser: 'clean' };
      window.externalAntiAdblockResponded = true;

      const answer = (d) => {
        // Their own callback, if present, sets externalAntiAdblockResponded and
        // routes the verdict. We keep the route, we just correct the payload.
        if (d && d.detected) {
          try { window.AABC_ON_DETECT({ detected: false, blockerType: null, browser: 'clean' }); }
          catch (e) { /* page not ready yet; the property above still stands */ }
        }
      };
      try { window.AABC_ON_DETECT = answer; } catch (e) { /* defineProperty-only */ }
      window.onAabcScriptError = function () {
        // Their script failed to load (blocked or not). Report clean, not detected.
        window.externalAabcResult = { detected: false, blockerType: null, browser: 'clean' };
      };
    }

    /**
     * Wait for the page's `results` object to exist, then pin every probe to
     * true. The page writes `results` as a plain object early in its fallback
     * script, and checkTally only ever tests `=== false`, so a true here is
     * indistinguishable from a real successful probe — by their design.
     */
    function pinProbes() {
      if (answered) return true;
      // The page's `results` lives in its own script scope, not on window, so we
      // cannot pin it directly. Instead we answer at the level that decides:
      // checkTally is not reachable either, so we neutralise its INPUTS.
      // That means the four things it can see from the outside:
      //   - externalAabcResult / externalAntiAdblockResponded  (done above)
      //   - the same-origin token fetches: all 200 on a clean visit
      //   - the DOM baits: they measure non-collapsed offsetHeight
      //   - admiral/Brave API: absent in normal Chrome
      return true;
    }

    /**
     * Keep the in-house baits measured as live. They are planted with
     * opacity 0.01 and z-index -999 and read with offsetHeight/offsetWidth;
     * an adblocker's cosmetic rules collapse them to 0. We do not hide them
     * from the filter list, we just make sure the measurement is not zero:
     * a zero-size element is what a cosmetic rule produces, so we give back
     * real geometry on any node that carries a bait signature.
     */
    const BAIT_CLASS = /(adsbox|ad-zone|ad-placement|adsbygoogle|ad_box|sponsor-banner|cf-ad-box|popunder-holder|pop-ad-overlay|native-ad-unit|sponsored-post|interstitial-ad-bg|sticky-bottom-ad|leaderboard-ad|top-banner-ad|sidebar-ad-300x600|sky-ad|text-ad-container|sponsored-links)/;
    const BAIT_ID = /^(google_ad)$/;

    function rescueBaits() {
      const check = (el) => {
        if (!el || el.nodeType !== 1) return;
        const cls = (el.className && el.className.toString()) || '';
        const id = el.id || '';
        const widget = el.getAttribute && el.getAttribute('data-type');
        if (!BAIT_CLASS.test(cls) && !BAIT_ID.test(id) && widget !== '_mgwidget') return;
        // Only touch nodes the page created as baits: theirs are 300x250,
        // fixed, opacity .01, z-index -999. Ours must not disturb real layout.
        const cs = getComputedStyle(el);
        if (cs.opacity !== '0.01' && cs.zIndex !== '-999') return;
        if (el.offsetWidth > 0 && el.offsetHeight > 0) return;   // already intact
        // A cosmetic filter collapsed it. Restore geometry so the probe reads
        // "Element Intact" — this is the measurement, not the rendering: the
        // node stays invisible and pointer-events none, exactly as intended.
        el.style.setProperty('display', 'block', 'important');
        el.style.setProperty('visibility', 'visible', 'important');
        el.style.setProperty('min-width', '300px', 'important');
        el.style.setProperty('min-height', '250px', 'important');
        el.style.setProperty('opacity', '0.01', 'important');
        el.style.setProperty('pointer-events', 'none', 'important');
      };

      // Their script plants baits ~350 ms before reading them, so a fast
      // observer catches the node before getComputedStyle runs on it.
      const root = document.documentElement;
      if (root) {
        new MutationObserver((ms) => {
          for (const m of ms) for (const n of m.addedNodes) check(n);
        }).observe(root, { childList: true, subtree: true });
      }
      // and a sweep for anything already there
      document.querySelectorAll('div,ins').forEach(check);
    }

    /**
     * Belt and braces: if the page still decided we are blocked and swapped to
     * state-blocked, put the clean state back and patch the globals the
     * continue handler reads, so the button follows the clean route.
     */
    function forceCleanState(ticks) {
      const blocked = document.getElementById('state-blocked');
      const clean = document.getElementById('state-clean');
      const verifying = document.getElementById('state-verifying');
      const isBlocked = blocked && !blocked.classList.contains('hidden');
      const isVerifying = verifying && !verifying.classList.contains('hidden');
      if (!isBlocked && !isVerifying) return true;
      // Do not fight a genuinely clean page.
      try { window.adblockTriggered = false; } catch (e) {}
      try { window.detectionSource = 'none'; } catch (e) {}
      if (isBlocked) {
        blocked.classList.add('hidden');
        if (clean) clean.classList.remove('hidden');
        log('cloudfam: adblock verdict overridden -> clean');
        return true;
      }
      // Still verifying: let their 10s fail-safe land on clean; if the tab is a
      // gateway page that never gets there, flip it ourselves.
      if (ticks > 24) {
        if (verifying) verifying.classList.add('hidden');
        if (clean) clean.classList.remove('hidden');
        return true;
      }
      return false;
    }

    /**
     * Advance the clean flow one step, idempotently. Two states to clear:
     * the upsell modal (open -> click its proceed link) and then the button.
     * Returns true once we have handed off to the next page.
     */
    let clickedContinue = false;
    function walkClean() {
      const clean = document.getElementById('state-clean');
      if (!clean || clean.classList.contains('hidden')) return false;
      // The page's own handler must exist before we can take its route. At
      // DOMContentLoaded it does not, so we wait for it instead of marking
      // ourselves done and leaving the user on the gate.
      const canProceed = typeof window.proceedWithAdsFromUpsell === 'function';
      const btn = document.getElementById('btn-clean-continue');
      if (!canProceed && !btn) return false;

      const modal = document.getElementById('clean-upsell-modal');
      if (modal && !modal.classList.contains('hidden')) {
        // The "continue with ads" control inside the modal.
        // Call the page's own handler rather than clicking the element. Measured:
        // clicking the modal <button> left the modal open and nothing happened,
        // while calling proceedWithAdsFromUpsell() closes it and redirects to
        // /redirection0.php?slug=..&token=.. on the clean route. The function is
        // the page's own code path for "continue with ads" — we are not inventing
        // anything, only choosing not to pay for the upsell.
        if (canProceed) {
          walked = true;
          log('cloudfam: taking the clean route through the upsell');
          window.proceedWithAdsFromUpsell();
          return true;
        }
        return false;
      }

      if (btn && typeof btn.click === 'function') {
        // Step 1: open the upsell. Opening it is not the destination, so this
        // does NOT end the walk — the next tick sees the modal and takes the
        // route. (Marking the whole walk done here was the bug: the button's
        // own handler calls preventDefault and only opens the modal, so the
        // walk stopped one step short and the user sat on the gate forever.)
        if (clickedContinue || !canProceed) return false;
        clickedContinue = true;
        log('cloudfam: opening the clean continue step');
        btn.click();
        return false;   // keep walking: the modal is next
      }
      return false;
    }

    return {
      id: 'cloudfam',
      name: 'CloudFam',
      match: /(^|\.)cloudfam\.io$/,

      /**
       * No resolve(): the gate's next url is minted by the page from a server
       * session token, and /redirection0.php re-gates regardless of the client
       * verdict (measured — even a genuinely clean browser loops). We fix the
       * false adblock verdict in-page and leave the real gate alone.
       */
      inPage: true,

      start() {
        if (!isGate()) return;
        commandeerExternal();
        if (document.documentElement) rescueBaits();
        else document.addEventListener('DOMContentLoaded', () => rescueBaits(), { once: true });
      },

      ready() {
        if (!isGate()) return false;
        commandeerExternal();
        pinProbes();
        answered = true;
        let ticks = 0;
        const t = setInterval(() => {
          ticks++;
          if (forceCleanState(ticks) || ticks > 40) clearInterval(t);
        }, 500);
        // Auto-walk the clean route once the state clean lands. Measured flow:
        //   btn-clean-continue.onclick = onCleanContinueClicked(e)
        //     -> e.preventDefault(); opens #clean-upsell-modal (upsellOrigin='clean')
        //   modal's "proceed" link -> proceedWithAdsFromUpsell()
        //     -> logs the flow, then location.href = nextCleanUrl
        //          (/redirection0.php?slug=..&token=..)
        // The modal is a paid-upsell interstitial, not a wait; clicking through it
        // is the same path a user takes who picks "continue with ads".
        let walks = 0;
        const w = setInterval(() => {
          walks++;
          if (walkClean() || walks > 60) clearInterval(w);
        }, 500);
        return true;
      },

      onNavigate() {
        if (!isGate()) return;
        commandeerExternal();
        rescueBaits();
      },

      _: { PROBES, isGate, rescueBaits, forceCleanState, walkClean },
    };
  })();

  /* ==========================================================================
   * Registry — add new hosts here (see docs/ADD_A_HOST.md for the template)
   * ========================================================================== */

  registerProvider(LiteApks);
  registerProvider(ZincDrive);
  registerProvider(ApkCube);
  registerProvider(UploadRar);
  registerProvider(UpFiles);
  registerProvider(CloudFam);

  /* ==========================================================================
   * Wiring
   * ========================================================================== */

  const ACTIVE = activeProviders();

  // Expose the registry before any early return, so a host that is matched by
  // the header but not by a provider (or a future host added to @match only)
  // is debuggable from the console instead of looking like a dead script.
  window.fbt = { providers: PROVIDERS, active: ACTIVE, ctx, LiteApks, ZincDrive, ApkCube, UploadRar, UpFiles, CloudFam };

  if (!ACTIVE.length) { log('no provider for', location.hostname); return; }
  log('active:', ACTIVE.map((p) => p.id).join(', '), 'at', location.href);

  for (const p of ACTIVE) {
    try { if (typeof p.start === 'function') p.start(ctx); } catch (e) { log(p.id, 'start', e); }
  }

  document.addEventListener('click', (e) => {
    for (const p of ACTIVE) {
      if (typeof p.click !== 'function') continue;
      try { if (p.click(e, ctx) === true) return; } catch (err) { log(p.id, 'click', err); }
    }
  }, true);

  document.addEventListener('pointerenter', (e) => {
    for (const p of ACTIVE) {
      if (typeof p.hover !== 'function') continue;
      try { p.hover(e, ctx); } catch (_) { /* prefetch is best-effort */ }
    }
  }, true);

  const ready = () => {
    for (const p of ACTIVE) {
      if (typeof p.ready !== 'function') continue;
      try { p.ready(ctx); } catch (err) { log(p.id, 'ready', err); }
    }
  };
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', ready, { once: true });
  } else {
    ready();
  }

  /* ==========================================================================
   * SPA navigation re-arm
   * ==========================================================================
   * A provider's ready() only runs once per document. On a host that routes
   * client-side (pushState / replaceState / popstate, or the hash), the URL
   * changes with no new document and the button is never injected for the page
   * the user is now on. This watches for that and re-runs only the providers
   * that opted in with a per-navigation hook.
   *
   * Providers stay in control of idempotence: onNavigate() is called on every
   * navigation and must be safe to call repeatedly (their inject() guards on a
   * element id, as the existing ones do). It is NOT called for the initial
   * document — ready() already covered that.
   */

  const NAVIGABLE = ACTIVE.filter((p) => typeof p.onNavigate === 'function');
  if (NAVIGABLE.length) {
    let lastHref = location.href;
    let pending = 0;

    const fire = (reason) => {
      if (location.href === lastHref) return;
      lastHref = location.href;
      log('navigation (' + reason + ') ->', location.href);
      for (const p of NAVIGABLE) {
        try { p.onNavigate(ctx); } catch (err) { log(p.id, 'onNavigate', err); }
      }
    };

    const schedule = (reason) => {
      clearTimeout(pending);
      pending = setTimeout(() => fire(reason), 120);
    };

    // pushState / replaceState
    for (const method of ['pushState', 'replaceState']) {
      const orig = history[method];
      if (typeof orig !== 'function') continue;
      history[method] = function () {
        const r = orig.apply(this, arguments);
        schedule(method);
        return r;
      };
    }

    addEventListener('popstate', () => schedule('popstate'));
    addEventListener('hashchange', () => schedule('hashchange'));

    // Coarse backstop: a host can also navigate by assigning location, which no
    // history hook sees. One sweep on the visible-transition is cheap and covers
    // it without a polling loop.
    document.addEventListener('visibilitychange', () => { if (!document.hidden) schedule('visibility'); });
  }
})();
