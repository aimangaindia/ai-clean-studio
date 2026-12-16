/* api.js — the "server" of the browser edition. It exposes the same functions the UI expects (upload, detect, process,
   job status, results, downloads) but everything runs locally: nothing is uploaded, no keys, no network.
   Needs engine.js (loaded first). Heavy image work runs in a Web Worker; video is processed in two passes
   (restore frames by seeking, then record them in real time with MediaRecorder so the audio can be kept). */
(function () {
  'use strict';

  class ApiError extends Error {
    constructor(message, code, status, recoverable) { super(message); this.name = 'ApiError'; this.code = code || 'error'; this.status = status || 0; this.recoverable = !!recoverable; }
  }
  const CANCEL = { cancelled: true };
  const E = makeEngine(); // main-thread instance (video frames, and fallback if Workers are unavailable)
  const LIMITS = { max_image_mb: 40, max_video_mb: 500, max_image_megapixels: 50, max_video_seconds: 180, max_mask_coverage: 0.5, job_timeout_seconds: 1800 };
  const CRF = { standard: 23, high: 20, maximum: 17 };
  const hex = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, '0')).join('');
  const sleep = (ms) => new Promise(r => setTimeout(r, ms));
  const media = new Map(), jobs = new Map();

  /* ------------------------------------------------------------------ validation */
  const IMG_EXT = ['jpg', 'jpeg', 'png', 'webp', 'bmp', 'tif', 'tiff'], VID_EXT = ['mp4', 'mov', 'webm', 'mkv'];
  function sniffImage(b) {
    if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'jpeg';
    if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'png';
    if (b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return 'webp';
    if (b[0] === 0x42 && b[1] === 0x4d) return 'bmp';
    if ((b[0] === 0x49 && b[1] === 0x49 && b[2] === 0x2a && b[3] === 0) || (b[0] === 0x4d && b[1] === 0x4d && b[2] === 0 && b[3] === 0x2a)) return 'tiff';
    return null;
  }
  function sniffVideo(b) {
    if (b[4] === 0x66 && b[5] === 0x74 && b[6] === 0x79 && b[7] === 0x70) return (b[8] === 0x71 && b[9] === 0x74) ? 'mov' : 'mp4';
    if (b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) return 'matroska';
    return null;
  }
  async function checkFile(file, kind) {
    const ext = (file.name.split('.').pop() || '').toLowerCase(), allowed = kind === 'image' ? IMG_EXT : VID_EXT;
    if (!allowed.includes(ext)) throw new ApiError(`Unsupported file type “.${ext}”. Allowed: ${allowed.join(', ')}.`, 'unsupported_file', 415);
    const max = LIMITS[kind === 'image' ? 'max_image_mb' : 'max_video_mb'] * 1048576;
    if (file.size === 0) throw new ApiError('The file is empty.', 'empty_file', 400);
    if (file.size > max) throw new ApiError(`File is ${(file.size / 1048576).toFixed(1)} MB; the limit is ${max / 1048576} MB.`, 'file_too_large', 413);
    const head = new Uint8Array(await file.slice(0, 32).arrayBuffer()), fmt = kind === 'image' ? sniffImage(head) : sniffVideo(head);
    if (!fmt) throw new ApiError(`The file content does not match a supported ${kind} format (file signature check failed).`, 'signature_mismatch', 415);
    return fmt;
  }
  const canvasOf = (w, h) => { const c = document.createElement('canvas'); c.width = w; c.height = h; return c; };
  const toBlob = (c, type, q) => new Promise((res, rej) => c.toBlob(b => b ? res(b) : rej(new ApiError('Could not encode the image.', 'export_failed', 500, true)), type, q));

  /* ------------------------------------------------------------------ capabilities */
  function engineEntry(name, label, description) {
    return { name, label, kind: 'classical', description, available: true, unavailable_reason: null, sends_data_off_server: false,
      quality: { standard: E.qualityParams(name, 'standard'), high: E.qualityParams(name, 'high'), maximum: E.qualityParams(name, 'maximum') } };
  }
  const ENGINE_LABEL = { adaptive: 'Adaptive (diffusion + patch synthesis)', telea: 'Diffusion (Telea fast-marching)', patch: 'Patch-based texture synthesis' };
  function capabilities() {
    const rec = typeof MediaRecorder !== 'undefined' && !!HTMLCanvasElement.prototype.captureStream;
    return Promise.resolve({
      version: 'web-1.0.0', edition: 'browser',
      engines: {
        image: [
          engineEntry('adaptive', ENGINE_LABEL.adaptive, 'Runs in your browser. Measures the texture around the selection: patch-based synthesis (copies real texture) for textured areas, Telea diffusion for smooth ones. Not a neural network; cannot invent structure that is not nearby.'),
          engineEntry('telea', ENGINE_LABEL.telea, 'Runs in your browser. Fast-marching diffusion: good for thin text, small logos and smooth backgrounds; smears textured areas.'),
          engineEntry('patch', ENGINE_LABEL.patch, 'Runs in your browser. Exemplar-based synthesis that copies texture from the surroundings: good for fabric, foliage, noise and patterns; poor on smooth gradients; limited hole size.'),
          { name: 'neural', label: 'Neural inpainting (not bundled)', kind: 'neural', description: '', available: false, sends_data_off_server: false,
            unavailable_reason: 'The browser edition ships no neural model. See README (“Adding a neural model”).', quality: { standard: {}, high: {}, maximum: {} } },
        ],
        video: [
          { name: 'framewise_fallback', label: 'Frame-by-frame restoration + temporal smoothing', available: true, genuine_video_model: false, unavailable_reason: null },
          { name: 'video_model', label: 'Genuine video inpainting model', available: false, genuine_video_model: true, unavailable_reason: 'Not available in the browser edition.' },
        ],
      },
      neural_available: false, genuine_video_model_available: false,
      ffmpeg: { available: rec, reason: rec ? null : 'This browser lacks MediaRecorder / canvas.captureStream, which video export needs (use a current Chrome, Edge or Firefox).' },
      restore_modes: Object.entries(E.RESTORE_MODES).map(([id, m]) => ({ id, label: m.label, summary: m.summary, video_only: m.video })),
      limits: LIMITS, retention_minutes: null, quality_presets: { video_crf: CRF },
    });
  }

  /* ------------------------------------------------------------------ worker plumbing */
  let workerUrl = null;
  const getWorkerUrl = () => workerUrl || (workerUrl = URL.createObjectURL(new Blob([AICS_ENGINE_SOURCE], { type: 'text/javascript' })));
  function inlineOp(msg, onProgress) {
    if (msg.op === 'restore') { const r = E.fillRegion(msg.rgba, msg.w, msg.h, msg.mask, { ...msg.params, onProgress }); return { rgba: E.blend(msg.rgba, r.fill, r.alpha, msg.w, msg.h), choice: r.choice }; }
    if (msg.op === 'detect') return E.detectImage(msg.rgba, msg.w, msg.h, msg.focus);
    throw new Error('unknown op');
  }
  /* Runs `msg` in a Worker (cancellable). Falls back to the main thread if Workers are unavailable (e.g. some file:// setups). */
  function runWorker(job, msg, onProgress) {
    return new Promise((resolve, reject) => {
      const fallback = async () => { try { await sleep(15); resolve(inlineOp(msg, onProgress)); } catch (e) { reject(e); } };
      let w; try { w = new Worker(getWorkerUrl()); } catch (_) { fallback(); return; }
      let done = false; const finish = () => { done = true; w.terminate(); if (job) job.abortCurrent = null; };
      if (job) job.abortCurrent = (err) => { if (!done) { finish(); reject(err); } };
      w.onmessage = (ev) => {
        const m = ev.data; if (m.progress !== undefined) { onProgress && onProgress(m.progress); return; }
        finish(); m.ok ? resolve(m.result) : reject(new ApiError('The image engine failed: ' + m.error, 'processing_failed', 500, true));
      };
      w.onerror = () => { if (done) return; finish(); fallback(); };
      w.postMessage({ id: 1, ...msg });
    });
  }

  /* ------------------------------------------------------------------ uploads */
  async function uploadImage(file, onProgress) {
    const fmt = await checkFile(file, 'image'); onProgress && onProgress(0.2);
    let bmp;
    try { bmp = await createImageBitmap(file); }
    catch (_) {
      if (fmt !== 'tiff') throw new ApiError('The image could not be decoded. It may be corrupt or truncated.', 'corrupt_media', 422);
      if (!window.TiffDecoder) throw new ApiError('This browser cannot decode TIFF files. Convert the image to PNG or JPG first.', 'corrupt_media', 422);
      try { const t = await window.TiffDecoder.decode(await file.arrayBuffer()); bmp = await createImageBitmap(new ImageData(t.data, t.width, t.height)); }
      catch (e) { throw new ApiError(e && e.name === 'Error' && e.message && e.constructor.name === 'TiffError' ? e.message : 'The TIFF could not be decoded. It may be corrupt, or use a feature this browser decoder lacks. Convert it to PNG or JPG first.', 'corrupt_media', 422); }
    }
    const w = bmp.width, h = bmp.height;
    if (w * h > LIMITS.max_image_megapixels * 1e6) { bmp.close(); throw new ApiError(`Image is ${w}×${h}; the limit is ${LIMITS.max_image_megapixels} megapixels.`, 'image_too_large', 413); }
    const s = Math.min(1, 2560 / Math.max(w, h)), pc = canvasOf(Math.max(1, Math.round(w * s)), Math.max(1, Math.round(h * s))), pctx = pc.getContext('2d', { willReadFrequently: true });
    pctx.drawImage(bmp, 0, 0, pc.width, pc.height);
    const probe = pctx.getImageData(0, 0, pc.width, pc.height).data; let alpha = false; for (let i = 3; i < probe.length; i += 4 * 97) if (probe[i] < 250) { alpha = true; break; }
    const url = URL.createObjectURL(await toBlob(pc, alpha ? 'image/png' : 'image/jpeg', 0.92)); onProgress && onProgress(1);
    const m = { id: hex(), kind: 'image', file, bmp, url, info: null, name: file.name };
    m.info = { media_id: m.id, kind: 'image', name: file.name, size_bytes: file.size, format: fmt, width: w, height: h, megapixels: Math.round(w * h / 1e4) / 100, has_alpha: alpha, url };
    media.set(m.id, m); return m.info;
  }
  function makeVideoEl(url, muted = true) {
    const v = document.createElement('video'); v.muted = muted; v.playsInline = true; v.preload = 'auto'; v.crossOrigin = 'anonymous'; v.src = url; return v;
  }
  function whenEvent(el, ok, bad, ms, msg) {
    return new Promise((res, rej) => { const t = setTimeout(() => { cleanup(); rej(new ApiError(msg || 'Timed out waiting for the video.', 'timeout', 408, true)); }, ms || 15000);
      const onOk = () => { cleanup(); res(); }, onBad = () => { cleanup(); rej(new ApiError('This browser cannot decode this video (unsupported codec or corrupt file).', 'corrupt_media', 422)); };
      const cleanup = () => { clearTimeout(t); el.removeEventListener(ok, onOk); if (bad) el.removeEventListener(bad, onBad); }; el.addEventListener(ok, onOk); if (bad) el.addEventListener(bad, onBad); });
  }
  async function loadVideo(url) {
    const v = makeVideoEl(url); await whenEvent(v, 'loadeddata', 'error', 20000);
    if (!v.videoWidth) throw new ApiError('This browser cannot decode this video (unsupported codec or corrupt file).', 'corrupt_media', 422);
    if (!isFinite(v.duration)) { v.currentTime = 1e101; await whenEvent(v, 'timeupdate', null, 5000).catch(() => {}); v.currentTime = 0; await sleep(50); }
    return v;
  }
  function seekTo(v, t) {
    return new Promise((res, rej) => {
      t = Math.min(Math.max(0, t), Math.max(0, v.duration - 0.001)); if (Math.abs(v.currentTime - t) < 1e-6 && v.readyState >= 2) { res(); return; }
      const to = setTimeout(() => { v.removeEventListener('seeked', ok); rej(new ApiError('Seeking the video timed out.', 'timeout', 408, true)); }, 10000);
      const ok = () => { clearTimeout(to); res(); }; v.addEventListener('seeked', ok, { once: true }); v.currentTime = t;
    });
  }
  async function probeVideoTiming(v) {
    let fps = null, audio = null;
    if (v.requestVideoFrameCallback) {
      const times = []; await new Promise((resolve) => {
        const stop = setTimeout(resolve, 1800); const cb = (n, meta) => { times.push(meta.mediaTime); if (times.length >= 14) { clearTimeout(stop); resolve(); } else v.requestVideoFrameCallback(cb); };
        v.requestVideoFrameCallback(cb); v.play().catch(() => { clearTimeout(stop); resolve(); });
      });
      v.pause();
      if (times.length >= 4) {
        const d = []; for (let i = 1; i < times.length; i++) if (times[i] > times[i - 1]) d.push(times[i] - times[i - 1]); d.sort((a, b) => a - b);
        if (d.length) { const raw = 1 / d[d.length >> 1]; fps = [23.976, 24, 25, 29.97, 30, 48, 50, 59.94, 60].find(c => Math.abs(raw - c) / c < 0.03) || Math.round(raw * 100) / 100; }
      }
      if (typeof v.webkitAudioDecodedByteCount === 'number' && times.length >= 4) audio = v.webkitAudioDecodedByteCount > 0;
    }
    if (audio === null) { if (typeof v.mozHasAudio === 'boolean') audio = v.mozHasAudio; else if (v.audioTracks) audio = v.audioTracks.length > 0; }
    v.currentTime = 0; await sleep(30);
    return { fps, audio };
  }
  async function uploadVideo(file, onProgress) {
    const fmt = await checkFile(file, 'video'); onProgress && onProgress(0.1);
    const url = URL.createObjectURL(file); let v;
    try { v = await loadVideo(url); } catch (e) { URL.revokeObjectURL(url); throw e; }
    if (v.duration > LIMITS.max_video_seconds) { URL.revokeObjectURL(url); throw new ApiError(`Video is ${v.duration.toFixed(0)} s; the limit is ${LIMITS.max_video_seconds} s.`, 'video_too_long', 413); }
    if (v.videoWidth * v.videoHeight > 3840 * 2160) { URL.revokeObjectURL(url); throw new ApiError('Resolution above 4K is not supported in the browser edition.', 'video_resolution_too_high', 413); }
    onProgress && onProgress(0.5);
    const t = await probeVideoTiming(v), fps = t.fps || 30; onProgress && onProgress(1);
    const m = { id: hex(), kind: 'video', file, url, v, info: null, name: file.name, frameUrls: [] };
    m.info = { media_id: m.id, kind: 'video', name: file.name, size_bytes: file.size, format: fmt, detected_container: fmt === 'matroska' ? (/\.webm$/i.test(file.name) ? 'webm' : 'matroska') : fmt, container: fmt,
      codec: 'browser-decoded', width: v.videoWidth, height: v.videoHeight, fps, fps_estimated: !t.fps, duration: Math.round(v.duration * 1000) / 1000, frames: Math.round(v.duration * fps),
      has_audio: t.audio, audio_codec: t.audio ? 'detected' : null, url };
    media.set(m.id, m); return m.info;
  }
  const getMedia = (id, kind) => {
    const m = media.get(id); if (!m) throw new ApiError('That file is no longer loaded (it was deleted or the page was reloaded). Upload it again.', 'media_not_found', 404);
    if (kind && m.kind !== kind) throw new ApiError(`This needs a ${kind}.`, 'wrong_media_kind', 400); return m;
  };

  /* ------------------------------------------------------------------ detection */
  async function detectImage(media_id, focus) {
    const m = getMedia(media_id, 'image'), w = m.bmp.width, h = m.bmp.height, s = Math.min(1, 1280 / Math.max(w, h)), sw = Math.round(w * s), sh = Math.round(h * s);
    const c = canvasOf(sw, sh), ctx = c.getContext('2d', { willReadFrequently: true }); ctx.drawImage(m.bmp, 0, 0, sw, sh);
    const raw = await runWorker(null, { op: 'detect', rgba: ctx.getImageData(0, 0, sw, sh).data, w: sw, h: sh, focus: focus || null });
    const cands = raw.map(c => { const k = 1 / s, x = Math.round(c.x * k), y = Math.round(c.y * k); return { ...c, x, y, w: Math.min(w - x, Math.round(c.w * k)), h: Math.min(h - y, Math.round(c.h * k)) }; });
    return { media_id, width: w, height: h, candidates: cands, disclaimer: 'Heuristic suggestions only. Detection can miss overlays and flag real content; review every candidate before adding it to the selection. Nothing is changed until you start processing.' };
  }
  async function detectVideo(media_id, focus) {
    const m = getMedia(media_id, 'video'), v = m.v, W = m.info.width, H = m.info.height, s = Math.min(1, 480 / Math.max(W, H)), sw = Math.round(W * s), sh = Math.round(H * s), c = canvasOf(sw, sh), ctx = c.getContext('2d', { willReadFrequently: true });
    const frames = [], n = 12; for (let i = 0; i < n; i++) { await seekTo(v, (i + 0.5) / n * m.info.duration); ctx.drawImage(v, 0, 0, sw, sh); frames.push(E.toGray(ctx.getImageData(0, 0, sw, sh).data, sw, sh)); }
    const res = E.detectStatic(frames, sw, sh, focus || null), k = 1 / s;
    res.candidates = res.candidates.map(c => { const x = Math.round(c.x * k), y = Math.round(c.y * k); return { ...c, x, y, w: Math.min(W - x, Math.round(c.w * k)), h: Math.min(H - y, Math.round(c.h * k)) }; });
    return { ...res, media_id, width: W, height: H, disclaimer: 'Heuristic suggestions only; review every candidate. Nothing is changed until you start processing.' };
  }
  async function extractFrames(media_id, time) {
    const m = getMedia(media_id, 'video'), info = m.info; time = Number(time);
    if (!(time >= 0 && time <= info.duration)) throw new ApiError(`Time ${time} is outside the video (0 to ${info.duration}s).`, 'invalid_times', 400);
    await seekTo(m.v, Math.min(time + 0.25 / info.fps, info.duration - 0.001));
    const s = Math.min(1, 1920 / Math.max(info.width, info.height)), c = canvasOf(Math.round(info.width * s), Math.round(info.height * s)); c.getContext('2d').drawImage(m.v, 0, 0, c.width, c.height);
    const url = URL.createObjectURL(await toBlob(c, 'image/jpeg', 0.92)); m.frameUrls.push(url);
    return { media_id, frames: [{ time, frame_index: Math.round(time * info.fps), url, width: c.width, height: c.height }], video_width: info.width, video_height: info.height };
  }

  /* ------------------------------------------------------------------ masks + plans */
  async function decodeMask(b64, w, h) {
    if (!b64 || b64.length < 8) throw new ApiError('Nothing is selected. Paint or draw over the area you want restored.', 'empty_mask', 400);
    let bin; try { bin = atob(b64.includes(',') ? b64.split(',')[1] : b64); } catch (_) { throw new ApiError('The selection could not be read.', 'invalid_mask', 400); }
    const bytes = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    let bmp; try { bmp = await createImageBitmap(new Blob([bytes], { type: 'image/png' })); } catch (_) { throw new ApiError('The selection is not a decodable PNG.', 'invalid_mask', 400); }
    const mw = bmp.width, mh = bmp.height; if (Math.abs(mw / mh - w / h) > 0.03) throw new ApiError("The selection does not match the media's proportions. Reload and redraw it.", 'mask_mismatch', 400);
    const c = canvasOf(mw, mh), ctx = c.getContext('2d', { willReadFrequently: true }); ctx.drawImage(bmp, 0, 0); const d = ctx.getImageData(0, 0, mw, mh).data;
    let n = 0, x0 = mw, y0 = mh, x1 = -1, y1 = -1; for (let y = 0; y < mh; y++) for (let x = 0; x < mw; x++) if (d[(y * mw + x) * 4] > 127) { n++; if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
    if (n < 1) throw new ApiError('Nothing is selected. Paint or draw over the area you want restored.', 'empty_mask', 400);
    const cov = n / (mw * mh); if (cov > LIMITS.max_mask_coverage) throw new ApiError(`The selection covers ${(cov * 100).toFixed(0)}% of the media. Inpainting more than ${LIMITS.max_mask_coverage * 100}% would invent most of the picture. Select only the overlay.`, 'mask_too_large', 400);
    const sx = w / mw, sy = h / mh;
    return { bmp, mw, mh, bbox: { x0: Math.max(0, Math.floor(x0 * sx) - 1), y0: Math.max(0, Math.floor(y0 * sy) - 1), x1: Math.min(w, Math.ceil((x1 + 1) * sx) + 1), y1: Math.min(h, Math.ceil((y1 + 1) * sy) + 1) } };
  }
  /* mask for the crop box at full resolution */
  function cropMask(mi, w, h, box) {
    const bw = box.x1 - box.x0, bh = box.y1 - box.y0, c = canvasOf(bw, bh), ctx = c.getContext('2d', { willReadFrequently: true });
    ctx.fillStyle = '#000'; ctx.fillRect(0, 0, bw, bh); ctx.imageSmoothingEnabled = true;
    ctx.drawImage(mi.bmp, box.x0 * mi.mw / w, box.y0 * mi.mh / h, bw * mi.mw / w, bh * mi.mh / h, 0, 0, bw, bh);
    const d = ctx.getImageData(0, 0, bw, bh).data, m = new Uint8Array(bw * bh); for (let i = 0; i < m.length; i++) m[i] = d[i * 4] > 127 ? 1 : 0; return m;
  }
  const padBox = (b, pad, w, h) => ({ x0: Math.max(0, b.x0 - pad), y0: Math.max(0, b.y0 - pad), x1: Math.min(w, b.x1 + pad), y1: Math.min(h, b.y1 + pad) });

  const MODE_IDS = ['restoration', 'precision', 'contextual', 'texture', 'camouflage', 'video'];
  const odd = (n) => (n % 2 ? n : n + 1);
  function makePlan(body, isVideo) {
    const mode = body.mode || 'contextual', quality = body.quality || 'standard', c = body.camouflage || {};
    if (!MODE_IDS.includes(mode)) throw new ApiError(`mode must be one of: ${MODE_IDS.join(', ')}.`, 'invalid_mode', 400);
    if (!['standard', 'high', 'maximum'].includes(quality)) throw new ApiError('quality must be standard, high or maximum.', 'invalid_quality', 400);
    if (mode === 'video' && !isVideo) throw new ApiError('Video Consistency Restore only applies to videos. Pick another mode for images.', 'invalid_mode', 400);
    if (body.engine && !ENGINE_LABEL[body.engine]) throw new ApiError(`Engine “${body.engine}” is not available in the browser edition. ${body.engine === 'neural' || body.engine === 'lama' ? 'It ships no neural model (see README: “Adding a neural model”).' : ''}`, 'model_unavailable', 409);
    if (mode === 'camouflage' && (c.ai_background || c.content_aware)) throw new ApiError('Options A (AI background reconstruction) and F (content-aware inpainting) need a neural inpainting model, and the browser edition ships none. Untick them to use the classical camouflage steps (see README: “Adding a neural model”).', 'model_unavailable', 409);
    const variant = body.variant == null ? 1 : Math.round(+body.variant); if (!(variant >= 1 && variant <= 3)) throw new ApiError('variant must be 1, 2 or 3.', 'invalid_variant', 400);
    let mp;
    if (mode === 'restoration') { const e = body.engine || 'adaptive'; mp = { engine: e, params: E.qualityParams(e, quality), camo: null, ema: 0.75, label: 'Restoration', summary: ENGINE_LABEL[e] }; } else mp = E.modeParams(mode, quality);
    let engine = mp.engine, qp = { ...mp.params };
    if (body.engine && mode !== 'restoration' && body.engine !== mp.engine) { engine = body.engine; qp = { ...E.qualityParams(engine, quality), mask_dilate: mp.params.mask_dilate, context_pad: mp.params.context_pad }; }
    let camo = mp.camo ? { ...mp.camo } : null;
    if (mode === 'camouflage') {
      camo.color_match = c.color_match !== false; camo.texture_match = c.texture_match !== false; if (c.edge_blend === 'none') camo.edge_blend = 'none';
    }
    if (body.feather_px != null) {
      const f = Math.round(+body.feather_px); if (!(f >= 0 && f <= 12)) throw new ApiError('feather_px must be between 0 and 12.', 'invalid_feather', 400);
      camo = camo || { color_match: false, texture_match: false, edge_blend: 'feather', feather_px: 2 }; camo.feather_px = f; camo.edge_blend = f === 0 ? 'none' : 'feather';
    }
    let seed = 1234, force; const vnotes = [];
    if (variant === 2) { const prev = body.avoid_method ? (String(body.avoid_method).startsWith('patch') ? 'patch' : 'diffusion') : null; force = prev === 'patch' ? 'diffusion' : 'patch'; seed += 7919; vnotes.push(`Version 2 deliberately uses ${force === 'patch' ? 'patch synthesis' : 'diffusion'}, the other method than version 1.`); }
    if (variant === 3) { qp.context_pad += 24; qp.mask_dilate += 1; if (qp.patch_size) qp.patch_size = odd(qp.patch_size + 2); seed += 15838; vnotes.push('Version 3 uses a wider context, a 1 px larger margin and larger patches with a different noise seed.'); }
    const ema = mode === 'video' ? mp.ema : (c.temporal === false ? 0 : mp.ema);
    const crf = body.crf == null ? CRF[quality] : Number(body.crf);
    if (isVideo && !(crf >= 14 && crf <= 32)) throw new ApiError('crf must be between 14 (best) and 32 (smallest).', 'invalid_crf', 400);
    const notes = [`Classical (non-neural) inpainting runs in your browser. ${mp.label}: ${mp.summary}`, ...vnotes];
    if (camo) notes.push('Post-processing: ' + [camo.color_match && 'colour matching', camo.texture_match && 'grain/texture-statistics matching', camo.edge_blend === 'none' ? 'hard edge' : `feathered edge (${camo.feather_px} px)`].filter(Boolean).join(', ') + '.');
    if (isVideo) notes.push('Video: frames are restored one by one (no genuine video-inpainting model in the browser edition); the filled area is smoothed over time only while the surrounding scene is static, and the temporal state restarts at detected scene cuts, so moving backgrounds may shimmer.');
    return { mode, quality, engine, qp, camo, ema, crf, seed, force, variant, notes, summary: { mode, restore_mode_label: mp.label, quality, engine, engine_label: ENGINE_LABEL[engine], engine_kind: 'classical', variant, video_engine_label: 'Frame-by-frame restoration + temporal smoothing', genuine_video_model: false, effective_parameters: { ...qp, feather_px: camo ? camo.feather_px : 2, force: force || null }, notes, camouflage: camo, warning: isVideo ? 'No genuine video-inpainting model is available in the browser edition; this used the frame-by-frame method with temporal smoothing.' : null } };
  }

  /* ------------------------------------------------------------------ jobs */
  const pub = (j) => ({ job_id: j.id, kind: j.kind, media_id: j.media_id, status: j.status, message: j.message, progress: j.progress, detail: j.detail, error: j.error,
    has_result: j.status === 'completed', elapsed_seconds: j.started ? Math.round(((j.finished || Date.now()) - j.started) / 100) / 10 : 0, created: j.created });
  const ACTIVE = ['queued', 'preparing_media', 'detecting', 'processing', 'reconstructing_video', 'finalizing'];
  function startJob(kind, m, body, fn) {
    const j = { id: hex(), kind, media_id: m.id, body, status: 'queued', message: 'Waiting in queue', progress: null, detail: {}, error: null, created: Date.now(), started: null, finished: null, cancel: false, timedOut: false, abortCurrent: null };
    j.set = (status, message, progress, detail) => { if (j.cancel) throw CANCEL; if (j.timedOut) throw new ApiError('Processing timed out.', 'timeout', 408, true); if (status) j.status = status; if (message !== undefined) j.message = message; if (progress !== undefined) j.progress = progress; if (detail) Object.assign(j.detail, detail); };
    jobs.set(j.id, j); setTimeout(() => runJob(j, fn), 0); return pub(j);
  }
  async function runJob(j, fn) {
    j.started = Date.now(); const timer = setTimeout(() => { j.timedOut = true; j.abortCurrent && j.abortCurrent(new ApiError('Processing timed out.', 'timeout', 408, true)); }, LIMITS.job_timeout_seconds * 1000);
    try { j.set('preparing_media', 'Preparing media'); await fn(j); j.set('completed', 'Completed', 1); }
    catch (e) {
      if (e === CANCEL) { j.status = 'cancelled'; j.message = 'Cancelled by user'; }
      else if (e instanceof ApiError) { j.status = 'failed'; j.message = e.message; j.error = { code: e.code, message: e.message, recoverable: e.recoverable || e.code === 'timeout', hint: e.code === 'timeout' ? 'Try Standard quality, a shorter clip or a smaller region.' : null }; }
      else if (e instanceof RangeError || /memory|allocation/i.test(String(e && e.message))) { j.status = 'failed'; j.message = 'The browser ran out of memory.'; j.error = { code: 'out_of_memory', message: 'The browser ran out of memory.', recoverable: true, hint: 'Try Standard quality, a smaller file or a smaller region.' }; }
      else { console.error(e); j.status = 'failed'; j.message = 'Processing failed: ' + ((e && e.message) || e); j.error = { code: 'processing_failed', message: j.message, recoverable: true, hint: null }; }
    } finally { clearTimeout(timer); j.finished = Date.now(); j.abortCurrent = null; }
  }
  function getJob(id) { const j = jobs.get(id); if (!j) throw new ApiError('Job not found (it was deleted or the page was reloaded).', 'job_not_found', 404); return j; }
  function freeJob(j) { for (const u of [j.resultUrl, j.previewUrl]) if (u) URL.revokeObjectURL(u); j.resultBlob = j.canvas = null; }

  /* Pixels outside the processed crop must be identical to the original. Compared in row bands so memory stays low. */
  async function outsideCropDiff(bmp, cv, w, h, box) {
    const band = Math.max(16, Math.floor(4e6 / w)), rctx = cv.getContext('2d', { willReadFrequently: true }), tc = canvasOf(w, 1); let changed = 0, checked = 0, maxD = 0;
    for (let y = 0; y < h; y += band) {
      const bh = Math.min(band, h - y); tc.height = bh; const tx = tc.getContext('2d', { willReadFrequently: true }); tx.drawImage(bmp, 0, y, w, bh, 0, 0, w, bh);
      const a = tx.getImageData(0, 0, w, bh).data, b = rctx.getImageData(0, y, w, bh).data;
      for (let yy = 0; yy < bh; yy++) { const gy = y + yy, inY = gy >= box.y0 && gy < box.y1; for (let x = 0; x < w; x++) {
        if (inY && x >= box.x0 && x < box.x1) continue; const p = (yy * w + x) * 4; checked++;
        const d = Math.max(Math.abs(a[p] - b[p]), Math.abs(a[p + 1] - b[p + 1]), Math.abs(a[p + 2] - b[p + 2]), Math.abs(a[p + 3] - b[p + 3])); if (d) { changed++; if (d > maxD) maxD = d; } } }
      await sleep(0);
    }
    return { changed, checked, max_delta: maxD };
  }
  async function verifyImageResult(bmp, cv, blob, w, h, box, cropOrig, cropOut, mask, qp, plan) {
    const checks = [], flags = [];
    const dimsOk = cv.width === w && cv.height === h; checks.push({ id: 'dimensions', ok: dimsOk, label: 'Image size unchanged', detail: `${w} × ${h} px` }); if (!dimsOk) flags.push('The output size differs from the original.');
    let decodeOk = false; try { const rb = await createImageBitmap(blob); decodeOk = rb.width === w && rb.height === h; rb.close(); } catch (_) { decodeOk = false; }
    checks.push({ id: 'integrity', ok: decodeOk, label: 'Exported file opens correctly', detail: decodeOk ? `PNG, ${(blob.size / 1048576).toFixed(1)} MB` : 'The exported PNG could not be read back' }); if (!decodeOk) flags.push('The exported file could not be read back.');
    const cropV = E.verifyRestoration(cropOrig, cropOut, box.x1 - box.x0, box.y1 - box.y0, mask, { mask_dilate: qp.mask_dilate, feather_px: plan.camo ? plan.camo.feather_px : 2 });
    let outside = { changed: 0, checked: 0, max_delta: 0 }, full = false;
    if (w * h <= 20e6) { outside = await outsideCropDiff(bmp, cv, w, h, box); full = true; }
    const changed = outside.changed + cropV.changed_outside, checked = outside.checked + cropV.outside_pixels;
    checks.push({ id: 'protected', ok: changed === 0, label: 'Nothing changed outside your selection', detail: `${checked.toLocaleString()} protected pixels compared, ${changed} changed` + (full ? '' : ' (image over 20 MP: only the processed area was compared; the rest is untouched by construction)') });
    if (changed > 0) flags.push(`${changed} pixel(s) changed outside the selection and its blend margin.`);
    const smooth = cropV.flags.find(f => /smoother/.test(f));
    checks.push({ id: 'artifacts', ok: !smooth, label: 'Restored area has natural detail', detail: cropV.smooth_ratio == null ? 'Too little surrounding area to measure' : `detail level ${(cropV.smooth_ratio * 100).toFixed(0)}% of the surroundings` }); if (smooth) flags.push(smooth);
    return { ok: flags.length === 0, checks, flags, protected_changed: changed, smooth_ratio: cropV.smooth_ratio };
  }

  async function processImage(body) {
    if (body.rights_confirmed !== true) throw new ApiError('Please confirm that you own this content or are authorised to edit it.', 'authorization_required', 400);
    const m = getMedia(body.media_id, 'image'), plan = makePlan(body, false), w = m.bmp.width, h = m.bmp.height, mi = await decodeMask(body.mask_png_base64, w, h);
    const job = startJob('image', m, body, async (j) => {
      const qp = plan.qp, box = padBox(mi.bbox, qp.context_pad + qp.mask_dilate, w, h), bw = box.x1 - box.x0, bh = box.y1 - box.y0;
      j.set('preparing_media', 'Reading the selected region', null);
      const cv = canvasOf(w, h), ctx = cv.getContext('2d', { willReadFrequently: true }); ctx.drawImage(m.bmp, 0, 0);
      const crop = ctx.getImageData(box.x0, box.y0, bw, bh), mask = cropMask(mi, w, h, box); await sleep(0); j.set();
      j.set('processing', `Reconstructing the selected region (${ENGINE_LABEL[plan.engine]})`, null);
      const res = await runWorker(j, { op: 'restore', rgba: crop.data, w: bw, h: bh, mask, params: { engine: plan.engine, ...qp, camo: plan.camo, seed: plan.seed, force: plan.force } }, (p) => { try { j.set(undefined, undefined, p); } catch (_) { /* cancelled */ } });
      j.set('finalizing', 'Compositing and encoding', null);
      ctx.putImageData(new ImageData(res.rgba, bw, bh), box.x0, box.y0);
      j.canvas = cv; j.resultBlob = await toBlob(cv, 'image/png'); j.resultUrl = URL.createObjectURL(j.resultBlob);
      j.set('finalizing', 'Checking the result', null);
      const verification = await verifyImageResult(m.bmp, cv, j.resultBlob, w, h, box, crop.data, res.rgba, mask, qp, plan);
      const s = Math.min(1, 2560 / Math.max(w, h)), pc = canvasOf(Math.round(w * s), Math.round(h * s)); pc.getContext('2d').drawImage(cv, 0, 0, pc.width, pc.height);
      j.previewUrl = URL.createObjectURL(await toBlob(pc, m.info.has_alpha ? 'image/png' : 'image/jpeg', 0.92));
      const notes = plan.notes.slice(); notes.push(`Method used for this region: ${res.choice}.`);
      j.set(undefined, undefined, undefined, { plan: { ...plan.summary, notes }, width: w, height: h, region: { x: box.x0, y: box.y0, w: bw, h: bh }, formats: ['png', 'jpg', 'webp'], method: res.choice, variant: plan.variant, verification });
    });
    return job;
  }

  /* ------------------------------------------------------------------ video */
  function pickMime() {
    const c = ['video/mp4;codecs=avc1.640028,mp4a.40.2', 'video/mp4;codecs=avc1,mp4a.40.2', 'video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm'];
    return c.find(t => MediaRecorder.isTypeSupported(t)) || '';
  }
  function parseKeyframes(raw) {
    return (raw || []).map(k => { const o = { t: +k.t, x: +k.x, y: +k.y, w: +k.w, h: +k.h };
      if (!(o.t >= 0 && o.x >= 0 && o.x < 1 && o.y >= 0 && o.y < 1 && o.w > 0 && o.w <= 1 && o.h > 0 && o.h <= 1)) throw new ApiError('Keyframe rectangles must be normalised (0..1) and non-empty.', 'invalid_keyframes', 400); return o; }).sort((a, b) => a.t - b.t);
  }
  function rectAt(kf, t) {
    if (t <= kf[0].t) return kf[0]; if (t >= kf[kf.length - 1].t) return kf[kf.length - 1];
    for (let i = 0; i < kf.length - 1; i++) { const a = kf[i], b = kf[i + 1]; if (t >= a.t && t <= b.t) { const u = (t - a.t) / Math.max(1e-6, b.t - a.t); return { x: a.x + (b.x - a.x) * u, y: a.y + (b.y - a.y) * u, w: a.w + (b.w - a.w) * u, h: a.h + (b.h - a.h) * u }; } }
    return kf[kf.length - 1];
  }
  /* MediaRecorder WebM has no Duration element, which breaks seeking in many players: insert one. */
  async function fixWebmDuration(blob, ms) {
    try {
      const buf = new Uint8Array(await blob.arrayBuffer()), head = Math.min(buf.length, 4096), info = [0x15, 0x49, 0xa9, 0x66];
      let p = -1; for (let i = 0; i < head - 4; i++) if (buf[i] === info[0] && buf[i + 1] === info[1] && buf[i + 2] === info[2] && buf[i + 3] === info[3]) { p = i; break; } if (p < 0) return blob;
      const first = buf[p + 4]; let len = 1; while (len <= 8 && !(first & (0x80 >> (len - 1)))) len++; if (len > 8) return blob;
      let size = first & (0xff >> len); for (let i = 1; i < len; i++) size = size * 256 + buf[p + 4 + i];
      const start = p + 4 + len, end = start + size; for (let i = start; i < end - 1; i++) if (buf[i] === 0x44 && buf[i + 1] === 0x89) return blob; // already has Duration
      const dur = new Uint8Array(11); dur[0] = 0x44; dur[1] = 0x89; dur[2] = 0x88; new DataView(dur.buffer).setFloat64(3, ms, false);
      const newSize = size + 11; let sz; if (newSize < 127) sz = [0x80 | newSize]; else if (newSize < 16383) sz = [0x40 | (newSize >> 8), newSize & 255]; else return blob;
      const out = new Uint8Array(buf.length + 11 + (sz.length - len)); let o = 0; out.set(buf.subarray(0, p + 4), o); o += p + 4; out.set(sz, o); o += sz.length; out.set(buf.subarray(start, end), o); o += size; out.set(dur, o); o += 11; out.set(buf.subarray(end), o);
      return new Blob([out], { type: blob.type });
    } catch (_) { return blob; }
  }

  async function processVideo(body) {
    if (body.rights_confirmed !== true) throw new ApiError('Please confirm that you own this content or are authorised to edit it.', 'authorization_required', 400);
    const m = getMedia(body.media_id, 'video'), info = m.info, plan = makePlan(body, true), W = info.width, H = info.height, fps = info.fps;
    if (typeof MediaRecorder === 'undefined' || !HTMLCanvasElement.prototype.captureStream) throw new ApiError('This browser cannot record video (MediaRecorder / captureStream missing). Use a current Chrome, Edge or Firefox.', 'recorder_unavailable', 409);
    const mime = pickMime(); if (!mime) throw new ApiError('This browser has no supported video recording format.', 'recorder_unavailable', 409);
    const kf = body.keyframes && body.keyframes.length ? parseKeyframes(body.keyframes) : null;
    const mi = kf ? null : await decodeMask(body.mask_png_base64, W, H), total = Math.max(1, Math.round(info.duration * fps));
    const startF = Math.max(0, Math.round((body.start || 0) * fps)), endF = body.end ? Math.min(total, Math.round(body.end * fps)) : total;
    if (endF <= startF) throw new ApiError('The end of the time range must come after its start.', 'invalid_range', 400);
    let bbox; if (kf) { bbox = { x0: W, y0: H, x1: 0, y1: 0 }; for (const k of kf) { bbox.x0 = Math.min(bbox.x0, Math.floor(k.x * W)); bbox.y0 = Math.min(bbox.y0, Math.floor(k.y * H)); bbox.x1 = Math.max(bbox.x1, Math.ceil((k.x + k.w) * W)); bbox.y1 = Math.max(bbox.y1, Math.ceil((k.y + k.h) * H)); } } else bbox = mi.bbox;
    const qp = plan.qp, box = padBox(bbox, qp.context_pad + qp.mask_dilate, W, H), bw = box.x1 - box.x0, bh = box.y1 - box.y0, nFrames = endF - startF;
    const fixedMask = mi ? cropMask(mi, W, H, box) : null;
    const maskFor = (i) => { if (fixedMask) return fixedMask; const r = rectAt(kf, i / fps), m2 = new Uint8Array(bw * bh), x0 = Math.round(r.x * W) - box.x0, y0 = Math.round(r.y * H) - box.y0, x1 = Math.round((r.x + r.w) * W) - box.x0, y1 = Math.round((r.y + r.h) * H) - box.y0;
      for (let y = Math.max(0, y0); y < Math.min(bh, y1); y++) for (let x = Math.max(0, x0); x < Math.min(bw, x1); x++) m2[y * bw + x] = 1; return m2; };

    return startJob('video', m, body, async (j) => {
      /* ---- pass 1: restore the affected region of every frame in the range (frames are fetched by seeking) */
      j.set('preparing_media', 'Opening the video', 0);
      const v = await loadVideo(m.url), cv = canvasOf(W, H), ctx = cv.getContext('2d', { willReadFrequently: true }), stored = [];
      let state = {}; const agg = { static: 0, moving: 0 }, cuts = [], cutFrames = new Set(), fillMeans = [], bgMeans = [], thumb = canvasOf(64, 36), thctx = thumb.getContext('2d', { willReadFrequently: true }); let prevThumb = null;
      j.set('processing', `Restoring frames (0/${nFrames})`, 0, { frames_total: nFrames, frames_done: 0 });
      const base = { engine: plan.engine, ...qp, camo: plan.camo, ema: plan.ema };
      for (let i = startF; i < endF; i++) {
        j.set(); await seekTo(v, (i + 0.25) / fps); ctx.drawImage(v, 0, 0, W, H);
        /* scene-cut detection on a 64x36 thumbnail: a cut restarts the temporal state so the old shot never bleeds into the new one */
        thctx.drawImage(cv, 0, 0, 64, 36); const td = thctx.getImageData(0, 0, 64, 36).data;
        if (prevThumb) { let sum = 0; for (let k = 0; k < td.length; k += 4) sum += Math.abs(td[k] - prevThumb[k]) + Math.abs(td[k + 1] - prevThumb[k + 1]) + Math.abs(td[k + 2] - prevThumb[k + 2]);
          if (sum / (64 * 36 * 3) > 28) { agg.static += state.static || 0; agg.moving += state.moving || 0; state = {}; if (cuts.length < 100) cuts.push(Math.round(i / fps * 100) / 100); cutFrames.add(i - startF); } }
        prevThumb = td;
        const crop = ctx.getImageData(box.x0, box.y0, bw, bh), params = { ...base, seed: i + 1, force: plan.force || state.choice };
        const r = E.fillRegion(crop.data, bw, bh, maskFor(i), params, state), out = new Uint8ClampedArray(bw * bh * 4);
        for (let k = 0; k < r.alpha.length; k++) { const p = k * 4; out[p] = r.fill[p]; out[p + 1] = r.fill[p + 1]; out[p + 2] = r.fill[p + 2]; out[p + 3] = Math.round(r.alpha[k] * 255); }
        { let fr = 0, fg = 0, fb = 0, fn = 0, br = 0, bg = 0, bb = 0, bn = 0; const cd = crop.data;
          for (let k = 0; k < r.alpha.length; k++) { const p = k * 4; if (r.alpha[k] > 0.5) { fr += r.fill[p]; fg += r.fill[p + 1]; fb += r.fill[p + 2]; fn++; } else if (!r.mask[k]) { br += cd[p]; bg += cd[p + 1]; bb += cd[p + 2]; bn++; } }
          fillMeans.push(fn ? [fr / fn, fg / fn, fb / fn] : [0, 0, 0]); bgMeans.push(bn ? [br / bn, bg / bn, bb / bn] : [0, 0, 0]); }
        stored.push(out); const done = i - startF + 1; j.set('processing', `Restoring frames (${done}/${nFrames})`, 0.7 * done / nFrames, { frames_done: done });
        if (done % 3 === 0) await sleep(0);
      }
      /* ---- continuity: the filled area may not jump from frame to frame by more than the surrounding scene does (except at cuts) */
      agg.static += state.static || 0; agg.moving += state.moving || 0;
      let maxExcess = 0, flickerFrames = 0;
      for (let k = 1; k < fillMeans.length; k++) { if (cutFrames.has(k)) continue;
        const jf = Math.max(...[0, 1, 2].map(c => Math.abs(fillMeans[k][c] - fillMeans[k - 1][c]))), jb = Math.max(...[0, 1, 2].map(c => Math.abs(bgMeans[k][c] - bgMeans[k - 1][c]))), ex = jf - jb;
        if (ex > maxExcess) maxExcess = ex; if (ex > 12) flickerFrames++; }
      /* ---- pass 2: play the original in real time, paste the restored region on each frame, record canvas + audio */
      j.set('reconstructing_video', 'Recording the restored video in real time (audio is kept)', 0.7);
      const v2 = makeVideoEl(m.url, false); await whenEvent(v2, 'loadeddata', 'error', 20000);
      const W2 = W - (W % 2), H2 = H - (H % 2), out = canvasOf(W2, H2), octx = out.getContext('2d'), tc = canvasOf(bw, bh), tctx = tc.getContext('2d');
      const stream = out.captureStream(0), track = stream.getVideoTracks()[0]; let ac = null, audioAttached = false;
      if (info.has_audio !== false) { try { ac = new (window.AudioContext || window.webkitAudioContext)(); const src = ac.createMediaElementSource(v2), dest = ac.createMediaStreamDestination(); src.connect(dest); await ac.resume(); dest.stream.getAudioTracks().forEach(t => stream.addTrack(t)); audioAttached = true; } catch (_) { audioAttached = false; } }
      const bps = Math.round(W2 * H2 * Math.min(60, fps) * (0.05 + (32 - plan.crf) / 18 * 0.2)), chunks = [];
      const rec = new MediaRecorder(stream, { mimeType: mime, videoBitsPerSecond: Math.max(400000, bps), audioBitsPerSecond: 128000 });
      rec.ondataavailable = (e) => { if (e.data && e.data.size) chunks.push(e.data); };
      const stopped = new Promise(r => { rec.onstop = r; });
      let lastMedia = -1, lastAdvance = Date.now(), audioKept = audioAttached;
      const paint = (t) => {
        octx.drawImage(v2, 0, 0, W2, H2); const idx = Math.round(t * fps);
        if (idx >= startF && idx < endF && stored[idx - startF]) { tctx.putImageData(new ImageData(stored[idx - startF], bw, bh), 0, 0); octx.drawImage(tc, box.x0, box.y0); }
        if (track.requestFrame) track.requestFrame(); if (t !== lastMedia) { lastMedia = t; lastAdvance = Date.now(); }
        try { j.set(undefined, undefined, 0.7 + 0.28 * Math.min(1, t / info.duration)); } catch (_) { /* cancelled: handled by abort */ }
      };
      let finished; const ended = new Promise((res, rej) => { finished = { res, rej }; });
      j.abortCurrent = (err) => { try { v2.pause(); } catch (_) { /* */ } try { if (rec.state !== 'inactive') rec.stop(); } catch (_) { /* */ } finished.rej(err); };
      v2.addEventListener('ended', () => finished.res(), { once: true }); v2.addEventListener('error', () => finished.rej(new ApiError('The video stopped playing during export.', 'video_reconstruction_failed', 500, true)), { once: true });
      if (v2.requestVideoFrameCallback) { const cb = (n, meta) => { paint(meta.mediaTime); if (!v2.ended) v2.requestVideoFrameCallback(cb); }; v2.requestVideoFrameCallback(cb); }
      else { const iv = setInterval(() => { if (!v2.paused) paint(v2.currentTime); }, 1000 / Math.max(fps, 24)); ended.finally(() => clearInterval(iv)).catch(() => {}); }
      paint(0); rec.start(250);
      try { await v2.play(); } catch (_) { v2.muted = true; audioKept = false; try { await v2.play(); } catch (e2) { throw new ApiError('The browser blocked video playback needed for export. Click the page once and retry.', 'video_reconstruction_failed', 500, true); } }
      const watchdog = setInterval(() => { if (Date.now() - lastAdvance > 15000) finished.rej(new ApiError('Video export stalled.', 'video_reconstruction_failed', 500, true)); }, 2000);
      try { await ended; } finally { clearInterval(watchdog); }
      paint(v2.currentTime); await sleep(250); if (rec.state !== 'inactive') rec.stop(); await stopped; if (ac) ac.close().catch(() => {}); j.abortCurrent = null;
      /* ---- verify the exported file */
      j.set('finalizing', 'Verifying the exported video', 0.98);
      const ext = mime.startsWith('video/mp4') ? 'mp4' : 'webm'; let blob = new Blob(chunks, { type: mime.split(';')[0] });
      if (blob.size < 2000) throw new ApiError('The exported video is empty.', 'video_reconstruction_failed', 500, true);
      if (ext === 'webm') blob = await fixWebmDuration(blob, info.duration * 1000);
      const url = URL.createObjectURL(blob), chk = makeVideoEl(url); try { await whenEvent(chk, 'loadeddata', 'error', 20000); } catch (_) { URL.revokeObjectURL(url); throw new ApiError('The exported video could not be read back.', 'video_reconstruction_failed', 500, true); }
      const outW = chk.videoWidth, outH = chk.videoHeight, outDur = chk.duration; chk.removeAttribute('src'); chk.load();
      j.resultBlob = blob; j.resultUrl = url;
      const vchecks = [], vflags = []; const sizeOk = outW === W2 && outH === H2;
      vchecks.push({ id: 'dimensions', ok: sizeOk, label: 'Resolution preserved', detail: `${outW} × ${outH} px (source ${W} × ${H}${W !== W2 || H !== H2 ? '; odd sizes are trimmed by 1 px for encoding' : ''})` }); if (!sizeOk) vflags.push('The exported resolution differs from the source.');
      const dDelta = Number.isFinite(outDur) ? Math.abs(outDur - info.duration) : null, durOk = dDelta === null ? true : dDelta <= Math.max(0.6, 0.03 * info.duration);
      vchecks.push({ id: 'duration', ok: durOk, label: 'Length matches the original', detail: dDelta === null ? 'The browser did not report the exported length' : `${outDur.toFixed(2)} s vs ${info.duration.toFixed(2)} s` }); if (!durOk) vflags.push(`The exported length differs from the source by ${dDelta.toFixed(2)} s, so audio/video timing may be off.`);
      vchecks.push({ id: 'readable', ok: true, label: 'Exported file opens correctly', detail: `${ext.toUpperCase()}, ${(blob.size / 1048576).toFixed(1)} MB` });
      vchecks.push({ id: 'continuity', ok: flickerFrames === 0, label: 'No flicker in the restored area', detail: flickerFrames ? `${flickerFrames} frame(s) where the restored area jumped more than the scene` : `largest unexplained jump ${Math.max(0, maxExcess).toFixed(1)} of 255` }); if (flickerFrames) vflags.push(`${flickerFrames} frame(s) may flicker in the restored area. Try Video Consistency Restore or a smaller selection.`);
      const hadAudio = info.has_audio !== false, audioOk = !hadAudio || (audioKept && audioAttached); vchecks.push({ id: 'audio', ok: audioOk, label: hadAudio ? 'Original audio kept' : 'No audio track in the original', detail: hadAudio ? (audioOk ? 'recorded from the same playback, so it stays in step with the picture' : 'the audio could not be attached in this browser') : '' }); if (!audioOk) vflags.push('The original audio could not be kept.');
      j.set(undefined, undefined, undefined, { verification: { ok: vflags.length === 0, checks: vchecks, flags: vflags, scene_cuts: cuts, max_unexplained_jump: Math.max(0, maxExcess), flicker_frames: flickerFrames }, plan: plan.summary, input: { width: W, height: H, fps, duration: info.duration, frames: total }, output: { width: outW, height: outH, fps, duration: info.duration, frames: nFrames, has_audio: audioKept },
        output_format: ext, formats: [ext], had_audio: info.has_audio !== false && audioAttached, audio_preserved: audioKept && audioAttached, frames_restored: nFrames, static_frames: agg.static, moving_frames: agg.moving, scene_cuts: cuts, warning: plan.summary.warning,
        audio_note: audioAttached ? null : (info.has_audio === false ? null : 'Audio could not be attached in this browser.') });
    });
  }

  /* ------------------------------------------------------------------ region tracking (template matching) */
  /* Follows the selected rectangle through the video with zero-mean normalised cross-correlation on a small grayscale copy.
     rect is normalised {x,y,w,h} on the frame at time t0. Returns { keyframes, lost } where `lost` lists where tracking failed
     (low correlation or no detail to lock onto); tracking stops there so the person can correct it and continue. */
  async function trackRegion(media_id, rect, t0, opts = {}) {
    const m = getMedia(media_id, 'video'), v = m.v, info = m.info, W = info.width, H = info.height, minScore = opts.min_score || 0.55;
    if (!(rect && rect.w > 0 && rect.h > 0)) throw new ApiError('Select the watermark with a rectangle before tracking.', 'empty_mask', 400);
    const sc = Math.min(1, 360 / Math.max(W, H)), sw = Math.max(16, Math.round(W * sc)), sh = Math.max(16, Math.round(H * sc)), c = canvasOf(sw, sh), cx = c.getContext('2d', { willReadFrequently: true });
    const grab = async (t) => { await seekTo(v, t); cx.drawImage(v, 0, 0, sw, sh); return E.toGray(cx.getImageData(0, 0, sw, sh).data, sw, sh); };
    const tw = Math.max(8, Math.min(sw - 2, Math.round(rect.w * sw))), th = Math.max(8, Math.min(sh - 2, Math.round(rect.h * sh)));
    const x0 = Math.max(0, Math.min(sw - tw, Math.round(rect.x * sw))), y0 = Math.max(0, Math.min(sh - th, Math.round(rect.y * sh)));
    const g0 = await grab(Math.min(t0 + 0.5 / info.fps, info.duration - 0.001)), tpl = new Float32Array(tw * th); for (let y = 0; y < th; y++) for (let x = 0; x < tw; x++) tpl[y * tw + x] = g0[(y0 + y) * sw + x0 + x];
    const sk = tw * th > 900 ? 2 : 1; let n0 = 0, tm = 0; for (let y = 0; y < th; y += sk) for (let x = 0; x < tw; x += sk) { tm += tpl[y * tw + x]; n0++; } tm /= n0;
    let tn = 0; for (let y = 0; y < th; y += sk) for (let x = 0; x < tw; x += sk) { const d = tpl[y * tw + x] - tm; tn += d * d; } tn = Math.sqrt(tn);
    if (tn < 8 * Math.sqrt(n0)) throw new ApiError('The selected area has too little detail to track (it is nearly one flat colour). Select a region that includes the edges of the mark.', 'untrackable', 422);
    const score = (g, px, py) => { let n = 0, sg = 0, sgg = 0, sgt = 0; for (let y = 0; y < th; y += sk) { const row = (py + y) * sw + px, tr = y * tw; for (let x = 0; x < tw; x += sk) { const gv = g[row + x]; sg += gv; sgg += gv * gv; sgt += gv * (tpl[tr + x] - tm); n++; } } const vg = sgg - sg * sg / n; return vg < 1e-6 ? -1 : sgt / (Math.sqrt(vg) * tn); };
    const R = Math.max(10, Math.round(Math.max(tw, th) * 0.8)), step = Math.max(opts.step_s || 0, 3 / info.fps, info.duration / 900), toNorm = (px, py) => ({ x: px / sw, y: py / sh, w: tw / sw, h: th / sh });
    const keyframes = [{ t: t0, ...toNorm(x0, y0), score: 1 }], lost = []; let samples = 0;
    const run = async (dir) => {
      let px = x0, py = y0, t = t0;
      for (;;) {
        t += dir * step; if (t < 0 || t > info.duration - 0.001) break; if (opts.signal && opts.signal.aborted) throw new DOMException('Aborted', 'AbortError');
        const g = await grab(t); let best = -2, bx = px, by = py;
        for (let dy = -R; dy <= R; dy++) { const yy = py + dy; if (yy < 0 || yy + th > sh) continue; for (let dx = -R; dx <= R; dx++) { const xx = px + dx; if (xx < 0 || xx + tw > sw) continue; const sc2 = score(g, xx, yy); if (sc2 > best) { best = sc2; bx = xx; by = yy; } } }
        if (best < minScore) { lost.push({ t: Math.round(t * 1000) / 1000, direction: dir > 0 ? 'forward' : 'backward', score: Math.round(best * 100) / 100 }); break; }
        px = bx; py = by; keyframes.push({ t: Math.round(t * 1000) / 1000, ...toNorm(px, py), score: Math.round(best * 100) / 100 }); samples++;
        if (opts.onProgress) opts.onProgress(Math.min(1, (dir > 0 ? t - t0 : t0 - t) / Math.max(0.01, dir > 0 ? info.duration - t0 : t0)), dir);
        if (samples % 4 === 0) await sleep(0);
      }
    };
    if (opts.direction !== 'backward') await run(1); if (opts.direction !== 'forward') await run(-1);
    keyframes.sort((a, b) => a.t - b.t); return { media_id, keyframes, lost, step_s: step, min_score: minScore };
  }

  /* ------------------------------------------------------------------ jobs API + downloads */
  async function pollJob(id, onUpdate, signal, interval = 250) {
    for (;;) {
      if (signal && signal.aborted) throw new DOMException('Aborted', 'AbortError');
      const st = pub(getJob(id)); onUpdate(st); if (!ACTIVE.includes(st.status)) return st; await sleep(interval);
    }
  }
  function saveBlob(blob, name) { const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name; document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 30000); }
  async function download(id, fmt, name) {
    const j = getJob(id); if (j.status !== 'completed') throw new ApiError(`The result is not available (status: ${j.status}).`, 'result_not_ready', 409);
    let blob;
    if (j.kind === 'image') {
      if (fmt === 'png') blob = j.resultBlob;
      else if (fmt === 'jpg' || fmt === 'webp') {
        let src = j.canvas; if (!src) throw new ApiError('The result was released from memory.', 'download_failed', 410);
        if (fmt === 'jpg') { const c = canvasOf(src.width, src.height), x = c.getContext('2d'); x.fillStyle = '#fff'; x.fillRect(0, 0, c.width, c.height); x.drawImage(src, 0, 0); src = c; }
        blob = await toBlob(src, fmt === 'jpg' ? 'image/jpeg' : 'image/webp', 0.95);
      } else throw new ApiError(`Unsupported image format “${fmt}”. Use png, jpg or webp.`, 'unsupported_format', 400);
    } else {
      if (fmt !== j.detail.output_format) throw new ApiError(`This browser recorded the video as ${j.detail.output_format.toUpperCase()}; other formats need a desktop converter (e.g. FFmpeg).`, 'unsupported_format', 400);
      blob = j.resultBlob;
    }
    if (!blob || !blob.size) throw new ApiError('Download failed: the file is empty.', 'download_failed', 500, true);
    saveBlob(blob, name || `restored.${fmt}`); return blob.size;
  }

  window.API = {
    ApiError, base: '', edition: 'browser',
    originalFile: (id) => getMedia(id, 'image').file,
    capabilities, uploadImage, uploadVideo, detectImage, detectVideo, extractFrames, trackRegion, processImage, processVideo, pollJob, download,
    job: async (id) => pub(getJob(id)),
    cancelJob: async (id) => { const j = getJob(id); if (ACTIVE.includes(j.status)) { j.cancel = true; j.abortCurrent && j.abortCurrent(CANCEL); } return pub(j); },
    retryJob: async (id) => { const j = getJob(id); if (!['failed', 'cancelled'].includes(j.status)) throw new ApiError('Only failed or cancelled jobs can be retried.', 'not_retryable', 409); freeJob(j); jobs.delete(id); return j.kind === 'image' ? processImage(j.body) : processVideo(j.body); },
    deleteJob: async (id) => { const j = getJob(id); j.cancel = true; j.abortCurrent && j.abortCurrent(CANCEL); freeJob(j); jobs.delete(id); return { deleted: true }; },
    deleteMedia: async (id) => {
      const m = getMedia(id); for (const j of [...jobs.values()]) if (j.media_id === id) { j.cancel = true; j.abortCurrent && j.abortCurrent(CANCEL); freeJob(j); jobs.delete(j.id); }
      URL.revokeObjectURL(m.url); (m.frameUrls || []).forEach(u => URL.revokeObjectURL(u)); if (m.bmp) m.bmp.close(); if (m.v) { m.v.removeAttribute('src'); m.v.load(); } media.delete(id); return { deleted: true };
    },
    resultUrl: (id, fmt, opts = {}) => { const j = getJob(id); return j.kind === 'image' && opts.preview ? j.previewUrl : j.resultUrl; },
    url: (p) => p,
  };
})();
