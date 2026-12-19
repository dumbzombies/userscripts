# Verification

Two layers, because they prove different things. Neither is a substitute for the other.

- **Unit** (`npm test`, jsdom, no network) proves the pure logic: token minting, base64,
  sha256, the template-piercing query helper, host matching, path parsing.
- **Live** (`node tests/live-verify.cjs`, real Chromium, real hosts) proves the flow against
  the sites as they are today, and fetches actual bytes from the resulting urls.

## Last full run

Run against the real hosts; every row below is an observed status code and byte count, not
an expectation.

| host | what was checked | result |
|---|---|---|
| liteapks.com | article page → `postUrlOf` → `resolve` → signed CDN url | `206`, 1024 bytes ranged, `application/octet-stream` |
| liteapks.com | token round-trip | double-b64 decodes to a unix ts ~3 h out |
| zdrive.to | gateway → altcha → proceed → `/file` → `down_2` → `generate` | link minted in **< 1 s**, no timer |
| zdrive.to | minted link → CDN | `302` → `200`, **1 353 406 bytes** (`application/x-zip-compressed`) |
| uploadrar.com | `op=download2` from a cold cookie jar | `200`, link on `fs21.uploadrar.com:183` |
| uploadrar.com | the `/d/` link | `200`, **299 547 480 bytes** |
| apkcube.com | button injected next to (not over) the site CTA | `Direct download`, site CTA intact and clickable |
| apkcube.com | `/apks`, `/download-token` APIs | `200`, `200`, page token issued |
| apkcube.com | `/api/downloads/request` without a captcha token | `403 FIREWALL_BLOCKED` — the gate is real |
| upfiles.com | wall template removed by the toolkit | `template[data-ladder-wall]` 1 → **0**, free button released |
| upfiles.com | centratag ad slots | all `display:none` |
| upfiles.com | step 1 → step 2 | countdown form reached in ~160 ms, no countdown wait |
| upfiles.com | captcha handoff | `[data-captcha]` sitekey `0x4AAAAAACOs2qXUfX8e7LFB`, state **`interactive`** (site owns the widget) |
| upfiles.com | step 2 with no / empty / garbage / CF-shaped token | all four → same re-gated page, no download link |

13 live checks pass (7 core + 2 SPA + 9 UpFiles runs overlap); 30/30 unit assertions pass.

## UpFiles: what is theatre and what is not

MEASURED, on a gate page we uploaded ourselves (`/JiBrSYb`, 30-byte probe) because the
site 404s invented ids:

- **Theatre:** the wall. It ships inside `<template data-ladder-wall>` and is only promoted
  by `file-gate-*.js`, a `javascript-obfuscator` build (9.9 KB, 86 string-table entries).
  Remove the template and the page is intact with the wall inert.
- **Theatre:** the countdown. Step 1 answers in ~160 ms and the wait is a DOM countdown, so
  asking for step 2 immediately works.
- **Real:** the Turnstile verdict inside step 2. Submitted with no token, an empty token, a
  garbage token and a well-formed Cloudflare-shaped token, all four land on the same
  re-gated page — a bad token is indistinguishable from none.

**Rendering the captcha ourselves is worse than leaving it alone.** The site's frontend
chunk owns `[data-captcha]`, watches the hidden `cf-turnstile-response` input, and blocks
submit while the state is `unsolved`. Our own widget left it `unsolved` with 0 iframes and
the site never took over — a dead captcha plus a form it refused to submit. The provider now
hands the widget to the site's own code, which is the only thing that can mark it solved.

## The other thing that cannot be proven from a sandbox

APKCube's `/api/downloads/request` verifies a **Turnstile** token server-side. Measured
behaviour: a valid `pageToken` with no `captchaToken` is `403 FIREWALL_BLOCKED`; the
`gesture` hold-ticket is accepted as *input* (it validates `downDelayMs` and friends) but
still `403`s on its own. So the token is not forgeable and cannot be derived.

In this sandbox Cloudflare refuses the automation browser outright — `error 600010` for the
site key, and a dummy test key (`1x0000…`) renders fine in the same browser, which isolates
the refusal to Cloudflare's judgement of the client rather than to the script. On a normal
desktop browser this path is expected to work; the script does not claim otherwise, and on
failure it says so and leaves the site's own button in place.

## Re-running

```bash
npm test                      # unit
node tests/live-verify.cjs    # live (needs Chromium at /opt/data/bin/chromium)
```

`live-verify.cjs` reads `scripts/filehost-bypass-toolkit.user.js` from disk and injects it
with `page.addInitScript`, so it always tests the shipped file. Sample file ids are pinned
in the script because a file host's pages rot; when a row starts failing with `404` /
`no such file`, replace the id with a fresh one from the site's own listing page before
concluding the provider broke.

## Rekonise: instant unlock

MEASURED against live `api.rekonise.com` on public links `token-generator-ecsrj` (1 step) and
`token-gen-p1hck` / `token-grab-vsgpt` (2 steps):

| claim | result |
|---|---|
| token shape | one base64url blob, **0 dots**, decoding to `{"slug":…,"issuedAt":…,"expiresAt":…}.<64 hex>` |
| server gate | **`4n+5` seconds exactly** — n=1: 403 at 6s, 200 at 9s. n=2: 403 at 10s, 200 at 13s |
| watch-video steps (type 8) | **same `4n+5` gate** — no extra server wait |
| a 403 "Unable to unlock" | too-early, not a failure; body has no retry-after |
| token reuse / aging | unlocks repeatedly and still answers 200 well past `issuedAt`; garbage token 403, no token 400 |
| unlock body shapes | `{url}` for link/file; `{snippet:{content}}` for text |

Bug found and fixed while verifying: the script's JWT fallback was **dead code**. `atob()`
throws `InvalidCharacterError` on a dot-bearing token, and that `catch` returned `null`
*before* the per-segment branch was reached. The shape is now decided from the token, before
any decode.

Bug found and fixed: the SPA route hook missed `pushState`. An Angular navigation left the
**first link's "Unlocked" result** on screen with `STATE.slug` still pointing at it — a lock
claiming unlocked for a link you are not on. Verified, then fixed by wrapping
`pushState`/`replaceState`.

Bug found and fixed: `window.open` from the unlock timer is popup-blocked. Measured —
`window.open()` returned `null` and no popup opened. Delivery is now a click (a real
gesture), which Chrome permits; the destination is a real link in the bar and on the CTA.

## CloudFam: the preload "Secure Download Verification" gate

`https://cloudfam.io/preload.php?slug=…&token=…`. Measured with an adblocker simulated the
way a filter list acts (ad-network hosts aborted `ERR_BLOCKED_BY_CLIENT`, bait nodes
collapsed cosmetically):

| state | verdict |
|---|---|
| with adblocker, no userscript | `state-blocked`, `adblockTriggered=true`, source `in_house_fallback`, reason `ad-networks-blocked` |
| with adblocker, toolkit installed | `state-blocked`, and the page walks its own clean route to its own next url |
| genuinely clean browser (no adblock at all) | `state-clean` |

The gate has three layers: an external AntiAdBlock Core script
(`assets/px/s/<id>.js`, fallback `antiadblockcore.com`), an in-house watchdog that starts at
8 s if that script says nothing, and a 10 s fail-safe that proceeds clean. The watchdog is
what fires under a real block list. Its verdict is a tally: `checkTally` reads
`results[name] === false` and early-returns `if (decided)`.

**What the provider does.** It answers the page's own probe callback
(`window.AABC_ON_DETECT` / `externalAabcResult`) and restores the geometry the page measures
on its own bait nodes, so the page's own tally resolves clean and it takes its own clean
branch. It does not fake ad requests, inject ad scripts, or hide anything from a filter list.

**What it does not do, stated plainly.** `/redirection0.php` 302s straight back to
`/preload.php`, and `/download_handler.php` → `/<slug>` does the same. A genuinely clean
browser hits the identical loop, so this is a **server-side session gate, not an adblock
penalty** — no client-side bypass reaches the file. The false wall is removed; the real gate
stands.

## UpFiles `/EBDgivZn`: no adblock gate exists

Checked rather than assumed. The page carries `data-allows-adblock="0"` on its ladder root,
which reads like a block, but it is a static ceiling, not a live verdict. The detector the
ladder consults is `window.vhit.detectAdblock()`, and it returns `false` **both** with ad
hosts blocked and with everything allowed. There is nothing to defeat here; the existing
UpFiles provider already handles the page's real gate (countdown and Turnstile).

