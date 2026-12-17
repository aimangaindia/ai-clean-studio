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
  // --- move / resize / AI cut-out (mock model) / find text (mock OCR) / more exports
  await p.evaluate(() => { window.__samProvider = (x, y, w, h) => { const m = new Uint8Array(w * h); for (let yy = 0; yy < h; yy++) for (let xx = 0; xx < w; xx++) if ((xx - x) ** 2 + (yy - y) ** 2 < 30 * 30) m[yy * w + xx] = 1; return m; };
    window.__ocrProvider = async () => [{ text: 'HELLO', bbox: { x0: 305, y0: 128, x1: 410, y1: 152 } }]; });
  await p.click('#lyText'); await p.waitForTimeout(2500); const textLayer = await p.evaluate(() => window.__ly.res.layers.some(l => l.name.startsWith('Text: HELLO')));
  const nBefore = await p.locator('#lyList li.ly-row:not(.ly-bg)').count(); await p.click('#lyAi'); const cv = await p.$('#lyCanvas'); const bb = await cv.boundingBox(); await p.mouse.click(bb.x + bb.width * 0.5, bb.y + bb.height * 0.2); await p.waitForTimeout(2500); await p.click('#lyAi');
  const aiLayer = await p.evaluate(() => window.__ly.res.layers.some(l => l.name.startsWith('AI cut-out')));
  // drag the selected layer on the preview
  const dx0 = await p.evaluate(() => { const l = window.__ly.res.layers[window.__ly.sel]; return l.dx; }); await p.mouse.move(bb.x + bb.width * 0.5, bb.y + bb.height * 0.5); await p.mouse.down(); await p.mouse.move(bb.x + bb.width * 0.6, bb.y + bb.height * 0.5, { steps: 5 }); await p.mouse.up();
  const dx1 = await p.evaluate(() => window.__ly.res.layers[window.__ly.sel].dx); await p.fill('#lyScale', '150').catch(() => {}); await p.evaluate(() => { const e = document.querySelector('#lyScale'); e.value = 150; e.oninput(); }); const sc = await p.evaluate(() => window.__ly.res.layers[window.__ly.sel].scale);
  const nAll = await p.evaluate(() => window.__ly.res.layers.length + 1); const merged = await p.evaluate(() => { const S = window.__ly; return null; });
  const psd = await dl('#lyPsd'), pdf = await dl('#lyPdf'), svg = await dl('#lySvg'), ora3 = await dl('#lyOra'); fs.renameSync(psd, dir + '/p.psd'); fs.renameSync(pdf, dir + '/p.pdf'); fs.renameSync(ora3, dir + '/p.ora');
  const pageMerged = await p.evaluate(() => { const c = document.createElement('canvas'); const S = window.__ly; return null; });
  // merged pixels of the current state: ask the page's own composite
  const mergedB64 = await p.evaluate(async () => { const LY = makeLayers(makeEngine()), S = window.__ly, out = LY.composite(S.res.bg, S.res.layers, S.w, S.h); let s = ''; for (let i = 0; i < out.length; i += 0x8000) s += String.fromCharCode.apply(null, out.subarray(i, i + 0x8000)); return btoa(s); });
  fs.writeFileSync(dir + '/merged.rgba', Buffer.from(mergedB64, 'base64'));
  const r3 = cp.spawnSync('python3', ['-I', path.resolve(__dirname, 'layers_check3.py'), dir, '480', '320', String(nAll)], { encoding: 'utf8' }); console.log((r3.stdout + r3.stderr).trim());
  const svgText = fs.readFileSync(svg, 'utf8'); const p2 = await ctx.newPage(); await p2.setContent('<img id=i style="display:block">'); const svgOk = await p2.evaluate(async (t) => { const im = document.getElementById('i'); im.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(t); await im.decode(); const c = document.createElement('canvas'); c.width = im.naturalWidth; c.height = im.naturalHeight; c.getContext('2d').drawImage(im, 0, 0); const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data; return { w: c.width, h: c.height, nonEmpty: d[3] === 255, groups: (t.match(/<g id=/g) || []).length }; }, svgText);
  console.log({ textLayer, aiLayer, dx0, dx1, sc, svgOk });
  const jsonF = await dl('#lyJson'); const man = JSON.parse(fs.readFileSync(jsonF, 'utf8')); const manOk = man.layers.length === nAll && man.layers[0].type === 'background' && man.layers.some(x => x.type === 'text' && x.text === 'HELLO');
  const nb4 = await p.evaluate(() => window.__ly.res.layers.length); await p.evaluate(() => { const S = window.__ly; S.sel = S.res.layers.reduce((b, l, i, a) => l.area > a[b].area ? i : b, 0); }); await p.evaluate(() => document.querySelector('#lySplit').click()); await p.waitForTimeout(2000); const afterSplit = await p.evaluate(() => window.__ly.res.layers.length);
  console.log({ manOk, nb4, afterSplit });
  const ok2 = manOk && afterSplit >= nb4 && textLayer && aiLayer && dx1 > dx0 + 5 && sc === 1.5 && r3.status === 0 && svgOk.w === 480 && svgOk.nonEmpty && svgOk.groups === nAll;
  const ok = ok2 && n >= 3 && /recomposite exact/.test(r.stdout) && r.status === 0 && n2 === n - 1 && hidden >= 1 && before.join() !== after.join();
  console.log({ n, n2, hidden, reordered: before.join() !== after.join() }); console.log(ok ? 'LAYERS PASS' : 'LAYERS FAIL'); if (!ok) process.exitCode = 1; if (errs.length) { console.log('PAGE ERRORS', errs); process.exitCode = 1; } await b.close();
})();
