// Live proof: on APKCube (Next.js), click a client-side link and confirm the
// userscript re-arms and plants a button for the NEW page without a reload.
const { chromium } = require('playwright-core');
const fs = require('fs');
const path = require('path');
const SRC = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'filehost-bypass-toolkit.user.js'), 'utf8');

(async () => {
  const b = await chromium.launch({ executablePath: process.env.CHROME_PATH || '/opt/data/bin/chromium', args: ['--no-sandbox'] });
  const p = await (await b.newContext({
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    viewport: { width: 1366, height: 1000 },
  })).newPage();
  await p.addInitScript(SRC);

  let docLoads = 0;
  p.on('load', () => { docLoads++; });

  await p.goto('https://apkcube.com/toyota/com.toyota.oneapp/download', { waitUntil: 'domcontentloaded', timeout: 60000 });
  await p.waitForTimeout(5000);
  const first = await p.evaluate(() => ({
    url: location.href,
    pkg: window.fbt && window.fbt.ApkCube.resolvePackage(),
    btn: !!document.getElementById('fbt-apkcube'),
    oldId: document.getElementById('fbt-apkcube') && document.getElementById('fbt-apkcube').closest('[data-fbt]') ? 'x' : 'n/a',
  }));
  console.log('page 1', JSON.stringify(first));
  const loadsAfterFirst = docLoads;

  // Find a client-side app link in the sidebar/related area and click it (no reload expected)
  const target = await p.evaluate(() => {
    const a = [...document.querySelectorAll('a[href]')].find((x) => {
      const h = x.getAttribute('href') || '';
      // any related-app deep link that is a different package than the current page
      return /^\/[a-z0-9-]+\/[A-Za-z][\w.]*\.[\w.]+$/.test(h) && h.indexOf('toyota') === -1;
    });
    if (!a) return null;
    a.setAttribute('data-spa-test', '1');
    return a.getAttribute('href');
  });
  console.log('target link', target);
  if (!target) { console.log('NO TARGET — cannot prove'); await b.close(); process.exit(1); }

  await p.evaluate(() => document.querySelector('a[data-spa-test="1"]').click());
  await p.waitForTimeout(7000);

  const second = await p.evaluate(() => ({
    url: location.href,
    pkg: window.fbt && window.fbt.ApkCube.resolvePackage(),
    btn: !!document.getElementById('fbt-apkcube'),
    btnText: document.getElementById('fbt-apkcube') && document.getElementById('fbt-apkcube').textContent,
  }));
  console.log('page 2', JSON.stringify(second));
  // Next.js may append /download or keep the detail route; both must get a button.
  const stillSponsored = await p.evaluate(() => !!document.getElementById('fbt-apkcube'));
  console.log('document loads:', loadsAfterFirst, '->', docLoads, '(same = SPA route, no reload)');

  const spa = docLoads === loadsAfterFirst;
  const ok = spa && second.btn && second.pkg && second.url !== first.url && second.url.includes(target);
  console.log(ok ? 'PASS spa re-arm' : 'FAIL spa re-arm');
  await b.close();
  process.exit(ok ? 0 : 1);
})();
