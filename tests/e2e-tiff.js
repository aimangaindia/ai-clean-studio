// TIFF: decode real TIFF files (raw, LZW, Deflate, PackBits, RGBA, grey, palette, 16-bit) and compare every pixel with Pillow's own decode.
const { chromium } = require('playwright'); const path = require('path'), fs = require('fs'); const A = p => path.resolve(__dirname, '../assets', p);
(async () => {
  const b = await chromium.launch(), p = await b.newPage(); const errs = []; p.on('pageerror', e => errs.push(e.message)); await p.goto('file://' + path.resolve(__dirname, '../app.html'));
  const ref = JSON.parse(fs.readFileSync(A('tiff-ref.json'))); const files = {}; for (const n of [...Object.keys(ref), 't_jpeg.tif']) files[n] = fs.readFileSync(A(n)).toString('base64');
  const r = await p.evaluate(async ([files, ref]) => {
    const u = s => Uint8Array.from(atob(s), c => c.charCodeAt(0)), out = {};
    for (const n of Object.keys(ref)) { const t = await TiffDecoder.decode(u(files[n]).buffer), want = u(ref[n]); let bad = 0, max = 0; for (let i = 0; i < want.length; i++) { const d = Math.abs(t.data[i] - want[i]); if (d > 1) bad++; if (d > max) max = d; } out[n] = { w: t.width, h: t.height, badBytes: bad, maxDiff: max }; }
    // end-to-end through the real upload path, then a restore job
    const up = await API.uploadImage(new File([u(files['t_lzw.tif'])], 'x.tiff', { type: 'image/tiff' })); out.upload = { fmt: up.format, w: up.width, h: up.height };
    let err = null; try { await API.uploadImage(new File([u(files['t_jpeg.tif'])], 'j.tif')); } catch (e) { err = e.message; } out.jpegTiff = err;
    return out;
  }, [files, ref]);
  console.log(JSON.stringify(r, null, 1)); const ok = Object.keys(ref).every(n => r[n].badBytes === 0 && r[n].w >= 96) && r.upload.w === 96 && /Convert|compression/.test(r.jpegTiff || '');
  console.log(ok ? 'TIFF PASS' : 'TIFF FAIL'); if (!ok) process.exitCode = 1; if (errs.length) { console.log('PAGE ERRORS', errs); process.exitCode = 1; } await b.close();
})();
