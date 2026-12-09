// Video end-to-end: records a synthetic clip with a fixed logo, restores it, checks the output decodes and the logo area changed.
const { chromium } = require('playwright'); const path = require('path');
(async () => {
  const b = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required'] }), p = await b.newPage();
  const errs = []; p.on('pageerror', e => errs.push(e.message)); await p.goto('file://' + path.resolve(__dirname, '../index.html'));
  const r = await p.evaluate(async () => {
    const W = 320, H = 192, c = document.createElement('canvas'); c.width = W; c.height = H; const x = c.getContext('2d'), st = c.captureStream(25), rec = new MediaRecorder(st, { mimeType: 'video/webm;codecs=vp8' }), ch = [];
    rec.ondataavailable = e => e.data.size && ch.push(e.data); rec.start(100); const t0 = performance.now();
    await new Promise(res => { const draw = () => { const t = (performance.now() - t0) / 1000; const g = x.createLinearGradient(0, 0, W, H); g.addColorStop(0, '#26a'); g.addColorStop(1, '#a63'); x.fillStyle = g; x.fillRect(0, 0, W, H);
      x.fillStyle = '#fff'; x.fillRect(240, 150, 60, 28); x.fillStyle = '#000'; x.fillRect(20 + t * 40, 60, 20, 20); if (t < 2) requestAnimationFrame(draw); else res(); }; draw(); });
    rec.stop(); await new Promise(r => rec.onstop = r);
    const file = new File([new Blob(ch, { type: 'video/webm' })], 'clip.webm'); const info = await API.uploadVideo(file);
    const m = document.createElement('canvas'); m.width = W; m.height = H; const mx = m.getContext('2d'); mx.fillStyle = '#000'; mx.fillRect(0, 0, W, H); mx.fillStyle = '#fff'; mx.fillRect(236, 146, 68, 36);
    const b64 = await new Promise(r => m.toBlob(r, 'image/png')).then(bl => new Promise(rs => { const f = new FileReader(); f.onload = () => rs(String(f.result).split(',')[1]); f.readAsDataURL(bl); }));
    const job = await API.processVideo({ media_id: info.media_id, mask_png_base64: b64, rights_confirmed: true, quality: 'standard', mode: 'restoration' });
    let last = ''; const fin = await API.pollJob(job.job_id, s => { last = s.status; });
    if (fin.status !== 'completed') return { status: fin.status, msg: fin.message, error: fin.error };
    const v = document.createElement('video'); v.muted = true; v.src = API.resultUrl(job.job_id); await new Promise((res, rej) => { v.onloadeddata = res; v.onerror = () => rej(new Error('result not decodable')); });
    v.currentTime = 1; await new Promise(r => v.onseeked = r); const rc = document.createElement('canvas'); rc.width = W; rc.height = H; const rx = rc.getContext('2d'); rx.drawImage(v, 0, 0, W, H);
    const px = rx.getImageData(270, 164, 1, 1).data; const dl = await API.download(job.job_id, fin.detail.output_format, 'r.' + fin.detail.output_format);
    return { status: fin.status, w: v.videoWidth, h: v.videoHeight, fmt: fin.detail.output_format, logoPixel: Array.from(px), frames: fin.detail.frames_restored, dl, info: { fps: info.fps, dur: info.duration, w: info.width } };
  });
  console.log(JSON.stringify(r)); const ok = r.status === 'completed' && r.w === 320 && r.logoPixel[0] < 200 && r.dl > 2000; console.log(ok ? 'VIDEO FLOW PASS' : 'VIDEO FLOW FAIL');
  if (!ok) process.exitCode = 1; if (errs.length) { console.log('PAGE ERRORS', errs); process.exitCode = 1; } await b.close();
})();
