# Adding a new file host

`scripts/filehost-bypass-toolkit.user.js` is one userscript with one provider per host.
Adding a host is three steps and touches nothing else in the file.

## 1. Measure the host first

Do not write a provider from imagination. Each one below is a claim that must be backed
by an observed request. Collect, with the browser's network panel or `curl`:

- the page that carries a **base64/`data-` attribute** or a mint endpoint;
- which endpoint **actually returns the file url**, and what it needs in headers/cookies;
- whether the gate is **server-side** (a real captcha, a signature) or **client-side** (a
  `setInterval` countdown, a hold slider). Only client-side gates are skippable.

Write down the observed status codes. A provider whose comment says "measured: no token →
403, future double-b64 token + referer → 206" is verifiable by the next reader; one that
says "probably requires a token" is not.

## 2. Add `@match` lines to the header

```js
// @match        https://newhost.com/*
// @match        https://www.newhost.com/*
```

`@match` decides whether the script loads at all; the provider's `match` regexp decides
whether it acts. Both must be present or the provider is dead code.

## 3. Push a provider object into the registry

At the bottom of the file, beside the existing `registerProvider(...)` calls:

```js
const NewHost = (() => {
  /**
   * MEASURED: <the exact request shape you observed and what it returns>.
   */
  async function resolve() {
    const r = await fetch('/api/whatever', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: newHostIdFromPath() }),
    });
    if (r.status !== 200) throw new Error('mint HTTP ' + r.status);
    const j = await r.json();
    if (!isHttpUrl(j.url)) throw new Error('mint returned no url');
    return j.url;          // the driver navigates here
  }

  return {
    id: 'newhost',                       // stable, lowercase, used in logs
    name: 'NewHost',                     // human label
    match: /(^|\.)newhost\.com$/,         // hostname test, NOT a url test
    resolve,                             // () => Promise<url string>

    // optional: runs at document-start, before <body> exists
    start() {},

    // optional: runs at DOM ready. Return true if you handled the page.
    ready() {
      if (!/\/file\/\d+/.test(location.pathname)) return false;
      if (CFG.auto) drive(resolve, 'NewHost link');
      return true;
    },

    // optional: capture-phase click. Return true to consume the event.
    click(e) {
      const a = e.target.closest && e.target.closest('a.bypass-me');
      if (!a) return false;
      e.preventDefault();
      e.stopImmediatePropagation();
      drive(resolve, 'NewHost link');
      return true;
    },
  };
})();

registerProvider(NewHost);
```

### Contract

| member | required | notes |
|---|---|---|
| `id`, `name` | yes | `id` appears in `window.fbt` and logs |
| `match` | yes | tested against `location.hostname` |
| `resolve()` | yes | resolves to an absolute http(s) url, or throws |
| `start()` | no | document-start; `document.body` may be `null` |
| `ready()` | no | DOM ready; return `true` when handled |
| `click(e)` | no | capture phase; return `true` to consume |
| `onNavigate()` | no | fires on pushState/replaceState/popstate/hashchange when the URL changed; must be idempotent |

## Rules that keep the file honest

- **Use the shared helpers, not new copies.** `fetchText`, `parseHtml`, `queryDeep`,
  `sha256hex`, `b64encode`, `cache`, `once`, `drive`, `toast` are all in the `ctx` object
  and all handle their own edge cases. `queryDeep` in particular pierces `<template>`
  content, which plain `querySelector` silently skips — ZincDrive hides its whole form
  there.
- **Never replace the site's own working control.** Add your own node next to it. If your
  path depends on something the environment can refuse (a captcha, a third-party script),
  the user must still have the site's button when yours fails.
- **Cache only what stays valid.** Signed per-request urls (UploadRAR `/d/<sig>`, APKCube
  `files.apkcf.com/f/<sig>`) are bound to IP/time and must never be stored. Cheap,
  repeatable resolutions (liteapks, ZincDrive) can live in `sessionStorage` under `cache`.
- **`resolve` must throw a specific message**, never return `null`. `drive()` surfaces the
  message in the toast, and a vague failure is what makes users report "it doesn't work".
- **One provider per host family.** `*.zincdrive.com` and `zdrive.to` share a provider
  because they share a session; two providers fighting over one cookie jar is a bug.
- **Declare `onNavigate()` if the site routes client-side**, and make it idempotent.
  `ready()` runs once per document; a Next.js or pushState host keeps the document across
  URL changes, so without `onNavigate()` the button is never planted for the page the user
  is now on. Guard the injector on an element id (all the existing ones do) and let the
  resolver read `location` at call time.
- **Never key a cache on the url alone.** APKCube's mint cache briefly stored only the url,
  so an SPA hop to a different app could hand back the previous app's signed link. Key
  every cache on the identity of the thing being fetched, not the page you were on.
- **Resolve the subject, not the route.** A package can live on `/<slug>/<pkg>` and
  `/<slug>/<pkg>/download`; match what the API needs, not the URL shape you happened to
  load first.

## 4. Prove it

```bash
node --check scripts/filehost-bypass-toolkit.user.js
npm test                                  # unit: pure logic, no network
node tests/live-verify.cjs                # live: real hosts, real bytes
```

Then add the host's row to the table in `docs/VERIFICATION.md` with the exact numbers you
observed (status, byte count), because the next person to touch this file needs to know
whether a failure is a regression or a host change.
