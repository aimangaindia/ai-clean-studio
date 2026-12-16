/* Magic Layers page logic. Everything runs in this browser; nothing is uploaded. */
(function () {
  'use strict';
  const $ = (s, r = document) => r.querySelector(s), E = makeEngine(), LY = makeLayers(E), MAXSIDE = 1600;
  const S = { w: 0, h: 0, rgba: null, name: 'image', seg: null, bgIds: [], res: null, view: 'layered', busy: false, canvas: null };
  const toast = (t, bad) => { const n = $('#lyToast'); n.textContent = t; n.className = 'notice ' + (bad ? 'bad' : 'ok'); n.hidden = false; clearTimeout(toast.t); toast.t = setTimeout(() => { n.hidden = true; }, 6000); };
  const tick = () => new Promise(r => setTimeout(r, 30));
  function toCanvas(rgba, w, h) { const c = document.createElement('canvas'); c.width = w; c.height = h; c.getContext('2d').putImageData(new ImageData(new Uint8ClampedArray(rgba.buffer ? rgba : rgba), w, h), 0, 0); return c; }
  const png = c => new Promise((res, rej) => c.toBlob(b => b ? b.arrayBuffer().then(a => res(new Uint8Array(a))) : rej(new Error('Could not encode a PNG.')), 'image/png'));
  function setBusy(b, msg) { S.busy = b; $('#lyGo').disabled = b || !S.rgba; $('#lyStatus').textContent = msg || ''; }

  async function loadFile(file) {
    const ext = (file.name.split('.').pop() || '').toLowerCase(); if (!['jpg', 'jpeg', 'png', 'webp', 'bmp', 'tif', 'tiff'].includes(ext)) return toast('Unsupported file type “.' + ext + '”. Use JPG, PNG, WEBP, BMP or TIFF.', true);
    if (file.size > 25 * 1048576) return toast('This file is over 25 MB.', true); if (!file.size) return toast('The file is empty.', true);
    setBusy(true, 'Reading the image…'); await tick();
    try {
      let bmp; try { bmp = await createImageBitmap(file); } catch (_) { if (!/tif/.test(ext) || !window.TiffDecoder) throw new Error('The image could not be decoded. It may be corrupt.'); const t = await TiffDecoder.decode(await file.arrayBuffer()); bmp = await createImageBitmap(new ImageData(t.data, t.width, t.height)); }
      const s = Math.min(1, MAXSIDE / Math.max(bmp.width, bmp.height)), w = Math.max(1, Math.round(bmp.width * s)), h = Math.max(1, Math.round(bmp.height * s)), c = document.createElement('canvas'); c.width = w; c.height = h; const x = c.getContext('2d', { willReadFrequently: true });
      x.fillStyle = '#fff'; x.fillRect(0, 0, w, h); x.drawImage(bmp, 0, 0, w, h); const full = [bmp.width, bmp.height]; bmp.close();
      S.w = w; S.h = h; S.rgba = x.getImageData(0, 0, w, h).data; S.name = file.name.replace(/\.[^.]+$/, '') || 'image'; S.seg = null; S.res = null;
      $('#lyInfo').textContent = `${file.name} · ${full[0]}×${full[1]}px` + (s < 1 ? ` · working size ${w}×${h}px (larger images are shrunk so the browser can cope)` : '');
      $('#lyWork').hidden = false; $('#lyList').textContent = ''; $('#lyExport').hidden = true; draw(); setBusy(false, 'Press “Split into layers”.');
    } catch (e) { setBusy(false, ''); toast(e.message || 'Could not open the image.', true); }
  }
  async function split() {
    if (!S.rgba || S.busy) return; setBusy(true, 'Finding colour regions…'); await tick();
    try {
      S.seg = LY.segment(S.rgba, S.w, S.h, { colors: +$('#lyColors').value, maxLayers: +$('#lyMax').value, minAreaFrac: +$('#lyMin').value / 1000 }); S.bgIds = [S.seg.bgId]; await rebuild();
      toast(`Split into ${S.res.layers.length} layers plus a rebuilt background.`);
    } catch (e) { toast(e.message || 'Splitting failed.', true); } finally { setBusy(false, S.res ? 'Done. Edit the layers below, then export.' : ''); }
  }
  async function rebuild() {
    setBusy(true, 'Rebuilding the background behind the layers…'); await tick(); const keep = new Map((S.res ? S.res.layers : []).map(l => [l.id, { name: l.name, visible: l.visible }]));
    const prev = S.res ? S.res.layers.map(l => l.id) : []; S.res = LY.build(S.rgba, S.w, S.h, S.seg, S.bgIds);
    for (const l of S.res.layers) { const k = keep.get(l.id); if (k) { l.name = k.name; l.visible = k.visible; } }
    if (prev.length) { const pos = new Map(prev.map((id, i) => [id, i])); S.res.layers.sort((a, b) => (pos.has(a.id) ? pos.get(a.id) : 1e3) - (pos.has(b.id) ? pos.get(b.id) : 1e3)); }
    renderList(); draw(); $('#lyExport').hidden = false;
    $('#lyNote').textContent = S.res.holeFraction === 0 ? 'Nothing is above the background, so there is only the background layer.' : `Background rebuilt with ${S.res.method}. It covers ${(S.res.holeFraction * 100).toFixed(0)}% of the image; large areas can look smooth because nothing is known about what was behind them.`;
  }
  function draw() {
    const cv = $('#lyCanvas'); cv.width = S.w; cv.height = S.h; const x = cv.getContext('2d');
    let rgba = S.rgba; if (S.res && S.view === 'layered') rgba = LY.composite(S.res.bg, S.res.layers, S.w, S.h); else if (S.res && S.view === 'bg') rgba = S.res.bg;
    x.putImageData(new ImageData(new Uint8ClampedArray(rgba), S.w, S.h), 0, 0);
    if (S.res && S.view === 'layered' && S.hi != null) { const l = S.res.layers[S.hi]; if (l) { x.strokeStyle = '#ff2d95'; x.lineWidth = Math.max(2, S.w / 400); x.strokeRect(l.bbox[0] + .5, l.bbox[1] + .5, l.bbox[2], l.bbox[3]); } }
  }
  function renderList() {
    const ul = $('#lyList'); ul.textContent = ''; const L = S.res.layers;
    for (let k = L.length - 1; k >= 0; k--) { const l = L[k], li = document.createElement('li'); li.className = 'ly-row';
      const sw = document.createElement('span'); sw.className = 'ly-sw'; sw.style.background = `rgb(${l.color})`; sw.setAttribute('aria-hidden', 'true');
      const vis = document.createElement('input'); vis.type = 'checkbox'; vis.checked = l.visible; vis.title = 'Show or hide this layer'; vis.setAttribute('aria-label', 'Show ' + l.name); vis.onchange = () => { l.visible = vis.checked; draw(); };
      const nm = document.createElement('input'); nm.type = 'text'; nm.value = l.name; nm.maxLength = 40; nm.setAttribute('aria-label', 'Layer name'); nm.onchange = () => { l.name = nm.value.trim() || l.name; nm.value = l.name; }; nm.onfocus = () => { S.hi = k; draw(); }; nm.onblur = () => { S.hi = null; draw(); };
      const info = document.createElement('small'); info.className = 'muted'; info.textContent = `${(l.area / (S.w * S.h) * 100).toFixed(1)}% · ${l.bbox[2]}×${l.bbox[3]}px`;
      const up = btn('▲', 'Move up (in front)', () => { if (k < L.length - 1) { [L[k], L[k + 1]] = [L[k + 1], L[k]]; renderList(); draw(); } }), dn = btn('▼', 'Move down (behind)', () => { if (k > 0) { [L[k], L[k - 1]] = [L[k - 1], L[k]]; renderList(); draw(); } });
      const mb = btn('Make background', 'Treat this area as part of the background and rebuild it', async () => { if (S.busy) return; S.bgIds.push(l.id); try { await rebuild(); } finally { setBusy(false, ''); } });
      up.disabled = k === L.length - 1; dn.disabled = k === 0; li.append(sw, vis, nm, info, up, dn, mb); ul.append(li); }
    const bgli = document.createElement('li'); bgli.className = 'ly-row ly-bg'; bgli.innerHTML = '<span class="ly-sw" style="background:linear-gradient(135deg,#888,#ccc)" aria-hidden="true"></span><span></span><strong>Background (rebuilt)</strong><small class="muted">always at the bottom</small>'; ul.append(bgli);
  }
  function btn(t, title, fn) { const b = document.createElement('button'); b.type = 'button'; b.className = 'btn sm'; b.textContent = t; b.title = title; b.onclick = fn; return b; }
  async function encode() {
    const L = S.res.layers, thumbS = Math.min(1, 256 / Math.max(S.w, S.h)), mc = toCanvas(LY.composite(S.res.bg, L, S.w, S.h), S.w, S.h), tc = document.createElement('canvas'); tc.width = Math.max(1, Math.round(S.w * thumbS)); tc.height = Math.max(1, Math.round(S.h * thumbS)); tc.getContext('2d').drawImage(mc, 0, 0, tc.width, tc.height);
    const layers = []; for (const l of L) layers.push({ name: l.name, visible: l.visible, data: await png(toCanvas(l.rgba, S.w, S.h)) });
    return { bg: await png(toCanvas(S.res.bg, S.w, S.h)), layers, merged: await png(mc), thumb: await png(tc) };
  }
  function save(bytes, name, type) { const a = document.createElement('a'), u = URL.createObjectURL(new Blob([bytes], { type })); a.href = u; a.download = name; document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(u), 10000); }
  async function exportAs(kind) {
    if (!S.res || S.busy) return; setBusy(true, 'Encoding layers…'); await tick();
    try { const p = await encode(); if (kind === 'ora') save(LY.ora(S.w, S.h, p), S.name + '-layers.ora', 'image/openraster'); else save(LY.layerZip(p, S.w, S.h), S.name + '-layers.zip', 'application/zip');
      if (kind === 'canva') { window.open('https://www.canva.com/', '_blank', 'noopener'); toast('ZIP downloaded. In Canva: Uploads → upload all PNGs, add the background first, then each layer at the top-left corner.'); } else toast('Download started.'); }
    catch (e) { toast(e.message || 'Export failed.', true); } finally { setBusy(false, 'Done.'); }
  }
  /* ---- optional AI cut-out: click an object, a small open model (SlimSAM, Apache-2.0) outlines it.
     The model and its runtime download from public CDNs on first use only; the image itself never leaves the browser. */
  const AI = { lib: 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.0.0', model: 'Xenova/slimsam-77-uniform', ready: null };
  async function aiMask(x, y) {
    if (window.__samProvider) return window.__samProvider(x, y, S.w, S.h); // test hook
    if (!AI.ready) AI.ready = (async () => { const T = await import(AI.lib); return { T, model: await T.SamModel.from_pretrained(AI.model), proc: await T.AutoProcessor.from_pretrained(AI.model) }; })();
    let m; try { m = await AI.ready; } catch (e) { AI.ready = null; throw new Error('The AI model could not be loaded (needs internet the first time, and a browser with WebAssembly). The colour-based splitter still works.'); }
    const cv = document.createElement('canvas'); cv.width = S.w; cv.height = S.h; cv.getContext('2d').putImageData(new ImageData(new Uint8ClampedArray(S.rgba), S.w, S.h), 0, 0);
    const blob = await new Promise(r => cv.toBlob(r, 'image/png')), url = URL.createObjectURL(blob);
    try {
      const image = await m.T.RawImage.read(url), inputs = await m.proc(image, { input_points: [[[x, y]]] }), emb = await m.model.get_image_embeddings(inputs);
      const out = await m.model({ ...emb, input_points: inputs.input_points, input_labels: inputs.input_labels }); // SlimSAM returns 3 candidate masks
      const masks = await m.proc.post_process_masks(out.pred_masks, inputs.original_sizes, inputs.reshaped_input_sizes), t = masks[0], scores = Array.from(out.iou_scores.data);
      const hw = S.w * S.h; if (!t || t.dims[t.dims.length - 1] * t.dims[t.dims.length - 2] !== hw) throw new Error('The AI model returned a mask of an unexpected size.');
      let best = 0; for (let i = 1; i < scores.length; i++) if (scores[i] > scores[best]) best = i; const o = new Uint8Array(hw), d = t.data; for (let i = 0; i < hw; i++) o[i] = d[best * hw + i] ? 1 : 0; return o;
    } finally { URL.revokeObjectURL(url); }
  }
  async function aiCut(ev) {
    if (!S.ai || !S.res || S.busy) return; const cv = $('#lyCanvas'), r = cv.getBoundingClientRect(), x = Math.round((ev.clientX - r.left) / r.width * S.w), y = Math.round((ev.clientY - r.top) / r.height * S.h);
    setBusy(true, AI.ready || window.__samProvider ? 'AI is outlining the object…' : 'Downloading the AI model (tens of MB, first time only)…'); await tick();
    try {
      const mask = await aiMask(x, y); let n = 0; for (let i = 0; i < mask.length; i++) n += mask[i]; const f = n / mask.length;
      if (f < 0.0005 || f > 0.7) throw new Error(f < 0.0005 ? 'The AI found nothing at that spot. Click on the middle of an object.' : 'The AI selected most of the picture. Click a smaller object.');
      const id = S.seg.regions.length + 1; let c = [0, 0, 0], x0 = S.w, y0 = S.h, x1 = -1, y1 = -1; for (let i = 0; i < mask.length; i++) if (mask[i]) { S.seg.map[i] = id; const o = i * 4, px = i % S.w, py = (i - px) / S.w; c[0] += S.rgba[o]; c[1] += S.rgba[o + 1]; c[2] += S.rgba[o + 2]; if (px < x0) x0 = px; if (px > x1) x1 = px; if (py < y0) y0 = py; if (py > y1) y1 = py; }
      S.seg.regions.push({ id, area: n, color: c.map(v => Math.round(v / n)), bbox: [x0, y0, x1 - x0 + 1, y1 - y0 + 1] }); S.bgIds = S.bgIds.filter(b => b !== id); S.aiCount = (S.aiCount || 0) + 1; await rebuild();
      const l = S.res.layers.find(q => q.id === id); if (l) { l.name = 'AI cut-out ' + S.aiCount; renderList(); } toast('Object cut out into its own layer.');
    } catch (e) { toast(e.message || 'AI cut-out failed.', true); } finally { setBusy(false, 'Done.'); }
  }
  function init() {
    $('#lyAi').onclick = () => { S.ai = !S.ai; $('#lyAi').setAttribute('aria-pressed', String(S.ai)); $('#lyAi').classList.toggle('primary', S.ai); $('#lyCanvas').style.cursor = S.ai ? 'crosshair' : ''; if (S.ai) toast('Click an object in the preview.'); };
    $('#lyCanvas').addEventListener('click', aiCut);
    const drop = $('#lyDrop'), inp = $('#lyFile');
    inp.onchange = () => inp.files[0] && loadFile(inp.files[0]); ['dragover', 'dragenter'].forEach(e => drop.addEventListener(e, ev => { ev.preventDefault(); drop.classList.add('drag'); })); ['dragleave', 'drop'].forEach(e => drop.addEventListener(e, ev => { ev.preventDefault(); drop.classList.remove('drag'); }));
    drop.addEventListener('drop', ev => { const f = ev.dataTransfer.files[0]; if (f) loadFile(f); });
    for (const [id, out] of [['lyColors', 'lyColorsOut'], ['lyMax', 'lyMaxOut'], ['lyMin', 'lyMinOut']]) { const i = $('#' + id); i.oninput = () => { $('#' + out).textContent = id === 'lyMin' ? (i.value / 10).toFixed(1) + '%' : i.value; }; i.oninput(); }
    $('#lyGo').onclick = split; document.querySelectorAll('input[name=lyView]').forEach(r => r.onchange = () => { S.view = r.value; if (r.checked) draw(); });
    $('#lyOra').onclick = () => exportAs('ora'); $('#lyZip').onclick = () => exportAs('zip'); $('#lyCanva').onclick = () => exportAs('canva'); $('#lyGo').disabled = true;
    window.__ly = S; // read-only handle for tests
  }
  init();
})();
