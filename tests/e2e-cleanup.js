// Smart Cleanup API tests in a real browser: restore modes, versions, protected-area verification, tracking, scene cuts.
const { chromium } = require('playwright'); const path = require('path');
(async () => {
  const b = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required'] }), p = await b.newPage(); const errs = [];
  p.on('pageerror', e => errs.push(e.message)); await p.goto('file://' + path.resolve(__dirname, '../app.html'));
  const results = {}; let failed = 0; const check = (name, ok, info) => { console.log((ok ? 'ok   ' : 'FAIL ') + name + (info ? '  ' + info : '')); if (!ok) failed++; };

  /* ---------- images ---------- */
  const img = await p.evaluate(async () => {
    const W = 360, H = 240, c = document.createElement('canvas'); c.width = W; c.height = H; const x = c.getContext('2d'); const d = x.createImageData(W, H); let s = 7; const r = () => (s = (s * 1664525 + 1013904223) >>> 0) / 4294967296;
    for (let i = 0; i < W * H; i++) { const g = 90 + 70 * Math.sin((i % W) / 9) * Math.cos(Math.floor(i / W) / 11) + (r() - 0.5) * 60; d.data.set([g, g * 0.9 + 20, g * 0.7 + 40, 255], i * 4); } x.putImageData(d, 0, 0);
    x.fillStyle = '#fff'; x.font = 'bold 26px sans-serif'; x.fillText('LOGO', 250, 215);
    const file = new File([await new Promise(r => c.toBlob(r, 'image/png'))], 'tex.png'), info = await API.uploadImage(file);
    const m = document.createElement('canvas'); m.width = W; m.height = H; const mx = m.getContext('2d'); mx.fillStyle = '#000'; mx.fillRect(0, 0, W, H); mx.fillStyle = '#fff'; mx.fillRect(244, 188, 80, 36);
    const mask = await new Promise(r => m.toBlob(r)).then(bl => new Promise(rs => { const f = new FileReader(); f.onload = () => rs(String(f.result).split(',')[1]); f.readAsDataURL(bl); }));
    const run = async (extra) => { const job = await API.processImage({ media_id: info.media_id, mask_png_base64: mask, rights_confirmed: true, quality: 'standard', ...extra }); const fin = await API.pollJob(job.job_id, () => {});
      if (fin.status !== 'completed') return { status: fin.status, msg: fin.message }; const im = new Image(); im.src = API.resultUrl(job.job_id, 'png'); await im.decode(); const cc = document.createElement('canvas'); cc.width = im.width; cc.height = im.height; const cx = cc.getContext('2d'); cx.drawImage(im, 0, 0);
      const px = cx.getImageData(0, 0, im.width, im.height).data; let h = 7; for (let i = 0; i < px.length; i += 97) h = (h * 31 + px[i]) >>> 0; return { status: 'completed', hash: h, method: fin.detail.method, v: fin.detail.verification, plan: fin.detail.plan, variant: fin.detail.variant, id: job.job_id }; };
    const out = {}; for (const mode of ['precision', 'contextual', 'texture', 'camouflage']) out[mode] = await run({ mode });
    out.v2 = await run({ mode: 'contextual', variant: 2, avoid_method: out.contextual.method }); out.v3 = await run({ mode: 'contextual', variant: 3 });
    out.feather0 = await run({ mode: 'camouflage', feather_px: 0 });
    const err = async (body) => { try { await API.processImage({ media_id: info.media_id, mask_png_base64: mask, rights_confirmed: true, ...body }); return 'no error'; } catch (e) { return e.code; } };
    out.errs = { videoMode: await err({ mode: 'video' }), badMode: await err({ mode: 'sparkle' }), badVariant: await err({ variant: 4 }), badFeather: await err({ feather_px: 99 }), neural: await err({ mode: 'camouflage', camouflage: { content_aware: true } }) };
    return out; });
  for (const m of ['contextual', 'texture', 'camouflage']) check('image mode ' + m + ' completes + verified', img[m].status === 'completed' && img[m].v.ok, img[m].method + ' | ' + img[m].v.checks.map(c => c.id + ':' + c.ok).join(','));
  /* Precision uses diffusion, which smears a very noisy texture: the artefact check must say so (this is the check working, not failing) */
  check('precision on heavy texture completes and the artefact check warns', img.precision.status === 'completed' && img.precision.v.checks.find(c => c.id === 'protected').ok && !img.precision.v.checks.find(c => c.id === 'artifacts').ok && img.precision.v.flags.some(f => /smoother/.test(f)), img.precision.v.flags.join(' '));
  check('modes produce different results', new Set(['precision', 'contextual', 'texture', 'camouflage'].map(m => img[m].hash)).size >= 3);
  check('protected-pixel check really compared pixels', img.contextual.v.checks.find(c => c.id === 'protected').detail.startsWith('8') || /\d{2,3},\d{3} protected/.test(img.contextual.v.checks.find(c => c.id === 'protected').detail), img.contextual.v.checks.find(c => c.id === 'protected').detail);
  check('version 2 uses the other method', img.v2.status === 'completed' && img.v2.method.split(' ')[0] !== img.contextual.method.split(' ')[0], img.contextual.method + ' -> ' + img.v2.method);
  check('version 3 differs from version 1', img.v3.status === 'completed' && img.v3.hash !== img.contextual.hash);
  check('feather 0 gives hard edge plan', img.feather0.status === 'completed' && img.feather0.plan.camouflage.edge_blend === 'none');
  check('bad requests rejected with clear codes', img.errs.videoMode === 'invalid_mode' && img.errs.badMode === 'invalid_mode' && img.errs.badVariant === 'invalid_variant' && img.errs.badFeather === 'invalid_feather' && img.errs.neural === 'model_unavailable', JSON.stringify(img.errs));

  /* ---------- video: tracking + scene cut ---------- */
  const vid = await p.evaluate(async () => {
    const W = 320, H = 192;
    const record = async (draw, secs) => { const c = document.createElement('canvas'); c.width = W; c.height = H; const x = c.getContext('2d'), st = c.captureStream(25), rec = new MediaRecorder(st, { mimeType: 'video/webm;codecs=vp8' }), ch = [];
      rec.ondataavailable = e => e.data.size && ch.push(e.data); rec.start(100); const t0 = performance.now();
      await new Promise(res => { const f = () => { const t = (performance.now() - t0) / 1000; draw(x, t); if (t < secs) requestAnimationFrame(f); else res(); }; f(); }); rec.stop(); await new Promise(r => rec.onstop = r); return new File([new Blob(ch, { type: 'video/webm' })], 'v.webm'); };
    const bg = (x, hue) => { const g = x.createLinearGradient(0, 0, W, H); g.addColorStop(0, hue ? '#26a' : '#a62'); g.addColorStop(1, hue ? '#6a2' : '#2a6'); x.fillStyle = g; x.fillRect(0, 0, W, H); };
    /* moving checkerboard badge */
    const trackFile = await record((x, t) => { bg(x, 1); const bx = 20 + t * 70, by = 70; for (let i = 0; i < 6; i++) for (let j = 0; j < 3; j++) { x.fillStyle = (i + j) % 2 ? '#fff' : '#111'; x.fillRect(bx + i * 8, by + j * 8, 8, 8); } }, 2.2);
    const ti = await API.uploadVideo(trackFile), tr = await API.trackRegion(ti.media_id, { x: 22 / W, y: 68 / H, w: 52 / W, h: 28 / H }, 0.1);
    const first = tr.keyframes[0], last = tr.keyframes[tr.keyframes.length - 1];
    /* scene cut at ~1 s with a fixed logo */
    const cutFile = await record((x, t) => { bg(x, t < 1 ? 1 : 0); x.fillStyle = '#fff'; x.fillRect(240, 150, 60, 28); }, 2);
    const ci = await API.uploadVideo(cutFile), mc = document.createElement('canvas'); mc.width = W; mc.height = H; const mx = mc.getContext('2d'); mx.fillStyle = '#000'; mx.fillRect(0, 0, W, H); mx.fillStyle = '#fff'; mx.fillRect(236, 146, 68, 36);
    const mask = await new Promise(r => mc.toBlob(r)).then(bl => new Promise(rs => { const f = new FileReader(); f.onload = () => rs(String(f.result).split(',')[1]); f.readAsDataURL(bl); }));
    const job = await API.processVideo({ media_id: ci.media_id, mask_png_base64: mask, rights_confirmed: true, mode: 'video', quality: 'standard' }), fin = await API.pollJob(job.job_id, () => {});
    let flat; try { await API.trackRegion(ci.media_id, { x: 0.05, y: 0.05, w: 0.1, h: 0.1 }, 0.1); flat = 'tracked'; } catch (e) { flat = e.code; }
    return { n: tr.keyframes.length, lost: tr.lost, dx: (last.x - first.x) * W, dtExpected: (last.t - first.t) * 70, firstT: first.t, lastT: last.t, status: fin.status, msg: fin.message, v: fin.detail && fin.detail.verification, cuts: fin.detail && fin.detail.scene_cuts, plan: fin.detail && fin.detail.plan, flat };
  });
  check('tracker follows a moving mark', vid.n >= 6 && Math.abs(vid.dx - vid.dtExpected) < Math.max(12, 0.2 * vid.dtExpected), `${vid.n} keyframes, moved ${vid.dx.toFixed(0)}px vs expected ~${vid.dtExpected.toFixed(0)}px over ${(vid.lastT - vid.firstT).toFixed(1)}s, lost=${JSON.stringify(vid.lost)}`);
  check('flat area refused with a clear error', vid.flat === 'untrackable', vid.flat);
  check('video-mode job completes', vid.status === 'completed', vid.msg);
  check('scene cut detected near 1 s', vid.cuts && vid.cuts.length >= 1 && vid.cuts.some(c => c > 0.6 && c < 1.5), JSON.stringify(vid.cuts));
  check('video verification checklist present', vid.v && ['dimensions', 'duration', 'readable', 'continuity', 'audio'].every(id => vid.v.checks.some(c => c.id === id)), vid.v && vid.v.checks.map(c => c.id + ':' + c.ok).join(','));
  check('video plan labelled as video consistency', vid.plan && /Video Consistency/.test(vid.plan.restore_mode_label));
  if (errs.length) { console.log('PAGE ERRORS', errs); failed++; }
  console.log(failed ? 'CLEANUP API FAIL' : 'CLEANUP API PASS'); process.exitCode = failed ? 1 : 0; await b.close();
})();
