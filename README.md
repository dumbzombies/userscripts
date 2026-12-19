# userscripts

A public collection of my Tampermonkey / Violentmonkey userscripts. Click **Install** — the script
self-updates from this repo, so you never reinstall by hand.

## Install / update

1. Install [Tampermonkey](https://www.tampermonkey.net/) or [Violentmonkey](https://violentmonkey.github.io/).
2. Click a script's **Install** link below. Your manager shows an install page — confirm.
3. Updates are pulled automatically from `@downloadURL`/`@updateURL` on this repo's `main` branch
   (managers check roughly daily, or via *Check for userscript updates*).

## Scripts

<!-- SCRIPTS:START -->
| Script | Version | Description | Install |
| --- | --- | --- | --- |
| [Adaption key minter (session / one click)](scripts/adaption-key-minter.user.js) | `2.0.0` | Mints an Adaption API key with the adaptionlabs.ai session, grabs the org ID, verifies the key against the API, and copies it. Floating button opens the key manager: credits, org id, key list, delete. | [Install](https://raw.githubusercontent.com/dumbzombies/userscripts/main/scripts/adaption-key-minter.user.js) |
| [CF Workers AI key minter (key manager)](scripts/cf-wai-minter.user.js) | `11.1.0` | Click the floating cloud to open the key manager, pick a scope (Workers AI, or every account permission), press Mint: resolves the real account and live-resolves permission groups, mints, then proves the key by reading its policy back plus a live same-origin inference call — and revokes the token if the proof fails. Lists, rotates and deletes every user token. | [Install](https://raw.githubusercontent.com/dumbzombies/userscripts/main/scripts/cf-wai-minter.user.js) |
| [Filehost Bypass Toolkit](scripts/filehost-bypass-toolkit.user.js) | `1.2.0` | One userscript, all filehost bypasses: liteapks, ZincDrive (zdrive.to), APKCube and UploadRAR go straight to the CDN file, skipping ad chains, countdowns and proof-of-work. Plus UpFiles: wall and countdown gone, real captcha reached immediately. Survives SPA navigation; add a host with one object. | [Install](https://raw.githubusercontent.com/dumbzombies/userscripts/main/scripts/filehost-bypass-toolkit.user.js) |
| [Rekonise Instant Unlock](scripts/rekonise-instant-unlock.user.js) | `1.0.1` | Skips the follow/subscribe/wait theatre on rekonise.com link pages and delivers the destination as soon as the server's time gate allows (it cannot be skipped — it is server-side). | [Install](https://raw.githubusercontent.com/dumbzombies/userscripts/main/scripts/rekonise-instant-unlock.user.js) |
<!-- SCRIPTS:END -->

Machine-readable list: [`scripts/index.json`](scripts/index.json) (name, version, `match` patterns,
sha256 per script).

## Repo layout

```
scripts/*.user.js   one userscript per file, metadata block only in the header
scripts/index.json  generated manifest — do not edit by hand
tools/gen_index.py  regenerates index.json + the table above from script metadata
tools/add.sh        add/replace a script, regenerate, commit, push
tests/              jsdom unit tests + the live per-host verification harness
docs/               how to add a new file host, and what has been proven
.github/workflows/  CI: syntax check + unit tests + blocks a script missing @downloadURL
```

## Adding a file host

`Filehost Bypass Toolkit` is one script holding one provider per host. To add a host, follow
[`docs/ADD_A_HOST.md`](docs/ADD_A_HOST.md): measure the endpoint, add `@match` lines, push a
provider object into `PROVIDERS`. [`docs/VERIFICATION.md`](docs/VERIFICATION.md) records what
has actually been proven, per host, with observed status codes and byte counts.

## Conventions for new scripts

Every script header must carry:

```js
// ==UserScript==
// @name         Human readable name
// @namespace    https://github.com/dumbzombies/userscripts
// @version      1.0.0            // bump this on every change, or auto-update won't fire
// @description  One line, shown in the README table
// @match        https://example.com/*
// @run-at       document-idle
// @grant        none
// @downloadURL  https://raw.githubusercontent.com/dumbzombies/userscripts/main/scripts/NAME.user.js
// @updateURL    https://raw.githubusercontent.com/dumbzombies/userscripts/main/scripts/NAME.user.js
// ==/UserScript==
```

- One file per script, named `kebab-case.user.js`.
- `@version` must increase on every push, otherwise installed copies stay stale.
- Prefer `@grant none`; declare every host you actually contact in `@connect`.
- Keep the whole script self-contained — no build step, no bundler; what's in the repo is what users run.
