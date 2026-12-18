// Unit tests for the pure core of rekonise-instant-unlock.
const test = require('node:test');
const assert = require('node:assert');
const api = require('../scripts/rekonise-instant-unlock.user.js');

// The real token carries the JSON ITSELF base64url'd, with the signature appended inside
// that same base64 blob: decode once and you get `{"slug":...}.<64 hex>`. Measured live.
const realToken = (o, sig) => Buffer.from(JSON.stringify(o) + '.' + (sig || 'a'.repeat(64)))
  .toString('base64').replace(/\+/g, '-').replace(/\//g, '_');

test('rekonise: token is a single base64url segment, not a JWT', () => {
  const enc = realToken({ slug: 'x', issuedAt: 1000, expiresAt: 2000 });
  assert.strictEqual(enc.includes('.'), false, 'encoded form has no dot');
  const d = api.decodeToken(enc);
  assert.ok(d, 'decoded');
  assert.strictEqual(d.slug, 'x');
  assert.strictEqual(d.issuedAt, 1000);
});

test('rekonise: decodeToken tolerates a dot-bearing JWT shape if the format changes', () => {
  // A JWT payload segment holds the raw JSON (no inner base64), which is what the
  // fallback branch in the script decodes.
  const seg = Buffer.from(JSON.stringify({ slug: 'jwtish', issuedAt: 5, expiresAt: 9 }))
    .toString('base64').replace(/\+/g, '-').replace(/\//g, '_');
  const d = api.decodeToken('aaa.' + seg + '.ccc');
  assert.ok(d, 'found the payload segment');
  assert.strictEqual(d.slug, 'jwtish');
});

test('rekonise: decodeToken refuses a token with no slug', () => {
  assert.strictEqual(api.decodeToken(''), null);
  assert.strictEqual(api.decodeToken('not-base64-!!!'), null);
  assert.strictEqual(api.decodeToken(Buffer.from('{"issuedAt":1}').toString('base64')), null);
});

test('rekonise: gate is 4n+4 (+pad) for every step type — no invented watch floor', () => {
  const norm = [{ type: 1 }, { type: 1 }];
  const watch = [{ type: 1 }, { type: 8 }];
  assert.strictEqual(api.gateSeconds(norm), 12, '2 steps -> 12');
  assert.strictEqual(api.gateSeconds(watch), 12, 'watch-video adds NO server wait');
  assert.strictEqual(api.gateSeconds([]), 4);
  // measured truth: 4n+5. deadline must land at or after it.
  for (const n of [1, 2, 3]) {
    const actions = Array.from({ length: n }, () => ({ type: 1 }));
    const at = api.deadline(1000, actions);
    const wait = (at - 1000) / 1000;
    assert.ok(wait >= 4 * n + 5, `n=${n}: wait ${wait}s must be >= ${4 * n + 5}s`);
  }
});

test('rekonise: deadline rejects a token with no issuedAt', () => {
  assert.strictEqual(api.deadline(null, []), null);
  assert.strictEqual(api.deadline(0, []), null);
  assert.strictEqual(api.deadline(NaN, []), null);
});

test('rekonise: parses all three unlock shapes', () => {
  assert.deepStrictEqual(api.parseUnlock({ url: 'https://a/b' }), { kind: 'link', value: 'https://a/b' });
  assert.deepStrictEqual(api.parseUnlock({ file: 'https://a/f.bin' }), { kind: 'file', value: 'https://a/f.bin' });
  assert.deepStrictEqual(api.parseUnlock({ snippet: { content: 'text' } }), { kind: 'snippet', value: 'text' });
  assert.strictEqual(api.parseUnlock({}), null);
  assert.strictEqual(api.parseUnlock(null), null);
});

test('rekonise: a 403 "Unable to unlock" is too-early, not a failure', () => {
  assert.strictEqual(api.isTooEarly(403, { message: 'Unable to unlock. Please refresh and try again.' }), true);
  assert.strictEqual(api.isTooEarly(200, {}), false);
  assert.strictEqual(api.isTooEarly(500, { message: 'boom' }), false);
});

test('rekonise: slugFromPath takes link paths and rejects site pages', () => {
  assert.strictEqual(api.slugFromPath('/token-gen-p1hck'), 'token-gen-p1hck');
  assert.strictEqual(api.slugFromPath('/token-gen-p1hck/'), 'token-gen-p1hck');
  assert.strictEqual(api.slugFromPath('/u/name/slug'), 'u/name/slug');
  for (const p of ['/', '/pricing', '/blog', '/login', '/dashboard/x', '/assets/a.js', '/auth/cb']) {
    assert.strictEqual(api.slugFromPath(p), null, p + ' must not look like a link');
  }
});

test('rekonise: ng-state walk finds slug+token under a hashed route key', () => {
  const tok = Buffer.from(JSON.stringify({ slug: 'abc', issuedAt: 1, expiresAt: 2 }) + '.sig')
    .toString('base64').replace(/\+/g, '-').replace(/\//g, '_');
  const state = { 'deadbeefdeadbeef': { b: { slug: 'abc', unlock_token: tok, title: 'T', type: 1, actions: [{ type: 1 }] } } };
  const found = api.extractFromNgState(JSON.stringify(state));
  assert.ok(found, 'found through the hashed key');
  assert.strictEqual(found.slug, 'abc');
  assert.strictEqual(found.actions.length, 1);
});

test('rekonise: snippet becomes a data url, not a navigation to raw text', () => {
  const u = api.snippetToBlobUrl('a b\nc');
  assert.ok(u.startsWith('data:text/plain;charset=utf-8,'));
  assert.strictEqual(decodeURIComponent(u.split(',')[1]), 'a b\nc');
});
