// Magic Layers in a real browser: upload, split, hide/reorder/make-background, export ORA + ZIP, then validate the downloaded files with Python.
const { chromium } = require('playwright'); const path = require('path'), fs = require('fs'), cp = require('child_process'), os = require('os');
(async () => {
  const b = await chromium.launch(), ctx = await b.newContext({ acceptDownloads: true, viewport: { width: 1280, height: 900 } }), p = await ctx.newPage(); const errs = []; p.on('pageerror', e => errs.push(e.message));
  await p.goto('file://' + path.resolve(__dirname, '../layers.html')); const img = path.resolve(__dirname, '../assets/layers-test.png'); await p.setInputFiles('#lyFile', img); await p.waitForSelector('#lyWork:not([hidden])');
  await p.click('#lyColors', { position: { x: 5, y: 5 } }).catch(() => {}); await p.evaluate(() => { const c = document.querySelector('#lyColors'); c.value = 5; c.oninput(); });
  await p.click('#lyGo'); await p.waitForSelector('#lyExport:not([hidden])', { timeout: 60000 }); await p.waitForTimeout(300);
  const n = await p.locator('#lyList li.ly-row:not(.ly-bg)').count(); console.log('layers', n, '|', await p.textContent('#lyNote'));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lyb-')), dl = async sel => { const [d] = await Promise.all([p.waitForEvent('download'), p.click(sel)]); const f = path.join(dir, d.suggestedFilename()); await d.saveAs(f); return f; };
  const ora = await dl('#lyOra'), zip = await dl('#lyZip'); fs.renameSync(ora, dir + '/out.ora'); fs.renameSync(zip, dir + '/out.zip');
  const px = cp.execFileSync('python3', ['-I', '-c', 'import sys;from PIL import Image;im=Image.open(sys.argv[1]).convert("RGBA");sys.stdout.buffer.write(im.tobytes())', img]); fs.writeFileSync(dir + '/orig.rgba', px);
  const r = cp.spawnSync('python3', ['-I', path.resolve(__dirname, 'layers_check.py'), dir, '480', '320', String(n)], { encoding: 'utf8' }); console.log((r.stdout + r.stderr).trim());
  // edit: hide the top layer, move another, make one background; export again and inspect stack.xml
  await p.locator('#lyList li.ly-row:not(.ly-bg) input[type=checkbox]').first().uncheck();
  const before = await p.evaluate(() => window.__ly.res.layers.map(l => l.name)); await p.locator('#lyList li.ly-row:not(.ly-bg) button:has-text("▼")').first().click(); const after = await p.evaluate(() => window.__ly.res.layers.map(l => l.name));
  await p.locator('#lyList li.ly-row:not(.ly-bg) button:has-text("Make background")').last().click(); await p.waitForTimeout(1500); const n2 = await p.locator('#lyList li.ly-row:not(.ly-bg)').count();
  const ora2 = await dl('#lyOra'); const xml = cp.execFileSync('python3', ['-I', '-c', 'import sys,zipfile;print(zipfile.ZipFile(sys.argv[1]).read("stack.xml").decode())', ora2]).toString();
  const hidden = (xml.match(/visibility="hidden"/g) || []).length;
  const ok = n >= 3 && /recomposite exact/.test(r.stdout) && r.status === 0 && n2 === n - 1 && hidden >= 1 && before.join() !== after.join();
  console.log({ n, n2, hidden, reordered: before.join() !== after.join() }); console.log(ok ? 'LAYERS PASS' : 'LAYERS FAIL'); if (!ok) process.exitCode = 1; if (errs.length) { console.log('PAGE ERRORS', errs); process.exitCode = 1; } await b.close();
})();
