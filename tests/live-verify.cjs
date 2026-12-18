// Live end-to-end verification of filehost-bypass-toolkit.user.js on each real host.
// Injects the actual userscript, calls the provider's own resolve(), then HEADs/GETs the result.
const { chromium } = require('playwright-core');
const fs = require('fs');
const path = require('path');
const SRC = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'filehost-bypass-toolkit.user.js'), 'utf8');
const results = [];

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

async function withPage(url, fn, opts = {}) {
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || '/opt/data/bin/chromium', args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  const ctx = await browser.newContext({ userAgent: UA, locale: 'en-US' });
  const page = await ctx.newPage();
  await page.addInitScript(SRC);
  const logs = [];
  page.on('console', (m) => logs.push(m.text().slice(0, 200)));
  try {
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.waitForTimeout(opts.wait || 2500);
    return await fn(page, ctx, logs);
  } finally {
    await browser.close();
  }
}

function rec(name, ok, detail) {
  results.push({ name, ok, detail });
  console.log((ok ? 'PASS ' : 'FAIL ') + name + ' — ' + detail);
}

(async () => {
  /* ---------------- liteapks ---------------- */
  try {
    const r = await withPage('https://liteapks.com/tiktok-2.html', async (page, ctx) => {
      return page.evaluate(async () => {
        const T = window.fbt && window.fbt.LiteApks;
        if (!T) return { err: 'no fbt' };
        const out = {};
        out.token = T.mintToken();
        out.tokenDouble = atob(atob(out.token));
        // article page button -> postUrl
        const a = document.querySelector('a.btn-install');
        out.postUrl = a ? T.postUrlOf(a) : null;
        if (!out.postUrl) return out;
        out.url = await T.resolve(out.postUrl, 1);
        out.signed = /[?&]token=/.test(out.url);
        return out;
      });
    });
    const ok = r && r.postUrl && r.url && r.signed && /^\d{10}$/.test(r.tokenDouble);
    rec('liteapks token+resolve', !!ok, JSON.stringify(r).slice(0, 300));

    if (ok) {
      const probe = await withPage('https://liteapks.com/tiktok-2.html', async (page, ctx) => {
        const url = await page.evaluate(() => window.fbt.LiteApks.resolve('https://liteapks.com/download/tiktok-81', 1));
        const res = await ctx.request.get(url, { headers: { referer: 'https://liteapks.com/tiktok-2.html', range: 'bytes=0-1023' } });
        return { status: res.status(), len: (await res.body()).length, ct: res.headers()['content-type'], url };
      });
      rec('liteapks file 206', probe.status === 206 && probe.len === 1024, `status=${probe.status} bytes=${probe.len} ct=${probe.ct}`);
    }
  } catch (e) { rec('liteapks', false, String(e).slice(0, 200)); }

  /* ---------------- zincdrive ---------------- */
  try {
    const r = await withPage('https://zdrive.to/RMKGJAbXz1oP', async (page, ctx) => {
      return page.evaluate(async () => {
        const T = window.fbt && window.fbt.ZincDrive;
        if (!T) return { err: 'no fbt' };
        const t0 = performance.now();
        const url = await T.resolve();
        return { url, ms: Math.round(performance.now() - t0), injected: !!document.getElementById('zd-fbt-btn') };
      });
    }, { wait: 3000 });
    const ok = r && /^https:\/\//.test(r.url || '');
    rec('zincdrive resolve', !!ok, JSON.stringify(r).slice(0, 300));
    if (ok) {
      const probe = await withPage('https://zdrive.to/RMKGJAbXz1oP', async (page, ctx) => {
        const url = await page.evaluate(() => window.fbt.ZincDrive.resolve());
        const res = await ctx.request.get(url, { maxRedirects: 0, headers: { referer: 'https://zdrive.to/RMKGJAbXz1oP/file' } });
        const loc = res.headers()['location'] || '';
        let head = null;
        if (loc) {
          const h = await ctx.request.fetch(loc, { method: 'HEAD', maxRedirects: 3, headers: { referer: 'https://zdrive.to/' } });
          head = { status: h.status(), len: h.headers()['content-length'], ct: h.headers()['content-type'] };
        }
        return { status: res.status(), loc: loc.slice(0, 120), head };
      });
      rec('zincdrive final file', probe.status === 302 && probe.head && probe.head.status === 200,
        `interstitial=${probe.status} cdn=${probe.head && probe.head.status} bytes=${probe.head && probe.head.len}`);
    }
  } catch (e) { rec('zincdrive', false, String(e).slice(0, 200)); }

  /* ---------------- uploadrar ---------------- */
  try {
    const ID = '6sni0bjc87i0';
    const r = await withPage(`https://uploadrar.com/${ID}`, async (page) => {
      return page.evaluate(async () => {
        const T = window.fbt && window.fbt.UploadRAR || window.fbt && window.fbt.UploadRar;
        if (!T) return { err: 'no fbt' };
        const url = await T.resolve();
        const btn = document.getElementById('fbt-uploadrar');
        return { url, btn: btn ? btn.textContent : null };
      });
    }, { wait: 2500 });
    const ok = r && /uploadrar\.com[:0-9]*\/d\//.test(r.url || '');
    rec('uploadrar resolve', !!ok, JSON.stringify(r).slice(0, 250));
    if (ok) {
      const h = await (async () => {
        const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || '/opt/data/bin/chromium', args: ['--no-sandbox'] });
        const ctx = await browser.newContext({ ignoreHTTPSErrors: true });
        const res = await ctx.request.fetch(r.url, { method: 'HEAD', headers: { referer: 'https://uploadrar.com/' }, ignoreHTTPSErrors: true });
        const out = { status: res.status(), len: res.headers()['content-length'] };
        await browser.close();
        return out;
      })();
      rec('uploadrar file 200', h.status === 200 && Number(h.len) > 1000, `status=${h.status} bytes=${h.len}`);
    }
  } catch (e) { rec('uploadrar', false, String(e).slice(0, 200)); }

  /* ---------------- apkcube ---------------- */
  // The full mint needs a Turnstile token, and this sandbox's headless browser is
  // refused by Cloudflare (error 600010) regardless of the script. What IS testable
  // here: the button is injected additively, the site CTA survives, the mint path
  // fails with a specific error rather than hanging, and the apks/token APIs answer.
  try {
    const r = await withPage('https://apkcube.com/toyota/com.toyota.oneapp/download', async (page) => {
      return page.evaluate(async () => {
        const btn = document.getElementById('fbt-apkcube');
        const cta = [...document.querySelectorAll('button,a')].find((x) => /^download/i.test((x.textContent || '').trim()));
        const out = {
          btn: btn ? btn.textContent : null,
          btnNextToCta: !!(btn && cta && btn.previousElementSibling === cta),
          siteCtaIntact: cta ? (cta.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 40) : null,
          siteCtaClickable: !!(cta && !cta.disabled),
        };
        // APIs
        const a = await fetch('/api/apps/com.toyota.oneapp/apks', { credentials: 'same-origin', headers: { accept: 'application/json' } });
        out.apksStatus = a.status;
        const aj = await a.json().catch(() => ({}));
        out.apkCount = (aj.apks || []).length;
        const t = await fetch('/api/apps/com.toyota.oneapp/download-token', { method: 'POST', credentials: 'same-origin', headers: { accept: 'application/json', 'content-type': 'application/json' } });
        out.tokenStatus = t.status;
        const tj = await t.json().catch(() => ({}));
        out.hasPageToken = !!tj.token;
        // Mint without a captcha must be refused with a typed error, not hang.
        const n = await fetch('/api/downloads/request', {
          method: 'POST', credentials: 'same-origin',
          headers: { accept: 'application/json', 'content-type': 'application/json' },
          body: JSON.stringify({ packageName: 'com.toyota.oneapp', apkId: String((aj.apks || [])[0] && (aj.apks || [])[0].apkId), install: false, pwa: false, pageToken: tj.token }),
        });
        out.noCaptchaStatus = n.status;
        out.noCaptchaCode = ((await n.json().catch(() => ({}))).error || {}).code || null;
        return out;
      });
    }, { wait: 4500 });
    const ok = r && r.btn === 'Direct download' && r.btnNextToCta && r.apksStatus === 200
      && r.apkCount > 0 && r.tokenStatus === 200 && r.hasPageToken
      && r.noCaptchaStatus === 403 && r.noCaptchaCode === 'FIREWALL_BLOCKED'
      && r.siteCtaIntact && r.siteCtaClickable;
    rec('apkcube button+API+gate shape', !!ok, JSON.stringify(r).slice(0, 460));
  } catch (e) { rec('apkcube', false, String(e).slice(0, 200)); }

  console.log('\n=== SUMMARY ===');
  for (const r of results) console.log((r.ok ? '✓' : '✗') + ' ' + r.name);
  console.log(results.filter((r) => r.ok).length + '/' + results.length + ' passed');
  process.exit(results.every((r) => r.ok) ? 0 : 1);
})();
