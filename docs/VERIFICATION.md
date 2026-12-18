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
