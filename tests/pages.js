// Static pages: no JS errors, no horizontal overflow on phone width, every local link/anchor resolves, mobile menu opens.
const { chromium } = require('playwright'); const path = require('path'), fs = require('fs');
(async () => {
  const b = await chromium.launch(); let bad = 0; const root = path.resolve(__dirname, '..');
  for (const pg of ['index.html', 'about.html', 'app.html', 'projects.html', 'layers.html']) for (const w of [375, 1280]) {
    const p = await b.newPage({ viewport: { width: w, height: 800 } }), errs = []; p.on('pageerror', e => errs.push(e.message)); p.on('console', m => m.type() === 'error' && errs.push(m.text()));
    await p.goto('file://' + path.join(root, pg)); await p.waitForTimeout(400);
    const o = await p.evaluate(() => document.documentElement.scrollWidth - innerWidth);
    const links = await p.$$eval('a[href]', as => as.map(a => a.getAttribute('href')).filter(h => !/^(https?:|mailto:)/.test(h)));
    const missing = []; for (const l of new Set(links)) { const [f, hash] = l.split('#'); const file = f || pg; if (!fs.existsSync(path.join(root, file))) { missing.push(l); continue; }
      if (hash) { const html = fs.readFileSync(path.join(root, file), 'utf8'); if (!html.includes(`id="${hash}"`)) missing.push(l); } }
    if (w === 375) { await p.click('#navToggle'); const open = await p.isVisible('#navLinks a >> nth=1'); if (!open) missing.push('mobile menu did not open'); }
    console.log(pg, w, 'overflow', o, 'errors', errs.length, 'broken', missing.join(',') || '-'); if (o > 1 || errs.length || missing.length) { bad++; if (errs.length) console.log(errs); }
    await p.close();
  }
  await b.close(); console.log(bad ? 'PAGES FAIL' : 'PAGES PASS'); process.exitCode = bad ? 1 : 0;
})();
