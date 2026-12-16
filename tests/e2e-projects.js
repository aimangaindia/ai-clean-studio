// My Projects: save an image + selection, reload it from ?project=, process, save the result, see it on the Projects page, delete it.
const { chromium } = require('playwright'); const path = require('path'), url = f => 'file://' + path.resolve(__dirname, '..', f);
(async () => {
  const b = await chromium.launch(), ctx = await b.newContext({ viewport: { width: 1280, height: 900 } }), p = await ctx.newPage(); const errs = []; p.on('pageerror', e => errs.push(e.message));
  await p.goto(url('app.html')); await p.setInputFiles('#imgFile', path.resolve(__dirname, '../assets/test.png')); await p.waitForSelector('#imgEditor:not([hidden])', { timeout: 15000 });
  await p.click('#imgEditor button:has-text("Rectangle")'); const cv = await p.$('#imgEditor canvas'); await cv.scrollIntoViewIfNeeded(); const bb = await cv.boundingBox();
  await p.mouse.move(bb.x + bb.width * 0.72, bb.y + bb.height * 0.86); await p.mouse.down(); await p.mouse.move(bb.x + bb.width * 0.97, bb.y + bb.height * 0.98, { steps: 6 }); await p.mouse.up(); await p.waitForTimeout(500);
  await p.click('#imgSave'); await p.waitForTimeout(800);
  const saved = await p.evaluate(async () => (await Projects.list()).map(x => ({ id: x.id, name: x.name, w: x.width, res: x.hasResult })));
  console.log('after save', JSON.stringify(saved)); const id = saved[0] && saved[0].id;
  // reopen in a fresh page load
  await p.goto(url('app.html') + '?project=' + id); await p.waitForSelector('#imgEditor:not([hidden])', { timeout: 15000 }); await p.waitForTimeout(1500);
  const re = await p.evaluate(() => ({ file: document.querySelector('#imgInfo').textContent.slice(0, 60), sel: /Selected:\s*\d/.test(document.querySelector('#imgEditor').innerText) }));
  const selText = await p.evaluate(() => (document.querySelector('#selStats') || document.querySelector('#imgEditor')).textContent.replace(/\s+/g, ' ').slice(0, 120));
  console.log('reopened', JSON.stringify(re), selText);
  await p.check('#rights'); await p.waitForTimeout(200); await p.click('#startBtn'); await p.waitForSelector('#dlCard:not([hidden])', { timeout: 60000 });
  await p.click('#dlSave'); await p.waitForTimeout(1000);
  const after = await p.evaluate(async () => (await Projects.list()).map(x => ({ id: x.id, res: x.hasResult, verified: x.verified, size: x.size })));
  console.log('after save with result', JSON.stringify(after));
  await p.goto(url('projects.html')); await p.waitForTimeout(800); const cards = await p.locator('#pList article').count(); const txt = await p.textContent('#pList');
  console.log('cards', cards, txt.replace(/\s+/g, ' ').slice(0, 140));
  p.once('dialog', d => d.accept()); await p.click('#pList button:has-text("Delete")'); await p.waitForTimeout(800); const left = await p.locator('#pList article').count(); const empty = await p.isVisible('#pEmpty');
  const ov = await p.evaluate(() => document.documentElement.scrollWidth - innerWidth);
  const ok = saved.length === 1 && !saved[0].res && after.length === 1 && after[0].res === true && cards === 1 && left === 0 && empty && re.sel && ov <= 0;
  console.log(ok ? 'PROJECTS PASS' : 'PROJECTS FAIL', 'overflow', ov); if (!ok) process.exitCode = 1; if (errs.length) { console.log('PAGE ERRORS', errs); process.exitCode = 1; } await b.close();
})();
