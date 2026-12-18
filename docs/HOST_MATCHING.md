# Host coverage: `@match` vs `@include` buckets

At four hosts, plain `@match` lines are correct and readable. At forty, that many `@match`
lines bloat the header and every manager re-parses them on every page load. The usual move
(seen in large bypass collections) is to collapse a group of hosts into one `@include`
regexp:

```js
// @include /^(https?:\/\/)(.+)?(liteapks|apkcube|uploadrar|zdrive)\.(com|to)(\/.*)/
```

That is genuinely cheaper to maintain — one line per host family instead of one per
`www.`/bare-name pair — but it trades three things away. Take it only when the trade is
worth it.

## What an `@include` bucket costs you

1. **`@match` is `@include`'s special case, not a peer.** `@match` is a `match pattern`
   with a guaranteed grammar; `@include` is a regexp the manager compiles and runs against
   the whole URL. A typo in a `@match` fails loudly; a typo in an `@include` usually just
   silently stops matching.
2. **Regex `@include` is one expression over many hosts.** `zdrive\.to` also matches
   `evilzdrive.to` unless the alternation is anchored with `(^|\.)` or `\/\/`, and `to`
   in `\.(com|to)` will happily eat `.today`. Every host added to a bucket is a chance to
   make the bucket match a lookalike.
3. **Some managers are stricter than others.** Tampermonkey, Violentmonkey and
   Greasemonkey all support regexp `@include`, but support for the *lazy* forms
   (`/^regexp$/` vs bare `/regexp/`) and for `@include` + `@exclude` precedence differs.
   `@match` behaves identically everywhere.

## The rule this repo follows

- **`@match` by default.** One line per scheme/host pair the provider actually needs.
  `https://www.example.com/*` and `https://example.com/*` are two lines on purpose — a
  pattern that tries to cover both with a wildcard also covers `wwwexample.com`.
- **`@include` only when a family genuinely shares one regexp**, and only when the bucket
  is anchored so it cannot match a lookalike:

  ```js
  // @include /^https?:\/\/([a-z0-9-]+\.)*zincdrive\.com\//
  ```

  Note the `([a-z0-9-]+\.)*` — it covers `m.` and `files.` subdomains without letting
  `zincdrive.com.evil.net` through, because the `\/` after the domain is required.
- **The provider's `match` regexp is the real gate.** `@match` decides whether the script
  *loads*; `p.match` decides whether it *acts*. Both must agree, and `p.match` is what the
  tests assert. A header line that is broader than `p.match` costs a few microseconds of
  load time and nothing else — which is why the header can be widened safely, and why
  `p.match` must not be.
- **Never bucket by TLD.** `\.(com|to|net|io)` in an alternation is how a bypass script
  ends up running on every `.to` domain on the internet.

## Adding a host: which do you need?

| situation | use |
|---|---|
| one host, maybe a `www.` | two `@match` lines |
| a family of subdomains (`m.`, `files.`, `cdn.`) | one anchored `@include` |
| a group of sibling domains that share one provider | one anchored `@include` per domain, not one bucket |
| you are past ~15 hosts and the header is unwieldy | buckets, but anchor every one and add a test per bucket |

Every bucket gets a test in `tests/toolkit.test.js` proving it matches its own hosts and
**not** the obvious lookalikes:

```js
test('include bucket does not match lookalikes', () => {
  const bucket = /^https?:\/\/([a-z0-9-]+\.)*zincdrive\.com\//;
  assert.ok(bucket.test('https://m.zincdrive.com/x'));
  assert.ok(!bucket.test('https://zincdrive.com.evil.net/x'));
  assert.ok(!bucket.test('https://notzincdrive.com/x'));
});
```

## Current state

The toolkit stays on `@match` — see the header of
`scripts/filehost-bypass-toolkit.user.js`. Four provider families, seven `@match` lines,
each one readable without a regex engine in your head. The convention above exists so that
the day a host family with real subdomains shows up, the bucket is anchored correctly the
first time instead of matching a lookalike for a year.
