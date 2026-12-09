// UI test: real clicks — upload, auto-detect, rectangle select, start, compare, download; then mobile overflow.
const { chromium } = require('playwright'); const path = require('path');
(async () => {
  const b = await chromium.launch(), p = await b.newPage({ viewport: { width: 1280, height: 1000 }, acceptDownloads: true }); const errs = [];
  p.on('pageerror', e => errs.push(e.message)); p.on('console', m => m.type() === 'error' && errs.push(m.text()));
  await p.goto('file://' + path.resolve(__dirname, '../app.html')); await p.waitForSelector('#capStatus li', { state: 'attached' });
  await p.setInputFiles('#imgFile', path.resolve(__dirname, '../assets/test.png')); await p.waitForSelector('#imgEditor:not([hidden])', { timeout: 15000 });
  await p.click('#imgDetect'); await p.waitForTimeout(1500); console.log('cands:', await p.locator('#imgCands').innerText().then(t => t.slice(0, 80).replace(/\n/g, ' | ')));
  console.log('tools:', await p.$$eval('#imgEditor button', bs => bs.map(x => x.textContent.trim()).filter(Boolean).slice(0, 14).join(',')));
  await p.click('#imgEditor button:has-text("Rectangle")');
  const cv = p.locator('#imgEditor canvas.over'); await cv.scrollIntoViewIfNeeded(); await p.waitForTimeout(1200); const bb = await cv.boundingBox();
  await p.mouse.move(bb.x + bb.width * 0.72, bb.y + bb.height * 0.86); await p.mouse.down(); await p.mouse.move(bb.x + bb.width * 0.97, bb.y + bb.height * 0.98, { steps: 6 }); await p.mouse.up(); await p.waitForTimeout(500);
  console.log('selection:', await p.locator('#imgEditor').innerText().then(t => (t.match(/Selected:[^.]*\./) || ['none'])[0]));
  console.log('hint1:', await p.textContent('#startHint')); await p.check('#rights'); await p.waitForTimeout(200); await p.click('#startBtn');
  await p.waitForSelector('#cmpPanel:not([hidden])', { timeout: 60000 }); await p.waitForTimeout(600);
  console.log('stepper:', await p.$$eval('#stepper li', l => l.map(x => x.className || '-').join(',')), '| result visible:', await p.isVisible('#dlCard'), '| dl in view:', await p.evaluate(() => { const r = document.querySelector('#dlFormats button').getBoundingClientRect(); return r.top >= 0 && r.bottom <= innerHeight; })); console.log('badge:', await p.textContent('#statusBadge'));
  const [dl] = await Promise.all([p.waitForEvent('download', { timeout: 15000 }), p.click('#dlFormats button:has-text("PNG")')]);
  const f = await dl.path(); console.log('download:', dl.suggestedFilename(), require('fs').statSync(f).size, 'bytes');
  for (const w of [375, 768]) { await p.setViewportSize({ width: w, height: 800 }); await p.waitForTimeout(300); const o = await p.evaluate(() => document.documentElement.scrollWidth - window.innerWidth); console.log('overflow@' + w, o); if (o > 1) process.exitCode = 1; }
  await b.close(); if (errs.length) { console.log('ERRORS', errs); process.exitCode = 1; }
})();
