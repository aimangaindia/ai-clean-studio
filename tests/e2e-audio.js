// Audio preservation: a clip with a 440 Hz tone goes through restoration; ffprobe/volumedetect check the OUTPUT really has audio with the tone.
const { chromium } = require('playwright'); const path = require('path'), fs = require('fs'), cp = require('child_process');
(async () => {
  const b = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required'] }), p = await b.newPage();
  const errs = []; p.on('pageerror', e => errs.push(e.message)); await p.goto('file://' + path.resolve(__dirname, '../app.html'));
  const src = fs.readFileSync(path.resolve(__dirname, '../assets/audio-test.webm')).toString('base64');
  const r = await p.evaluate(async (b64) => {
    const bin = Uint8Array.from(atob(b64), c => c.charCodeAt(0)); const info = await API.uploadVideo(new File([bin], 'tone.webm', { type: 'video/webm' }));
    const m = document.createElement('canvas'); m.width = info.width; m.height = info.height; const mx = m.getContext('2d'); mx.fillStyle = '#000'; mx.fillRect(0, 0, m.width, m.height); mx.fillStyle = '#fff'; mx.fillRect(230, 140, 70, 40);
    const mb = await new Promise(r => m.toBlob(r, 'image/png')).then(bl => new Promise(rs => { const f = new FileReader(); f.onload = () => rs(String(f.result).split(',')[1]); f.readAsDataURL(bl); }));
    const job = await API.processVideo({ media_id: info.media_id, mask_png_base64: mb, rights_confirmed: true, quality: 'standard', mode: 'video' });
    const fin = await API.pollJob(job.job_id, () => {}); if (fin.status !== 'completed') return { status: fin.status, msg: fin.message };
    const blob = await (await fetch(API.resultUrl(job.job_id))).blob(); const out = await new Promise(rs => { const f = new FileReader(); f.onload = () => rs(String(f.result).split(',')[1]); f.readAsDataURL(blob); });
    return { status: fin.status, d: fin.detail, ver: fin.detail.verification, out, inAudio: info.has_audio };
  }, src);
  if (r.status !== 'completed') { console.log('FAIL', r); process.exit(1); }
  const f = path.resolve(__dirname, '../assets/.audio-out.webm'); fs.writeFileSync(f, Buffer.from(r.out, 'base64'));
  const streams = cp.execSync(`ffprobe -v error -show_entries stream=codec_type -of csv=p=0 ${f}`).toString().trim().split('\n');
  const vol = cp.spawnSync('ffmpeg', ['-i', f, '-vn', '-af', 'volumedetect', '-f', 'null', '-'], { encoding: 'utf8' }).stderr;
  const mean = parseFloat((vol.match(/mean_volume: (-?[\d.]+) dB/) || [])[1]);
  const adur = parseFloat(cp.execSync(`ffprobe -v error -select_streams a -show_entries stream=duration -of csv=p=0 ${f}`).toString()) || null;
  console.log(JSON.stringify({ inputHadAudio: r.inAudio, outStreams: streams, meanVolumeDb: mean, audioDur: adur, appSays: r.d.audio_preserved, audioCheck: r.ver.checks.find(c => c.id === 'audio') }));
  fs.unlinkSync(f);
  const ok = streams.includes('audio') && mean > -40 && r.d.audio_preserved === true;
  console.log(ok ? 'AUDIO PASS' : 'AUDIO FAIL'); if (!ok) process.exitCode = 1; if (errs.length) { console.log('PAGE ERRORS', errs); process.exitCode = 1; } await b.close();
})();
