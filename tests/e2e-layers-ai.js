// AI cut-out wiring. The real model needs internet (not available here), so: (1) a stand-in mask provider proves click -> new layer -> background rebuild;
// (2) with no provider the model download fails and the page reports it and keeps working. This does NOT prove the real SlimSAM model works.
const { chromium } = require('playwright'); const path = require('path');
(async () => {
  const b = await chromium.launch(), p = await b.newPage({ viewport: { width: 1280, height: 900 } }); const errs = []; p.on('pageerror', e => errs.push(e.message));
  await p.goto('file://' + path.resolve(__dirname, '../layers.html')); await p.setInputFiles('#lyFile', path.resolve(__dirname, '../assets/layers-test.png')); await p.waitForSelector('#lyWork:not([hidden])');
  await p.click('#lyGo'); await p.waitForSelector('#lyExport:not([hidden])', { timeout: 60000 }); const n0 = await p.locator('#lyList li.ly-row:not(.ly-bg)').count();
  // (2) offline failure first
  await p.click('#lyAi'); await p.click('#lyCanvas', { position: { x: 200, y: 120 } }); await p.waitForFunction(() => /could not be loaded/.test(document.querySelector('#lyToast').textContent), null, { timeout: 40000 });
  const n1 = await p.locator('#lyList li.ly-row:not(.ly-bg)').count(); const usable = await p.evaluate(() => !document.querySelector('#lyGo').disabled);
  // (1) stand-in provider: a 40x30 rectangle in the cream background area (top-left)
  await p.evaluate(() => { window.__samProvider = async (x, y, w, h) => { const m = new Uint8Array(w * h); for (let yy = 20; yy < 50; yy++) for (let xx = 20; xx < 60; xx++) m[yy * w + xx] = 1; return m; }; });
  await p.click('#lyCanvas', { position: { x: 10, y: 10 } }); await p.waitForFunction(() => /cut out/.test(document.querySelector('#lyToast').textContent), null, { timeout: 30000 }); await p.waitForTimeout(500);
  const names = await p.$$eval('#lyList li.ly-row:not(.ly-bg) input[type=text]', e => e.map(x => x.value)); const area = await p.evaluate(() => window.__ly.res.layers.find(l => /AI cut-out/.test(l.name)).area);
  const ok = n1 === n0 && usable && names.includes('AI cut-out 1') && area >= 1200 && area <= 1600; console.log({ n0, n1, usable, names, area }); console.log(ok ? 'AI WIRING PASS (model itself untested)' : 'AI WIRING FAIL'); if (!ok) process.exitCode = 1; if (errs.length) { console.log('PAGE ERRORS', errs); process.exitCode = 1; } await b.close();
})();
