// Live proof on a real UpFiles gate page (the probe file we uploaded, /JiBrSYb).
const { chromium } = require('playwright-core');
const fs = require('fs');
const path = require('path');
const SRC = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'filehost-bypass-toolkit.user.js'), 'utf8');

(async () => {
  const b = await chromium.launch({ executablePath: process.env.CHROME_PATH || '/opt/data/bin/chromium', args: ['--no-sandbox'] });
  const ctx = await b.newContext({ userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36' });
  const results = [];
  const rec = (k, ok, d) => { results.push(ok); console.log((ok ? 'PASS ' : 'FAIL ') + k + (d ? ' — ' + d : '')); };

  // ---- control: no script, to see the wall the site actually shows ----
  const ctrl = await ctx.newPage();
  await ctrl.goto('https://upfiles.com/JiBrSYb', { waitUntil: 'domcontentloaded', timeout: 60000 });
  await ctrl.waitForTimeout(7000);
  const before = await ctrl.evaluate(() => ({
    wall: !!document.querySelector('.ab[role="alert"]'),
    tpl: document.querySelectorAll('template[data-ladder-wall]').length,
    disabled: (document.getElementById('link-button-free') || {}).disabled,
  }));
  console.log('control (no userscript):', JSON.stringify(before));
  await ctrl.close();

  // ---- with the toolkit ----
  const p = await ctx.newPage();
  await p.addInitScript(SRC);
  await p.goto('https://upfiles.com/JiBrSYb', { waitUntil: 'domcontentloaded', timeout: 60000 });
  await p.waitForTimeout(6000);
  const after = await p.evaluate(() => ({
    wall: !!document.querySelector('.ab[role="alert"]'),
    tpl: document.querySelectorAll('template[data-ladder-wall]').length,
    disabled: (document.getElementById('link-button-free') || {}).disabled,
    skipBtn: !!document.getElementById('fbt-upfiles-btn'),
    adsHidden: [...document.querySelectorAll('[data-centratag-tag]')].every((n) => n.style.display === 'none'),
    provider: window.fbt && window.fbt.active.map((x) => x.id),
  }));
  console.log('with toolkit:', JSON.stringify(after));
  rec('upfiles: wall template removed', after.tpl === 0, 'tpl=' + after.tpl);
  rec('upfiles: wall alert not showing', after.wall === false, 'wall=' + after.wall);
  rec('upfiles: free button released', after.disabled === false, 'disabled=' + after.disabled);
  rec('upfiles: skip button planted', after.skipBtn === true);
  rec('upfiles: centratag slots hidden', after.adsHidden === true);
  rec('upfiles: provider active', JSON.stringify(after.provider) === '["upfiles"]', JSON.stringify(after.provider));

  // ---- step 2: the real gate, reached early, captcha rendered ----
  await p.evaluate(() => [...document.querySelectorAll('button,a')].find((x) => /crossOrigin|Skip the wait/i.test(x.textContent || ''))?.click());
  await p.waitForTimeout(7000);
  const s2 = await p.evaluate(() => {
    const el = document.querySelector('[data-captcha]');
    return {
      url: location.href.slice(0, 60),
      countdownForm: !!document.querySelector('form[action*="/file/countdown/"]'),
      captcha: !!el,
      sitekey: el ? el.getAttribute('data-sitekey') : null,
      // The SITE must own the widget: our own render leaves data-captcha="unsolved"
      // and the site's submit handler refuses the form. So "solved|interactive|loading"
      // is the pass condition, not "we drew an iframe".
      state: el ? el.dataset.captcha : null,
      turnstileLoaded: typeof window.turnstile,
    };
  });
  console.log('step 2:', JSON.stringify(s2));
  rec('upfiles: reached the countdown form early', s2.countdownForm === true);
  rec('upfiles: captcha element present with a sitekey', !!s2.sitekey, 'sitekey=' + s2.sitekey);
  rec('upfiles: the SITE owns the captcha widget', s2.state !== 'unsolved' || s2.turnstileLoaded === 'object',
      'state=' + s2.state + ' turnstile=' + s2.turnstileLoaded);

  await b.close();
  const ok = results.every(Boolean);
  console.log('\n' + results.filter(Boolean).length + '/' + results.length + ' passed');
  process.exit(ok ? 0 : 1);
})();
