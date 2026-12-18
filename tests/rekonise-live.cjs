// Live proof for rekonise-instant-unlock on real public links with 1 and 2 steps.
const { chromium } = require('playwright-core');
const fs = require('fs'), path = require('path');
const SRC = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'rekonise-instant-unlock.user.js'), 'utf8');

const SLUGS = ['token-generator-ecsrj', 'token-gen-p1hck'];

(async () => {
  const b = await chromium.launch({ executablePath: process.env.CHROME_PATH || '/opt/data/bin/chromium', args: ['--no-sandbox'] });
  const ctx = await b.newContext({ userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36' });
  let fails = 0;
  const rec = (k, ok, d) => { if (!ok) fails++; console.log((ok ? 'PASS ' : 'FAIL ') + k + (d ? ' — ' + d : '')); };

  for (const slug of SLUGS) {
    const p = await ctx.newPage();
    const opens = [];
    p.on('popup', (pop) => opens.push(pop.url()));
    await p.addInitScript(SRC.replace('debug: false', 'debug: true'));
    const t0 = Date.now();
    await p.goto('https://rekonise.com/' + slug, { waitUntil: 'domcontentloaded', timeout: 60000 });
    console.log('\n--- ' + slug + ' loaded in ' + (Date.now() - t0) + 'ms');

    // wait for the script to reach done (its own timer decides when)
    let st = null;
    for (let i = 0; i < 60; i++) {
      st = await p.evaluate(() => (window.__rk_state ? {
        phase: window.__rk_state.phase, slug: window.__rk_state.slug,
        steps: (window.__rk_state.actions || []).length,
        hasToken: !!window.__rk_state.token, result: window.__rk_state.result,
        error: window.__rk_state.error,
      } : null));
      if (st && (st.phase === 'done' || st.phase === 'error')) break;
      await p.waitForTimeout(1000);
    }
    const secs = ((Date.now() - t0) / 1000).toFixed(1);
    console.log('state:', JSON.stringify(st), 'after', secs + 's');

    rec(slug + ': read the link', !!st && !!st.hasToken && st.slug === slug, 'slug=' + (st && st.slug));
    rec(slug + ': unlocked', !!st && st.phase === 'done', 'phase=' + (st && st.phase) + ' err=' + (st && st.error));
    rec(slug + ': got a destination', !!st && !!st.result && !!st.result.value,
        st && st.result ? st.result.kind + ' ' + String(st.result.value).slice(0, 50) : 'none');
    rec(slug + ': no social action taken', opens.length === 0, 'popups=' + JSON.stringify(opens));
    const bar = await p.evaluate(() => { const b = document.getElementById('rk-unlock-bar'); return b ? b.textContent.slice(0, 80) : null; });
    rec(slug + ': UI bar reports success', !!bar && /Unlocked/i.test(bar), JSON.stringify(bar));
    await p.close();
  }
  await b.close();
  console.log('\n' + (fails ? fails + ' FAILED' : 'all passed'));
  process.exit(fails ? 1 : 0);
})();
