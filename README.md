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
_No scripts yet._
<!-- SCRIPTS:END -->

Machine-readable list: [`scripts/index.json`](scripts/index.json) (name, version, `match` patterns,
sha256 per script).

## Repo layout

```
scripts/*.user.js   one userscript per file, metadata block only in the header
scripts/index.json  generated manifest — do not edit by hand
tools/gen_index.py  regenerates index.json + the table above from script metadata
tools/add.sh        add/replace a script, regenerate, commit, push
.github/workflows/  CI that re-runs gen_index.py and blocks a script missing @downloadURL
```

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
