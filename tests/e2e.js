// Browser end-to-end test: node tests/e2e.js  (needs playwright + chromium). Runs real uploads, real processing, real downloads.
const { chromium } = require('playwright'); const path = require('path');
(async () => {
  const b = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required'] });
  const p = await b.newPage({ viewport: { width: 1280, height: 900 }, acceptDownloads: true });
  const errs = []; p.on('pageerror', e => errs.push(e.message)); p.on('requestfailed', r => errs.push('reqfail ' + r.url()));
  await p.goto('file://' + path.resolve(__dirname, '../app.html')); await p.waitForSelector('#capStatus li', { state: 'attached' });
  const r = await p.evaluate(async () => {
    const W = 480, H = 300, c = document.createElement('canvas'); c.width = W; c.height = H; const x = c.getContext('2d');
    const g = x.createLinearGradient(0, 0, W, H); g.addColorStop(0, '#2a6'); g.addColorStop(1, '#a3c'); x.fillStyle = g; x.fillRect(0, 0, W, H);
    const clean = x.getImageData(0, 0, W, H);
    x.fillStyle = '#fff'; x.font = 'bold 28px sans-serif'; x.fillText('LOGO', 360, 270); const dirtyRaw = x.getImageData(0, 0, W, H);
    const file = new File([await new Promise(r => c.toBlob(r, 'image/png'))], 'test.png', { type: 'image/png' });
    const info = await API.uploadImage(file);
    const m = document.createElement('canvas'); m.width = W; m.height = H; const mx = m.getContext('2d'); mx.fillStyle = '#000'; mx.fillRect(0, 0, W, H); mx.fillStyle = '#fff'; mx.fillRect(350, 240, 100, 45);
    const b64 = (await new Promise(r => m.toBlob(r, 'image/png')).then(bl => new Promise(rs => { const f = new FileReader(); f.onload = () => rs(String(f.result).split(',')[1]); f.readAsDataURL(bl); })));
    let noRights; try { await API.processImage({ media_id: info.media_id, mask_png_base64: b64 }); } catch (e) { noRights = e.code; }
    const job = await API.processImage({ media_id: info.media_id, mask_png_base64: b64, rights_confirmed: true, quality: 'standard', mode: 'camouflage', camouflage: { color_match: true, texture_match: true, edge_blend: 'feather' } });
    const fin = await API.pollJob(job.job_id, () => {}); let neural; try { await API.processImage({ media_id: info.media_id, mask_png_base64: b64, rights_confirmed: true, mode: 'camouflage', camouflage: { ai_background: true } }); } catch (e) { neural = e.code; }
    const img = new Image(); img.src = API.resultUrl(job.job_id, 'png'); await img.decode(); const rc = document.createElement('canvas'); rc.width = img.width; rc.height = img.height; const rx = rc.getContext('2d'); rx.drawImage(img, 0, 0);
    const out = rx.getImageData(0, 0, W, H); let errIn = 0, nIn = 0, errBefore = 0, outside = 0;
    const dirty = dirtyRaw;
    for (let y = 0; y < H; y++) for (let xx = 0; xx < W; xx++) { const i = (y * W + xx) * 4, inside = xx >= 350 && xx < 450 && y >= 240 && y < 285;
      if (inside) { nIn++; for (let k = 0; k < 3; k++) { errIn += Math.abs(out.data[i + k] - clean.data[i + k]); errBefore += Math.abs(dirty.data[i + k] - clean.data[i + k]); } }
      else if (xx < 280 || y < 180) for (let k = 0; k < 3; k++) outside += Math.abs(out.data[i + k] - dirty.data[i + k]); }
    return { noRights, neural, status: fin.status, msg: fin.message, dims: [img.width, img.height], meanErr: errIn / nIn / 3, meanErrBefore: errBefore / nIn / 3, farOutsideDiff: outside, method: fin.detail && fin.detail.method };
  });
  console.log(JSON.stringify(r));
  const ok = r.noRights === 'authorization_required' && r.neural === 'model_unavailable' && r.status === 'completed' && r.meanErr < r.meanErrBefore / 3 && r.farOutsideDiff === 0 && r.dims[0] === 480;
  console.log(ok ? 'IMAGE FLOW PASS' : 'IMAGE FLOW FAIL'); if (!ok) process.exitCode = 1;
  if (errs.length) { console.log('PAGE ERRORS', errs); process.exitCode = 1; }
  await b.close();
})();
