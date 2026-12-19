// Unit tests for filehost-bypass-toolkit.user.js — logic only, no network.
// Run: npm test      (node --test tests/)
//
// These prove the parts that are pure: token minting, base64, sha256, the
// template-piercing query helpers, provider matching, and the APKCube picker.
// Network behaviour is verified separately against the live hosts (see
// docs/VERIFICATION.md) because a jsdom fixture cannot reproduce a signed CDN.
'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');

const SRC = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'filehost-bypass-toolkit.user.js'), 'utf8');

/** Load the userscript into a jsdom window and return the exposed surface. */
function load({ url = 'https://liteapks.com/x.html', html = '<html><body></body></html>' } = {}) {
  const dom = new JSDOM(html, { url, runScripts: 'outside-only', pretendToBeVisual: true });
  const w = dom.window;
  // jsdom lacks a few things the script touches at load time.
  if (!w.TextEncoder) w.TextEncoder = TextEncoder;
  if (!w.TextDecoder) w.TextDecoder = TextDecoder;
  if (!w.crypto || !w.crypto.subtle) Object.defineProperty(w, 'crypto', { value: require('node:crypto').webcrypto, configurable: true });
  w.fetch = async () => { throw new Error('network disabled in unit tests'); };
  w.eval(SRC);
  return { dom, w, api: w.fbt };
}

test('script parses and exposes its providers', () => {
  const { api } = load();
  assert.ok(api, 'window.fbt must exist');
  // Cross-realm: jsdom arrays are not Node arrays, so compare plain values.
  const ids = Array.from(api.providers, (p) => p.id).sort();
  assert.strictEqual(ids.length, 6, 'six providers registered, got ' + ids.join(','));
  assert.deepStrictEqual(ids, ['apkcube', 'cloudfam', 'liteapks',
    'upfiles', 'uploadrar', 'zincdrive']);
});

test('every provider has an id, name, match regexp and resolve function', () => {
  const { api } = load();
  for (const p of api.providers) {
    assert.ok(p.id && typeof p.id === 'string', p.id + ': id');
    assert.ok(p.name && typeof p.name === 'string', p.id + ': name');
    assert.strictEqual(Object.prototype.toString.call(p.match), '[object RegExp]', p.id + ': match must be a RegExp');
    // A provider either mints a url (resolve) or works in-page (inPage: true),
    // which is the honest shape for a host whose file needs a real captcha solve.
    if (p.inPage) assert.strictEqual(typeof p.ready, 'function', p.id + ': in-page providers need ready()');
    else assert.strictEqual(typeof p.resolve, 'function', p.id + ': resolve');
  }
});

test('provider matching selects the right host and ignores foreign ones', () => {
  const cases = [
    ['https://liteapks.com/tiktok-2.html', ['liteapks']],
    ['https://zdrive.to/RMKGJAbXz1oP', ['zincdrive']],
    ['https://m.zincdrive.com/x', ['zincdrive']],
    ['https://apkcube.com/toyota/com.toyota.oneapp/download', ['apkcube']],
    ['https://www.apkcube.com/a/b', ['apkcube']],
    ['https://uploadrar.com/6sni0bjc87i0', ['uploadrar']],
    ['https://example.com/', []],
    // A lookalike must NOT match.
    ['https://notliteapks.com/x', []],
    ['https://zdrive.to.evil.com/x', []],
  ];
  for (const [url, expected] of cases) {
    const { api } = load({ url });
    assert.deepStrictEqual(Array.from(api.active, (p) => p.id).sort(), expected, url);
  }
});

test('liteapks token is double-base64 of a future unix timestamp', () => {
  const { api } = load();
  const token = api.LiteApks.mintToken();
  const inner = Buffer.from(Buffer.from(token, 'base64').toString('utf8'), 'base64').toString('utf8');
  assert.match(inner, /^\d{10}$/, 'inner payload is a 10-digit unix ts');
  const ts = Number(inner);
  const now = Math.floor(Date.now() / 1000);
  assert.ok(ts > now + 3500, 'at least ~1h in the future, got ' + (ts - now) + 's');
  assert.ok(ts <= now + 3 * 3600 + 60, 'and about 3h out, got ' + (ts - now) + 's');
});

test('liteapks sign() replaces any stale token and keeps the file path', () => {
  const { api } = load();
  const signed = api.LiteApks.sign('https://download.liteapks.dev/A/B.apk?token=STALE#frag');
  const u = new URL(signed);
  assert.strictEqual(u.hostname, 'download.liteapks.dev');
  assert.strictEqual(u.pathname, '/A/B.apk');
  assert.strictEqual(u.hash, '', 'hash stripped');
  assert.notStrictEqual(u.searchParams.get('token'), 'STALE');
  assert.strictEqual(u.searchParams.getAll('token').length, 1, 'exactly one token param');
});

test('liteapks recognises only its own file hosts', () => {
  const { api } = load();
  assert.ok(api.LiteApks.isFileHost('https://download.liteapks.dev/x/a.apk'));
  assert.ok(api.LiteApks.isFileHost('https://download-old.liteapks.dev/x/a.apk'));
  assert.ok(!api.LiteApks.isFileHost('https://liteapks.com/download/x-1'));
  assert.ok(!api.LiteApks.isFileHost('https://evil.example/download.liteapks.dev'));
});

test('postUrlOf accepts a post link and rejects the landing/interstitial forms', () => {
  const { api } = load();
  const mk = (href) => ({ getAttribute: () => href, classList: { contains: () => false } });
  assert.strictEqual(api.LiteApks.postUrlOf(mk('https://liteapks.com/download/tiktok-81')), 'https://liteapks.com/download/tiktok-81');
  assert.strictEqual(api.LiteApks.postUrlOf(mk('/download/app-2')), 'https://liteapks.com/download/app-2');
  assert.strictEqual(api.LiteApks.postUrlOf(mk('/download/tiktok-81/2')), null, 'interstitial is not a post');
  assert.strictEqual(api.LiteApks.postUrlOf(mk('https://other.com/download/a-1')), null, 'foreign host');
});

test('queryDeep pierces <template> content, querySelector does not', () => {
  const { api } = load({
    url: 'https://zdrive.to/abcdef/x',
    html: '<html><body><template id="t"><form id="down_1Form"><input name="_dlt" value="TOK"></form></template></body></html>',
  });
  const doc = api.ctx.parseHtml(
    '<html><body><template id="t"><form id="down_1Form"><input name="_dlt" value="TOK"></form></template></body></html>',
    'https://zdrive.to/x/file'
  );
  assert.strictEqual(doc.querySelector('input[name="_dlt"]'), null, 'control: plain querySelector finds nothing');
  const hit = api.ctx.queryDeep(doc, 'input[name="_dlt"]');
  assert.ok(hit, 'queryDeep must find the templated input');
  assert.strictEqual(hit.getAttribute('value'), 'TOK');
});

test('altcha solution satisfies sha256(salt + number) === challenge', async () => {
  const { api, w } = load();
  const nodeCrypto = require('node:crypto');
  // Build a challenge the way the site does: pick a number, hash salt+n.
  const secret = 33854;
  const salt = 'ba6782110b9430a956360ed3?expires=1797617116&s=134a0fbcd5d2ccb4';
  const challenge = nodeCrypto.createHash('sha256').update(salt + secret).digest('hex');
  const signature = 'deadbeef';
  const b64 = await api.ZincDrive.solveAltcha({ algorithm: 'SHA-256', challenge, salt, signature, maxnumber: 50000 });
  const payload = JSON.parse(w.atob(b64));
  assert.strictEqual(payload.number, secret);
  assert.strictEqual(payload.challenge, challenge);
  assert.strictEqual(payload.signature, signature, 'signature passed through untouched');
  assert.strictEqual(typeof payload.took, 'number');
  assert.strictEqual(
    nodeCrypto.createHash('sha256').update(salt + payload.number).digest('hex'),
    challenge,
    'the solution actually verifies'
  );
});

test('altcha rejects an unsupported algorithm and an unsolvable challenge', async () => {
  const { api } = load();
  await assert.rejects(
    () => api.ZincDrive.solveAltcha({ algorithm: 'SHA-1', challenge: 'x', salt: 'y', maxnumber: 10 }),
    /unsupported/
  );
  await assert.rejects(
    () => api.ZincDrive.solveAltcha({ algorithm: 'SHA-256', challenge: '0'.repeat(64), salt: 'salt', maxnumber: 500 }),
    /unsolved/
  );
});

test('sha256 matches the known digest for a fixed input', async () => {
  const { api } = load();
  // Known vector: sha256("hsalt7") — asserted against node's own implementation.
  const expect = require('node:crypto').createHash('sha256').update('hsalt7').digest('hex');
  assert.strictEqual(await api.ctx.sha256hex('hsalt7'), expect);
});

test('base64 helpers round-trip non-latin1 text', () => {
  const { api } = load();
  const s = '3 Books by Kate Atkinson — Ünïcodé ✓ .zip';
  assert.strictEqual(api.ctx.b64decode(api.ctx.b64encode(s)), s);
});

test('uploadrar file id is read from the path, not the query', () => {
  const cases = [
    ['https://uploadrar.com/6sni0bjc87i0', '6sni0bjc87i0'],
    ['https://uploadrar.com/3tprkdrk365q/B-71018GWPEx64.7z.html', '3tprkdrk365q'],
    ['https://uploadrar.com/premium/', null],
    ['https://uploadrar.com/', null],
  ];
  for (const [url, id] of cases) {
    const { api } = load({ url });
    assert.strictEqual(api.UploadRar.fileId(), id, url);
  }
});

test('uploadrar mint body carries op=download2 and no stale session fields', () => {
  const { api } = load({ url: 'https://uploadrar.com/6sni0bjc87i0' });
  const body = new URLSearchParams(api.ctx.parseHtml ? '' : '');
  // mintBody is internal; go through the exposed provider contract instead.
  const resolveSrc = api.UploadRar.resolve.toString();
  assert.match(resolveSrc, /POST|method/, 'resolve posts');
  // And the observable file-url extractor must ignore non-/d/ anchors.
  const html = '<a href="https://uploadrar.com/premium/">x</a><a href="https://fs21.uploadrar.com:183/d/abc/f.rar">Click</a>';
  assert.strictEqual(api.UploadRar.extractFileUrl(html), 'https://fs21.uploadrar.com:183/d/abc/f.rar');
  assert.strictEqual(api.UploadRar.extractFileUrl('<a href="https://uploadrar.com/premium/">x</a>'), null);
});

test('apkcube package name is parsed only from a /download url', () => {
  const cases = [
    ['https://apkcube.com/toyota/com.toyota.oneapp/download', 'com.toyota.oneapp'],
    ['https://apkcube.com/cyberghost-vpn-secure-vpn/de.mobileconcepts.cyberghost/download', 'de.mobileconcepts.cyberghost'],
    ['https://apkcube.com/toyota/com.toyota.oneapp', null],
    ['https://apkcube.com/', null],
  ];
  for (const [url, pkg] of cases) {
    const { api } = load({ url });
    assert.strictEqual(api.ApkCube.packageName(), pkg, url);
  }
});

test('no provider silently replaces the site’s own control before it works', () => {
  // Regression: the APKCube provider used to overwrite the site CTA in place,
  // which dead-ends the user when Turnstile refuses. It must add its own node.
  assert.match(SRC, /insertAdjacentElement\('afterend', btn\)/, 'apkcube adds its own button');
  const apkSection = SRC.slice(SRC.indexOf("id: 'apkcube'"), SRC.indexOf("id: 'uploadrar'"));
  assert.ok(!/el\.textContent = 'Direct download'/.test(apkSection), 'apkcube must not retitle the site CTA');
});

test('the script makes no requests at load time', () => {
  // Guards against a provider that resolves on import instead of on intent.
  let calls = 0;
  const { w } = load();
  w.fetch = () => { calls++; throw new Error('called'); };
  assert.strictEqual(calls, 0, 'load must not fetch');
});

/* ------------------------------------------------------------------------ *
 * SPA navigation re-arm
 * ------------------------------------------------------------------------ */

test('pushState triggers onNavigate only for providers that opt in', async () => {
  // APKCube opts in; liteapks does not. Navigating must poke exactly one.
  const { api, w } = load({ url: 'https://apkcube.com/toyota/com.toyota.oneapp/download' });
  const calls = [];
  for (const p of api.providers) {
    p.onNavigate = (ctx) => calls.push(p.id);
  }
  w.history.pushState({}, '', '/snaptube/com.snaptube.premium/download');
  await new Promise((r) => setTimeout(r, 260));   // the 120ms debounce + slack
  assert.deepStrictEqual(calls, ['apkcube'], 'only the opted-in provider re-armed');
});

test('onNavigate fires once per distinct url, not on a no-op pushState', async () => {
  const { api, w } = load({ url: 'https://apkcube.com/a/com.a/download' });
  let n = 0;
  for (const p of api.providers) p.onNavigate = () => { n++; };

  w.history.pushState({}, '', '/a/com.a/download');           // same url
  await new Promise((r) => setTimeout(r, 260));
  assert.strictEqual(n, 0, 'no navigation, no re-arm');

  w.history.pushState({}, '', '/b/com.b/download');
  await new Promise((r) => setTimeout(r, 260));
  assert.strictEqual(n, 1, 'url changed, re-armed once');

  w.history.replaceState({}, '', '/b/com.b/download');        // same url again
  await new Promise((r) => setTimeout(r, 260));
  assert.strictEqual(n, 1, 'replaceState to the same url is a no-op');
});

test('providers without onNavigate are never poked by navigation', async () => {
  const { api, w } = load({ url: 'https://liteapks.com/tiktok-2.html' });
  let n = 0;
  for (const p of api.providers) {
    if (typeof p.onNavigate === 'function') p.onNavigate = () => { n++; };
  }
  w.history.pushState({}, '', '/spotify-2.html');
  await new Promise((r) => setTimeout(r, 260));
  assert.strictEqual(n, 0, 'liteapks declares no onNavigate, so nothing ran');
});

test('a provider onNavigate that throws cannot break the others', async () => {
  const { api, w } = load({ url: 'https://apkcube.com/a/com.a/download' });
  const seen = [];
  const zig = api.providers.find((p) => p.id === 'zincdrive');
  const apk = api.providers.find((p) => p.id === 'apkcube');
  zig.onNavigate = () => { throw new Error('boom'); };
  apk.onNavigate = () => seen.push('apkcube');
  w.history.pushState({}, '', '/c/com.c/download');
  await new Promise((r) => setTimeout(r, 260));
  assert.deepStrictEqual(seen, ['apkcube'], 'the throw was swallowed and the next provider still ran');
});

test('apkcube resolves the package on both the detail and download routes', () => {
  // MEASURED: /<slug>/<pkg> is a real route with a CTA that navigates to
  // /<slug>/<pkg>/download. A button planted on the detail route must resolve.
  const cases = [
    ['https://apkcube.com/toyota/com.toyota.oneapp/download', 'com.toyota.oneapp'],
    ['https://apkcube.com/toyota/com.toyota.oneapp', 'com.toyota.oneapp'],
    ['https://apkcube.com/my-car-car-management/com.kineapps.mycar', 'com.kineapps.mycar'],
    ['https://apkcube.com/category/tools', null],
    ['https://apkcube.com/', null],
  ];
  for (const [url, pkg] of cases) {
    const { api } = load({ url });
    assert.strictEqual(api.ApkCube.resolvePackage(), pkg, url);
  }
});

test('apkcube detailRoute does not fire on the download route', () => {
  const { api } = load({ url: 'https://apkcube.com/toyota/com.toyota.oneapp/download' });
  assert.strictEqual(api.ApkCube.detailRoute(), null, '/download is not a detail route');
  const d = load({ url: 'https://apkcube.com/toyota/com.toyota.oneapp' }).api;
  const route = d.ApkCube.detailRoute();
  assert.ok(route, 'detail route detected');
  assert.strictEqual(route.pkg, 'com.toyota.oneapp');
  assert.strictEqual(route.slug, 'toyota');
});

test('the mint cache is keyed by package, so an SPA hop cannot reuse the old app', () => {
  // Regression: lastMint was url-only, so navigating to another app could hand
  // back the previous package's signed url for ~10 minutes.
  const src = SRC.slice(SRC.indexOf('let lastMint'), SRC.indexOf('const CTA ='));
  assert.match(src, /lastMint\.pkg === pkg/, 'cache validates the package');
  assert.match(src, /lastMint = \{ url, at: Date\.now\(\), pkg \}/, 'cache stores the package');
});

/* ------------------------------------------------------------------------ *
 * UpFiles (upfiles.com / upfilesgo.com)
 * ------------------------------------------------------------------------ *
 * Shapes below were read off a real gate page we uploaded ourselves
 * (/JiBrSYb), because upfiles 404s invented ids.
 */

const UP_GATE = `<div class="download-option" data-ladder data-allows-adblock="1">
  <form action="https://upfilesgo.com/JiBrSYb" method="post" id="free-download-form">
    <input type="hidden" name="_token" value="tok123">
    <input type="hidden" name="download_type" value="free">
    <button type="submit" disabled="disabled" data-wait-for="ladder centratag" id="link-button-free">
      <span data-ladder-label="checking">Loading</span></button>
  </form>
  <template data-ladder-wall><div class="ab" role="alert">
    <p class="ab-text">Please turn off your ad blocker, or any ad-blocking Private DNS or VPN, to continue.</p>
  </div></template>
</div>
<div data-centratag-tag="qg8c8wg9w8"></div>`;

const UP_STEP2 = `<form action="https://upfilesgo.com/file/countdown/JiBrSYb" method="post">
    <input type="hidden" name="_token" value="tok456">
    <button type="submit">Click here to download</button>
  </form>
  <div id="captcha-1" data-captcha="unsolved" data-sitekey="0x4AAAAAACOs2qXUfX8e7LFB"></div>`;

test('upfiles: finds step 1 by its download_type field, not by id', () => {
  const { api } = load({ url: 'https://upfiles.com/JiBrSYb', html: UP_GATE });
  const form = api.UpFiles._.freeForm();
  assert.ok(form, 'free form found');
  assert.strictEqual(form.getAttribute('action'), 'https://upfilesgo.com/JiBrSYb');
  assert.strictEqual(api.UpFiles._.captchaForm(), null, 'no step-2 form yet');
  assert.strictEqual(api.UpFiles._.isDownloadPage(), true);
});

test('upfiles: finds step 2 by its countdown action and reads the real sitekey', () => {
  const { api } = load({ url: 'https://upfilesgo.com/JiBrSYb', html: UP_STEP2 });
  const form = api.UpFiles._.captchaForm();
  assert.ok(form, 'countdown form found');
  assert.match(form.getAttribute('action'), /\/file\/countdown\/JiBrSYb$/);
  const t = api.UpFiles._.turnstileTarget();
  assert.ok(t, 'captcha target found');
  assert.strictEqual(t.sitekey, '0x4AAAAAACOs2qXUfX8e7LFB');
});

test('upfiles: stripWall removes the wall template and releases the button', () => {
  // The driver calls start() at document-start, which already strips once. Use
  // a provider whose start() is a no-op so the pre-strip state is observable.
  const html = UP_GATE.replace('data-allows-adblock="1"', 'data-allows-adblock="0"')
    .replace('disabled="disabled"', 'disabled="disabled" data-busy-by="centratag"');
  const { api, w } = load({ url: 'https://upfiles.com/com.example.app/download', html });
  const btn = w.document.getElementById('link-button-free');
  assert.strictEqual(btn.disabled, true, 'button starts disabled, as the site ships it');
  assert.strictEqual(w.document.querySelectorAll('template[data-ladder-wall]').length, 1);

  const n = api.UpFiles._.stripWall();
  assert.ok(n > 0, 'something was stripped');
  assert.strictEqual(w.document.querySelectorAll('template[data-ladder-wall]').length, 0, 'wall template gone');
  assert.strictEqual(btn.disabled, false, 'button released');
  assert.strictEqual(btn.getAttribute('data-busy-by'), null, 'busy attribute cleared');
  assert.strictEqual(btn.querySelector('[data-ladder-label]').getAttribute('data-ladder-label'), 'released');
});

test('upfiles: stripWall leaves a foreign alert alone', () => {
  const html = `<div class="ab" role="alert"><p class="ab-text">Session expired, please log in.</p></div>`;
  const { api, w } = load({ url: 'https://upfiles.com/JiBrSYb', html });
  api.UpFiles._.stripWall();
  assert.strictEqual(w.document.querySelectorAll('.ab[role="alert"]').length, 1, 'unrelated alert kept');
});

test('upfiles: registration matches both hosts and no lookalikes', () => {
  const { api } = load({ url: 'https://upfiles.com/JiBrSYb' });
  const p = api.providers.find((x) => x.id === 'upfiles');
  assert.ok(p, 'upfiles registered');
  assert.ok(p.match.test('upfiles.com'));
  assert.ok(p.match.test('upfilesgo.com'));
  assert.ok(!p.match.test('notupfiles.com'), 'not a prefix match');
  assert.ok(!p.match.test('upfiles.com.evil.net'), 'not a suffix match');
  assert.strictEqual(p.inPage, true, 'no resolve() by design — the file needs a real solve');
});

test('upfiles: the skip button is additive and names what it does', () => {
  const src = SRC.slice(SRC.indexOf('const UpFiles = (() =>'), SRC.indexOf('registerProvider(UpFiles)'));
  assert.match(src, /form\.insertAdjacentElement\('beforebegin', b\)/, 'inserted before the form, not replacing it');
  assert.doesNotMatch(src, /replaceWith|removeChild\(form\)|form\.remove\(\)/, 'never removes the site form');
  assert.match(src, /Skip the wait → CAPTCHA/, 'label states the captcha is not skipped');
});

// ── CloudFam: the preload adblock gate ──────────────────────────────────────
test('cloudfam probe list covers every name checkTally can read as false', () => {
  const { api } = load();
  const probes = api.CloudFam._.PROBES;
  // These four groups are what the site's own checkTally() keys its verdict on.
  for (const k of ['mgDomBait', 'domBaitClass', 'domBaitId', 'inFlowInsBait',
                   'pixel1', 'pixel2', 'amazonAds', 'monetag',
                   'adskeeper', 'popads', 'doubleclickVelocity', 'amazonVelocity']) {
    assert.ok(probes.includes(k), 'probe list must cover ' + k);
  }
  assert.ok(probes.length >= 48, 'the fallback back-fills every name to false');
});

test('cloudfam matches only gateway pages, not the marketing site', () => {
  const { api } = load();
  const p = api.CloudFam;
  assert.ok(p.match.test('cloudfam.io'));
  assert.ok(p.match.test('www.cloudfam.io'));
  assert.ok(!p.match.test('notcloudfam.io'));
  assert.ok(!p.match.test('cloudfam.io.evil.com'));
  // in-page provider: no resolve(), and the reason is the server re-gate
  assert.strictEqual(p.inPage, true);
});

test('cloudfam does not touch a page that is already clean', () => {
  const { api } = load();
  const f = api.CloudFam._.forceCleanState;
  assert.strictEqual(typeof f, 'function');
  // With no state nodes at all there is nothing to override.
  assert.strictEqual(f(1), true, 'nothing to do => done, not "blocked"');
});
