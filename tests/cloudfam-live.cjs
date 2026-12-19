// Live proof for the CloudFam preload gate: an adblocked browser is put on the
// CLEAN state instead of the adblock wall, and the page takes its own next step.
const { chromium } = require('playwright-core');
const fs = require('fs'), path = require('path');
const SRC = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'filehost-bypass-toolkit.user.js'), 'utf8');
const URL = 'https://cloudfam.io/preload.php?slug=f98ed4c33672&token=d1669e53ad48e4b5d31a76dedd204d0a';
const BLOCK = /(googlesyndication|doubleclick|googletagservices|amazon-adsystem|googleadservices|magsrv|exoclick|propellerads|hilltopads|popads|adskeeper|mgid|taboola|outbrain|criteo|revcontent|infolinks|media\.net|popcash|bidvertiser|monetag|highratecpm|llvpn|byebye\.pro|adcash|antiadblockcore\.com|gstatic\.com\/generate_204)/;

function cosmetic() { // what a filter list does to bait nodes
  const BAIT = /(^|\s)(adsbox|ad-zone|ad-placement|adsbygoogle|ad_box|sponsor-banner|ad-container|sponsored-post|native-ad|leaderboard-ad|sidebar-ad|text-ad|popunder|cf-ad-box)-\S*|^google_ad$/i;
  new MutationObserver(ms => { for (const m of ms) for (const n of m.addedNodes) {
    if (n.nodeType !== 1) continue;
    const c = (n.className && n.className.toString()) || '';
    if (BAIT.test(c) || BAIT.test(n.id || '')) n.style.cssText = 'display:none!important';
  }}).observe(document.documentElement, { childList: true, subtree: true });
}

(async () => {
  const b = await chromium.launch({ executablePath: process.env.CHROME_PATH || '/opt/data/bin/chromium', args: ['--no-sandbox'] });
  const ctx = await b.newContext({ userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36' });
  await ctx.route('**/*', r => (BLOCK.test(r.request().url()) ? r.abort('blockedbyclient') : r.continue()));
  let fails = 0;
  const rec = (k, ok, d) => { if (!ok) fails++; console.log((ok ? 'PASS ' : 'FAIL ') + k + (d ? ' — ' + d : '')); };

  // baseline: same browser, no script -> must show the wall
  {
    const p = await ctx.newPage();
    await p.addInitScript(cosmetic);
    await p.goto(URL, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await p.waitForTimeout(13000);
    const s = await p.evaluate(() => ({ blocked: !document.getElementById('state-blocked')?.classList.contains('hidden') }));
    rec('baseline: adblocker is detected (control)', s.blocked === true, 'blocked=' + s.blocked);
    await p.close();
  }

  // with the toolkit
  {
    const p = await ctx.newPage();
    const nav = [];
    p.on('framenavigated', f => { if (f === p.mainFrame()) nav.push(f.url()); });
    await p.addInitScript(cosmetic);
    await p.addInitScript(SRC);
    await p.goto(URL, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await p.waitForTimeout(14000);
    const s = await p.evaluate(() => ({
      blocked: !document.getElementById('state-blocked')?.classList.contains('hidden'),
      clean: !document.getElementById('state-clean')?.classList.contains('hidden'),
      provider: (window.fbt?.active || []).map(x => x.id),
    }));
    const moved = nav.length > 1;
    rec('cloudfam provider is active', s.provider.includes('cloudfam'), s.provider.join(','));
    // The walk happens fast, so by 14s the page may already have left the gate.
    // Either outcome is a win: still on the gate and clean, or already moved on.
    rec('adblock wall is gone', s.blocked === false, 'blocked=' + s.blocked);
    rec('page reached its own clean path', s.clean === true || moved,
        moved ? 'already navigated past the gate' : 'clean=' + s.clean);
    rec('page took its own next step', moved, 'navigations=' + nav.length);
    await p.close();
  }
  await b.close();
  console.log('\n' + (fails ? fails + ' FAILED' : 'all passed'));
  process.exit(fails ? 1 : 0);
})();
