/* Magic Layers (classical, no AI model): split a flat image into separate colour regions, rebuild the hidden background,
   and export editable layers (OpenRaster .ora and a ZIP of transparent PNGs). Pure JS: runs in the browser and in Node tests.
   What it is NOT: it does not recognise objects ("person", "car") and does not read text. It separates areas by colour and
   connectedness, so results are best on logos, graphics, posters, flat illustrations and screenshots. */
function makeLayers(E) {
  'use strict';
  /* ---------------------------------------------------------------- segmentation */
  function kmeans(rgba, w, h, K, seed) {
    const n = w * h, step = Math.max(1, Math.floor(n / 20000)); let s = (seed || 7) >>> 0; const rnd = () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; };
    const cen = new Float32Array(K * 3), pick = () => (Math.floor(rnd() * n)) * 4;
    let p = pick(); cen[0] = rgba[p]; cen[1] = rgba[p + 1]; cen[2] = rgba[p + 2];
    for (let k = 1; k < K; k++) { // k-means++ seeding
      let best = -1, bd = -1; for (let t = 0; t < 64; t++) { const q = pick(); let md = 1e9; for (let j = 0; j < k; j++) { const dr = rgba[q] - cen[j * 3], dg = rgba[q + 1] - cen[j * 3 + 1], db = rgba[q + 2] - cen[j * 3 + 2], d = dr * dr + dg * dg + db * db; if (d < md) md = d; } if (md > bd) { bd = md; best = q; } }
      cen[k * 3] = rgba[best]; cen[k * 3 + 1] = rgba[best + 1]; cen[k * 3 + 2] = rgba[best + 2];
    }
    const sum = new Float64Array(K * 3), cnt = new Float64Array(K);
    for (let it = 0; it < 10; it++) {
      sum.fill(0); cnt.fill(0);
      for (let i = 0; i < n; i += step) { const o = i * 4; let b = 0, bd = 1e12; for (let k = 0; k < K; k++) { const dr = rgba[o] - cen[k * 3], dg = rgba[o + 1] - cen[k * 3 + 1], db = rgba[o + 2] - cen[k * 3 + 2], d = dr * dr + dg * dg + db * db; if (d < bd) { bd = d; b = k; } } sum[b * 3] += rgba[o]; sum[b * 3 + 1] += rgba[o + 1]; sum[b * 3 + 2] += rgba[o + 2]; cnt[b]++; }
      for (let k = 0; k < K; k++) if (cnt[k]) { cen[k * 3] = sum[k * 3] / cnt[k]; cen[k * 3 + 1] = sum[k * 3 + 1] / cnt[k]; cen[k * 3 + 2] = sum[k * 3 + 2] / cnt[k]; }
    }
    const lab = new Uint8Array(n);
    for (let i = 0; i < n; i++) { const o = i * 4; let b = 0, bd = 1e12; for (let k = 0; k < K; k++) { const dr = rgba[o] - cen[k * 3], dg = rgba[o + 1] - cen[k * 3 + 1], db = rgba[o + 2] - cen[k * 3 + 2], d = dr * dr + dg * dg + db * db; if (d < bd) { bd = d; b = k; } } lab[i] = b; }
    return { lab, cen };
  }
  function modeFilter(lab, w, h, K) { // removes single-pixel speckle
    const out = lab.slice(), c = new Uint8Array(K);
    for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) { c.fill(0); let best = lab[y * w + x], bc = 0;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) { const l = lab[(y + dy) * w + x + dx]; if (++c[l] > bc) { bc = c[l]; best = l; } }
      if (bc >= 5) out[y * w + x] = best; }
    return out;
  }
  function components(lab, w, h) { // 4-connected components of equal label -> comp id per pixel (1-based) + areas
    const n = w * h, comp = new Int32Array(n), areas = [0], stack = new Int32Array(n); let id = 0;
    for (let s = 0; s < n; s++) { if (comp[s]) continue; id++; let a = 0, sp = 0; stack[sp++] = s; comp[s] = id; const L = lab[s];
      while (sp) { const i = stack[--sp]; a++; const x = i % w, y = (i - x) / w;
        if (x > 0 && !comp[i - 1] && lab[i - 1] === L) { comp[i - 1] = id; stack[sp++] = i - 1; } if (x < w - 1 && !comp[i + 1] && lab[i + 1] === L) { comp[i + 1] = id; stack[sp++] = i + 1; }
        if (y > 0 && !comp[i - w] && lab[i - w] === L) { comp[i - w] = id; stack[sp++] = i - w; } if (y < h - 1 && !comp[i + w] && lab[i + w] === L) { comp[i + w] = id; stack[sp++] = i + w; } }
      areas.push(a); }
    return { comp, areas, count: id };
  }
  /* merge components smaller than minArea (or beyond maxLayers) into their most common neighbour, until stable */
  function mergeSmall(comp, areas, w, h, minArea, maxLayers) {
    const n = w * h, par = new Int32Array(areas.length); for (let i = 0; i < par.length; i++) par[i] = i; const find = a => { while (par[a] !== a) { par[a] = par[par[a]]; a = par[a]; } return a; };
    const ar = areas.slice();
    for (let round = 0; round < 40; round++) {
      const live = []; for (let i = 1; i < ar.length; i++) if (find(i) === i) live.push(i);
      live.sort((a, b) => ar[a] - ar[b]); let victims = live.filter(i => ar[i] < minArea); if (live.length - victims.length > maxLayers) victims = live.slice(0, live.length - maxLayers);
      if (!victims.length || live.length <= 1) break; const vs = new Set(victims.slice(0, Math.max(1, Math.min(victims.length, 200))));
      const nb = new Map(); for (const v of vs) nb.set(v, new Map());
      for (let i = 0; i < n; i++) { const a = find(comp[i]); if (!vs.has(a)) continue; const x = i % w, y = (i - x) / w;
        const look = j => { const b = find(comp[j]); if (b !== a) { const m = nb.get(a); m.set(b, (m.get(b) || 0) + 1); } };
        if (x > 0) look(i - 1); if (x < w - 1) look(i + 1); if (y > 0) look(i - w); if (y < h - 1) look(i + w); }
      let moved = 0; for (const v of vs) { if (find(v) !== v) continue; const m = nb.get(v); let best = 0, bc = -1; for (const [b, c] of m) if (c > bc && find(b) !== v) { bc = c; best = find(b); } if (best) { par[v] = best; ar[best] += ar[v]; ar[v] = 0; moved++; } }
      if (!moved) break;
    }
    const remap = new Map(); let nid = 0; const out = new Int32Array(n), outAreas = [0];
    for (let i = 0; i < n; i++) { const r = find(comp[i]); let m = remap.get(r); if (m === undefined) { m = ++nid; remap.set(r, m); outAreas.push(0); } out[i] = m; outAreas[m]++; }
    return { comp: out, areas: outAreas, count: nid };
  }
  /* partition image into regions. Returns {map (region id per pixel, 1-based), regions:[{id, area, color, bbox}], bgId} */
  function segment(rgba, w, h, opts = {}) {
    const K = Math.max(2, Math.min(16, opts.colors || 6)), maxLayers = Math.max(2, Math.min(24, opts.maxLayers || 10)), minFrac = opts.minAreaFrac === undefined ? 0.004 : opts.minAreaFrac;
    const { lab } = kmeans(rgba, w, h, K, opts.seed), sm = modeFilter(lab, w, h, K), c0 = components(sm, w, h), m = mergeSmall(c0.comp, c0.areas, w, h, Math.max(4, Math.round(w * h * minFrac)), maxLayers);
    const reg = []; for (let i = 1; i <= m.count; i++) reg.push({ id: i, area: m.areas[i], r: 0, g: 0, b: 0, x0: w, y0: h, x1: -1, y1: -1 });
    for (let i = 0; i < w * h; i++) { const R = reg[m.comp[i] - 1], o = i * 4, x = i % w, y = (i - x) / w; R.r += rgba[o]; R.g += rgba[o + 1]; R.b += rgba[o + 2]; if (x < R.x0) R.x0 = x; if (x > R.x1) R.x1 = x; if (y < R.y0) R.y0 = y; if (y > R.y1) R.y1 = y; }
    for (const R of reg) { R.color = [Math.round(R.r / R.area), Math.round(R.g / R.area), Math.round(R.b / R.area)]; R.bbox = [R.x0, R.y0, R.x1 - R.x0 + 1, R.y1 - R.y0 + 1]; delete R.r; delete R.g; delete R.b; delete R.x0; delete R.y0; delete R.x1; delete R.y1; }
    let bgId = 1, ba = -1; for (const R of reg) { const border = R.bbox[0] === 0 || R.bbox[1] === 0 || R.bbox[0] + R.bbox[2] === w || R.bbox[1] + R.bbox[3] === h; const sc = R.area * (border ? 2 : 1); if (sc > ba) { ba = sc; bgId = R.id; } }
    return { map: m.comp, regions: reg, bgId };
  }
  /* ---------------------------------------------------------------- layers (stored cropped to their bounding box) */
  /* bgIds: region ids that count as background. Layers partition every non-background pixel (grown 2px so edge fringes stay with the layer). */
  function build(rgba, w, h, seg, bgIds, opts = {}) {
    const n = w * h, bgSet = new Set(bgIds), lab = new Int32Array(n); for (let i = 0; i < n; i++) lab[i] = bgSet.has(seg.map[i]) ? 0 : seg.map[i];
    const grow = opts.grow === undefined ? 2 : opts.grow;
    for (let r = 0; r < grow; r++) { const cp = lab.slice(); for (let i = 0; i < n; i++) { if (lab[i]) continue; const x = i % w, y = (i - x) / w; let v = 0;
      if (x > 0 && cp[i - 1]) v = cp[i - 1]; else if (x < w - 1 && cp[i + 1]) v = cp[i + 1]; else if (y > 0 && cp[i - w]) v = cp[i - w]; else if (y < h - 1 && cp[i + w]) v = cp[i + w]; if (v) lab[i] = v; } }
    const hole = new Uint8Array(n); let holeN = 0; for (let i = 0; i < n; i++) if (lab[i]) { hole[i] = 1; holeN++; }
    let bg = new Uint8ClampedArray(rgba), method = 'none';
    if (holeN && holeN < n * 0.97) { const params = { engine: opts.engine || 'adaptive', radius: 3, mask_dilate: 0, patch_size: 9, source_stride: 2, max_hole_pixels: opts.maxHolePixels || 30000, seed: 1 }; const r = E.fillRegion(rgba, w, h, hole, params, null); bg = new Uint8ClampedArray(rgba); for (let i = 0; i < n; i++) if (hole[i]) { const o = i * 4; bg[o] = r.fill[o]; bg[o + 1] = r.fill[o + 1]; bg[o + 2] = r.fill[o + 2]; bg[o + 3] = 255; } method = r.choice; }
    else if (holeN) { for (let i = 0; i < n; i++) if (hole[i]) { const o = i * 4; bg[o] = bg[o + 1] = bg[o + 2] = 128; bg[o + 3] = 255; } method = 'flat grey (almost everything was moved to layers)'; }
    const box = new Map(); for (let i = 0; i < n; i++) { const id = lab[i]; if (!id) continue; const x = i % w, y = (i - x) / w; let b = box.get(id); if (!b) { b = { id, x0: x, y0: y, x1: x, y1: y, area: 0 }; box.set(id, b); } if (x < b.x0) b.x0 = x; if (x > b.x1) b.x1 = x; if (y < b.y0) b.y0 = y; if (y > b.y1) b.y1 = y; b.area++; }
    const order = [...box.values()].sort((a, b) => b.area - a.area), idx = new Map(); order.forEach((b, k) => idx.set(b.id, k));
    const layers = order.map((b, k) => { const R = seg.regions[b.id - 1] || (seg.extra && seg.extra[b.id]); return { id: b.id, name: (R && R.name) || 'Layer ' + (k + 1), x: b.x0, y: b.y0, w: b.x1 - b.x0 + 1, h: b.y1 - b.y0 + 1, rgba: null, area: b.area, color: R ? R.color : [0, 0, 0], text: (R && R.text) || null, visible: true, dx: 0, dy: 0, scale: 1 }; });
    for (const L of layers) L.rgba = new Uint8ClampedArray(L.w * L.h * 4);
    for (let i = 0; i < n; i++) { const id = lab[i]; if (!id) continue; const L = layers[idx.get(id)], x = i % w, y = (i - x) / w, o = i * 4, q = ((y - L.y) * L.w + (x - L.x)) * 4; L.rgba[q] = rgba[o]; L.rgba[q + 1] = rgba[o + 1]; L.rgba[q + 2] = rgba[o + 2]; L.rgba[q + 3] = rgba[o + 3] === 0 ? 0 : 255; }
    return { bg, layers, method, holeFraction: holeN / n };
  }
  /* The layer as placed on the canvas after its move/resize (scale is about the layer's own centre). Identity transforms return the stored pixels. */
  function placed(L) {
    const dx = Math.round(L.dx || 0), dy = Math.round(L.dy || 0), s = L.scale || 1;
    if (s === 1) return { x: L.x + dx, y: L.y + dy, w: L.w, h: L.h, rgba: L.rgba };
    const nw = Math.max(1, Math.round(L.w * s)), nh = Math.max(1, Math.round(L.h * s)), cx = L.x + L.w / 2 + dx, cy = L.y + L.h / 2 + dy, nx = Math.round(cx - nw / 2), ny = Math.round(cy - nh / 2), out = new Uint8ClampedArray(nw * nh * 4), p = L.rgba;
    for (let y = 0; y < nh; y++) { const sy = Math.min(L.h - 1, Math.max(0, (y + 0.5) / s - 0.5)), y0 = Math.floor(sy), y1 = Math.min(L.h - 1, y0 + 1), fy = sy - y0;
      for (let x = 0; x < nw; x++) { const sx = Math.min(L.w - 1, Math.max(0, (x + 0.5) / s - 0.5)), x0 = Math.floor(sx), x1 = Math.min(L.w - 1, x0 + 1), fx = sx - x0; let a = 0, r = 0, g = 0, b = 0;
        for (const [xx, yy, wt] of [[x0, y0, (1 - fx) * (1 - fy)], [x1, y0, fx * (1 - fy)], [x0, y1, (1 - fx) * fy], [x1, y1, fx * fy]]) { const o = (yy * L.w + xx) * 4, al = p[o + 3] * wt; a += al; r += p[o] * al; g += p[o + 1] * al; b += p[o + 2] * al; }
        const q = (y * nw + x) * 4; if (a > 0) { out[q] = r / a; out[q + 1] = g / a; out[q + 2] = b / a; out[q + 3] = a; } } }
    return { x: nx, y: ny, w: nw, h: nh, rgba: out };
  }
  function composite(bg, layers, w, h) {
    const out = new Uint8ClampedArray(bg);
    for (const L of layers) { if (!L.visible) continue; const P = placed(L), p = P.rgba;
      for (let y = Math.max(0, -P.y); y < Math.min(P.h, h - P.y); y++) for (let x = Math.max(0, -P.x); x < Math.min(P.w, w - P.x); x++) { const q = (y * P.w + x) * 4, a = p[q + 3]; if (!a) continue; const o = ((P.y + y) * w + P.x + x) * 4;
        if (a === 255) { out[o] = p[q]; out[o + 1] = p[q + 1]; out[o + 2] = p[q + 2]; out[o + 3] = 255; } else { const f = a / 255; out[o] = out[o] * (1 - f) + p[q] * f; out[o + 1] = out[o + 1] * (1 - f) + p[q + 1] * f; out[o + 2] = out[o + 2] * (1 - f) + p[q + 2] * f; out[o + 3] = 255; } } }
    return out;
  }
  /* full-canvas copy of a placed layer (for tools that want every layer the same size) */
  function flatten(L, w, h) { const P = placed(L), out = new Uint8ClampedArray(w * h * 4); for (let y = Math.max(0, -P.y); y < Math.min(P.h, h - P.y); y++) for (let x = Math.max(0, -P.x); x < Math.min(P.w, w - P.x); x++) { const q = (y * P.w + x) * 4, o = ((P.y + y) * w + P.x + x) * 4; out[o] = P.rgba[q]; out[o + 1] = P.rgba[q + 1]; out[o + 2] = P.rgba[q + 2]; out[o + 3] = P.rgba[q + 3]; } return out; }
  /* carve a mask (e.g. from an AI model or OCR) out of the existing regions into a new region/layer */
  function addMaskRegion(seg, mask, w, h, name, color, text) {
    const id = seg.regions.length + 1 + (seg.extra ? Object.keys(seg.extra).length : 0) + 1000; seg.extra = seg.extra || {}; let n = 0, x0 = w, y0 = h, x1 = -1, y1 = -1;
    for (let i = 0; i < w * h; i++) if (mask[i]) { seg.map[i] = id; n++; const x = i % w, y = (i - x) / w; if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
    if (!n) return null; seg.extra[id] = { id, name, area: n, color: color || [0, 0, 0], bbox: [x0, y0, x1 - x0 + 1, y1 - y0 + 1], text: text || null }; return id;
  }
  /* re-run the colour splitter inside ONE layer (for pieces that stayed grouped). Returns the new region ids (empty if it found nothing to split). */
  function splitLayer(seg, layer, rgbaFull, w, h, opts = {}) {
    const lw = layer.w, lh = layer.h, crop = new Uint8ClampedArray(lw * lh * 4), inside = new Uint8Array(lw * lh);
    for (let y = 0; y < lh; y++) for (let x = 0; x < lw; x++) { const i = y * lw + x, o = ((layer.y + y) * w + layer.x + x) * 4; if (seg.map[(layer.y + y) * w + layer.x + x] === layer.id) { inside[i] = 1; crop[i * 4] = rgbaFull[o]; crop[i * 4 + 1] = rgbaFull[o + 1]; crop[i * 4 + 2] = rgbaFull[o + 2]; } else { crop[i * 4] = 255; crop[i * 4 + 1] = 0; crop[i * 4 + 2] = 255; } crop[i * 4 + 3] = 255; }
    const sub = segment(crop, lw, lh, { colors: opts.colors || 6, maxLayers: opts.maxLayers || 6, minAreaFrac: opts.minAreaFrac === undefined ? 0.01 : opts.minAreaFrac, seed: 11 }), cnt = new Map();
    for (let i = 0; i < lw * lh; i++) { const r = sub.map[i]; let c = cnt.get(r); if (!c) { c = [0, 0]; cnt.set(r, c); } c[0]++; if (inside[i]) c[1]++; }
    const good = [...cnt].filter(([, c]) => c[1] / c[0] > 0.5 && c[1] > 8).map(([r]) => r); if (good.length < 2) return [];
    const ids = []; good.forEach((r, k) => { if (k === 0) return; const m = new Uint8Array(w * h); let n = 0, cr = 0, cg = 0, cb = 0; for (let y = 0; y < lh; y++) for (let x = 0; x < lw; x++) { const i = y * lw + x; if (inside[i] && sub.map[i] === r) { const gi = (layer.y + y) * w + layer.x + x; m[gi] = 1; n++; cr += rgbaFull[gi * 4]; cg += rgbaFull[gi * 4 + 1]; cb += rgbaFull[gi * 4 + 2]; } }
      if (n) ids.push(addMaskRegion(seg, m, w, h, layer.name + ' part ' + (k + 1), [Math.round(cr / n), Math.round(cg / n), Math.round(cb / n)])); }); return ids.filter(Boolean);
  }
  /* scene description (one object per layer, bottom to top) for other tools */
  function manifest(w, h, layers, hasBg = true) {
    const out = []; if (hasBg) out.push({ id: 'background', type: 'background', name: 'Background (rebuilt)', x: 0, y: 0, width: w, height: h, zIndex: 0, visible: true, asset: '00-background-rebuilt.png' });
    layers.forEach((L, i) => { const P = placed(L); out.push({ id: 'layer-' + (i + 1), type: L.text ? 'text' : 'image', name: L.name, x: P.x, y: P.y, width: P.w, height: P.h, zIndex: i + 1, visible: L.visible, ...(L.text ? { text: L.text } : {}), asset: `${String(i + 1).padStart(2, '0')}-${L.name.replace(/[^\p{L}\p{N} ._-]/gu, '').trim().replace(/ +/g, '-') || 'layer'}.png` }); });
    return { version: 1, generator: 'AI Clean Studio · Magic Layers', canvas: { width: w, height: h }, layers: out };
  }
  /* ---------------------------------------------------------------- byte helpers */
  const CRC = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
  function crc32(u8) { let c = 0xFFFFFFFF; for (let i = 0; i < u8.length; i++) c = CRC[(c ^ u8[i]) & 255] ^ (c >>> 8); return (c ^ 0xFFFFFFFF) >>> 0; }
  const te = new TextEncoder(), cat = (parts) => { let t = 0; for (const p of parts) t += p.length; const o = new Uint8Array(t); let k = 0; for (const p of parts) { o.set(p, k); k += p.length; } return o; };
  const b64 = u8 => { if (typeof Buffer !== 'undefined') return Buffer.from(u8.buffer, u8.byteOffset, u8.length).toString('base64'); let s = ''; for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000)); return btoa(s); };
  const esc = s => String(s).replace(/[<>&"']/g, c => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' }[c]));
  async function deflate(u8) { const cs = new CompressionStream('deflate'); const w = cs.writable.getWriter(); w.write(u8); w.close(); return new Uint8Array(await new Response(cs.readable).arrayBuffer()); }
  /* ---------------------------------------------------------------- ZIP (store only) + OpenRaster */
  function zip(files) {
    const parts = [], cd = []; let off = 0; const d = new Date(), dt = ((d.getFullYear() - 1980) << 9 | (d.getMonth() + 1) << 5 | d.getDate()) & 0xFFFF, tm = (d.getHours() << 11 | d.getMinutes() << 5 | (d.getSeconds() >> 1)) & 0xFFFF;
    for (const f of files) { const nm = te.encode(f.name), crc = crc32(f.data), h = new DataView(new ArrayBuffer(30)); h.setUint32(0, 0x04034b50, true); h.setUint16(4, 20, true); h.setUint16(6, 0x0800, true); h.setUint16(10, tm, true); h.setUint16(12, dt, true); h.setUint32(14, crc, true); h.setUint32(18, f.data.length, true); h.setUint32(22, f.data.length, true); h.setUint16(26, nm.length, true);
      parts.push(new Uint8Array(h.buffer), nm, f.data);
      const c = new DataView(new ArrayBuffer(46)); c.setUint32(0, 0x02014b50, true); c.setUint16(4, 20, true); c.setUint16(6, 20, true); c.setUint16(8, 0x0800, true); c.setUint16(12, tm, true); c.setUint16(14, dt, true); c.setUint32(16, crc, true); c.setUint32(20, f.data.length, true); c.setUint32(24, f.data.length, true); c.setUint16(28, nm.length, true); c.setUint32(42, off, true); cd.push(new Uint8Array(c.buffer), nm);
      off += 30 + nm.length + f.data.length; }
    let cdLen = 0; for (const p of cd) cdLen += p.length; const end = new DataView(new ArrayBuffer(22)); end.setUint32(0, 0x06054b50, true); end.setUint16(8, files.length, true); end.setUint16(10, files.length, true); end.setUint32(12, cdLen, true); end.setUint32(16, off, true);
    return cat([...parts, ...cd, new Uint8Array(end.buffer)]);
  }
  /* pngs: {bg, layers:[{name,visible,x,y,w,h,data}] bottom->top (data = PNG of the placed layer, cropped), merged, thumb}. ORA lists the top layer first. */
  function ora(w, h, pngs) {
    const all = pngs.layers.map((L, i) => ({ ...L, file: `data/layer${i + 1}.png` })).reverse(), rows = all.map(L => `    <layer name="${esc(L.name)}" src="${L.file}" x="${L.x}" y="${L.y}" opacity="1.0" visibility="${L.visible ? 'visible' : 'hidden'}" composite-op="svg:src-over"/>`);
    rows.push('    <layer name="Background (rebuilt)" src="data/background.png" x="0" y="0" opacity="1.0" visibility="visible" composite-op="svg:src-over"/>');
    const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<image version="0.0.3" w="${w}" h="${h}">\n  <stack>\n${rows.join('\n')}\n  </stack>\n</image>\n`;
    const files = [{ name: 'mimetype', data: te.encode('image/openraster') }, { name: 'stack.xml', data: te.encode(xml) }, { name: 'data/background.png', data: pngs.bg }];
    pngs.layers.forEach((L, i) => files.push({ name: `data/layer${i + 1}.png`, data: L.data })); files.push({ name: 'mergedimage.png', data: pngs.merged }, { name: 'Thumbnails/thumbnail.png', data: pngs.thumb });
    return zip(files);
  }
  /* ZIP for Canva etc.: every PNG is canvas-sized (pngs.layers[i].full) so they stack at 0,0 */
  function layerZip(pngs, w, h) {
    const files = [{ name: '00-background-rebuilt.png', data: pngs.bg }];
    pngs.layers.forEach((L, i) => files.push({ name: `${String(i + 1).padStart(2, '0')}-${L.name.replace(/[^\p{L}\p{N} ._-]/gu, '').trim().replace(/ +/g, '-') || 'layer'}.png`, data: L.full }));
    files.push({ name: 'preview.png', data: pngs.merged }, ...(pngs.manifest ? [{ name: 'layers.json', data: te.encode(JSON.stringify(pngs.manifest, null, 2)) }] : []), { name: 'README.txt', data: te.encode(`AI Clean Studio · Magic Layers\nCanvas ${w}x${h}px. Every PNG is the same size, so stack them at 0,0 (bottom to top: 00, 01, 02...).\nThe background was rebuilt with classical inpainting and may look smooth under large layers.\nTo use in Canva: upload all PNGs, add the background first, then place each layer at the top-left corner.\n`) });
    return zip(files);
  }
  /* ---------------------------------------------------------------- SVG (each layer an embedded PNG, hidden layers display:none) */
  function svg(w, h, pngs) {
    const rows = [`  <g id="background"><image x="0" y="0" width="${w}" height="${h}" href="data:image/png;base64,${b64(pngs.bg)}"/></g>`];
    pngs.layers.forEach((L, i) => rows.push(`  <g id="layer-${i + 1}" data-name="${esc(L.name)}"${L.visible ? '' : ' display="none"'}><image x="${L.x}" y="${L.y}" width="${L.w}" height="${L.h}" href="data:image/png;base64,${b64(L.data)}"/></g>`));
    return te.encode(`<?xml version="1.0" encoding="UTF-8"?>\n<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">\n${rows.join('\n')}\n</svg>\n`);
  }
  /* ---------------------------------------------------------------- PSD (8-bit RGB, one raster layer each, raw channels) */
  function psd(w, h, data) { // data: {layers:[{name,visible,x,y,w,h,rgba}] bottom->top INCLUDING background first, merged:RGBA}
    const u16 = v => { const b = new Uint8Array(2); new DataView(b.buffer).setUint16(0, v & 0xFFFF); return b; }, i16 = v => { const b = new Uint8Array(2); new DataView(b.buffer).setInt16(0, v); return b; }, u32 = v => { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, v >>> 0); return b; }, i32 = v => { const b = new Uint8Array(4); new DataView(b.buffer).setInt32(0, v); return b; };
    const hdr = cat([te.encode('8BPS'), u16(1), new Uint8Array(6), u16(3), u32(h), u32(w), u16(8), u16(3)]); // 3 colour channels in the merged image
    const recs = [], chans = [];
    for (const L of data.layers) {
      const n = L.w * L.h, ch = [new Uint8Array(n), new Uint8Array(n), new Uint8Array(n), new Uint8Array(n)]; for (let i = 0; i < n; i++) { ch[0][i] = L.rgba[i * 4]; ch[1][i] = L.rgba[i * 4 + 1]; ch[2][i] = L.rgba[i * 4 + 2]; ch[3][i] = L.rgba[i * 4 + 3]; }
      const ids = [0, 1, 2, -1], nameB = te.encode(L.name.replace(/[^\x20-\x7e]/g, '?').slice(0, 31)), pas = cat([new Uint8Array([nameB.length]), nameB]), pad = new Uint8Array((4 - (pas.length % 4)) % 4), extra = cat([u32(0), u32(0), pas, pad]);
      recs.push(cat([i32(L.y), i32(L.x), i32(L.y + L.h), i32(L.x + L.w), u16(4), ...ids.map((id, k) => cat([i16(id), u32(2 + n)])), te.encode('8BIM'), te.encode('norm'), new Uint8Array([255, 0, L.visible ? 0 : 2, 0]), u32(extra.length), extra]));
      for (const c of ch) chans.push(cat([u16(0), c]));
    }
    let li = cat([i16(data.layers.length), ...recs, ...chans]); if (li.length % 2) li = cat([li, new Uint8Array(1)]);
    const lmi = cat([u32(li.length), li, u32(0)]), n = w * h, planes = [new Uint8Array(n), new Uint8Array(n), new Uint8Array(n)]; for (let i = 0; i < n; i++) { planes[0][i] = data.merged[i * 4]; planes[1][i] = data.merged[i * 4 + 1]; planes[2][i] = data.merged[i * 4 + 2]; }
    return cat([hdr, u32(0), u32(0), u32(lmi.length), lmi, u16(0), ...planes]);
  }
  /* ---------------------------------------------------------------- PDF (layers = optional-content groups, so Acrobat/Preview-compatible viewers can toggle them) */
  /* copy of an RGBA layer whose fully transparent pixels take the colour of the nearest opaque neighbour (2px), so viewers that smooth images at the edge do not blend in black */
  function bleed(rgba, w, h, r = 3) {
    const out = new Uint8ClampedArray(rgba); let cur = new Uint8Array(w * h); for (let i = 0; i < w * h; i++) cur[i] = rgba[i * 4 + 3] ? 1 : 0;
    for (let k = 0; k < r; k++) { const nxt = cur.slice(); for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const i = y * w + x; if (cur[i]) continue; let j = -1; if (x > 0 && cur[i - 1]) j = i - 1; else if (x < w - 1 && cur[i + 1]) j = i + 1; else if (y > 0 && cur[i - w]) j = i - w; else if (y < h - 1 && cur[i + w]) j = i + w; if (j >= 0) { out[i * 4] = out[j * 4]; out[i * 4 + 1] = out[j * 4 + 1]; out[i * 4 + 2] = out[j * 4 + 2]; nxt[i] = 1; } } cur = nxt; }
    return out;
  }
  async function pdf(w, h, data) { // data.layers bottom->top incl. background first: {name,visible,x,y,w,h,rgba}
    const objs = []; const add = body => { objs.push(body); return objs.length; }; const enc = s => te.encode(s);
    const catalogId = add(null), pagesId = add(null), pageId = add(null), contentId = add(null); const ocgIds = [], imgIds = [], parts = [];
    for (const L of data.layers) { ocgIds.push(add(enc(`<< /Type /OCG /Name (${L.name.replace(/[^\x20-\x7e]/g, '?').replace(/[()\\]/g, '')}) >>`))); }
    for (const L of data.layers) { const n = L.w * L.h, rgb = new Uint8Array(n * 3), a = new Uint8Array(n), src = bleed(L.rgba, L.w, L.h); for (let i = 0; i < n; i++) { rgb[i * 3] = src[i * 4]; rgb[i * 3 + 1] = src[i * 4 + 1]; rgb[i * 3 + 2] = src[i * 4 + 2]; a[i] = L.rgba[i * 4 + 3]; }
      const dRgb = await deflate(rgb), dA = await deflate(a); const smId = add(cat([enc(`<< /Type /XObject /Subtype /Image /Width ${L.w} /Height ${L.h} /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /FlateDecode /Length ${dA.length} >>\nstream\n`), dA, enc('\nendstream')]));
      imgIds.push(add(cat([enc(`<< /Type /XObject /Subtype /Image /Width ${L.w} /Height ${L.h} /ColorSpace /DeviceRGB /BitsPerComponent 8 /SMask ${smId} 0 R /Filter /FlateDecode /Length ${dRgb.length} >>\nstream\n`), dRgb, enc('\nendstream')]))); }
    const ops = data.layers.map((L, i) => `/OC /oc${i} BDC q ${L.w} 0 0 ${L.h} ${L.x} ${h - L.y - L.h} cm /im${i} Do Q EMC`).join('\n'), cb = enc(ops);
    objs[contentId - 1] = cat([enc(`<< /Length ${cb.length} >>\nstream\n`), cb, enc('\nendstream')]);
    objs[pageId - 1] = enc(`<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [0 0 ${w} ${h}] /Contents ${contentId} 0 R /Resources << /XObject << ${imgIds.map((id, i) => `/im${i} ${id} 0 R`).join(' ')} >> /Properties << ${ocgIds.map((id, i) => `/oc${i} ${id} 0 R`).join(' ')} >> >> >>`);
    objs[pagesId - 1] = enc(`<< /Type /Pages /Kids [${pageId} 0 R] /Count 1 >>`);
    const off = data.layers.map((L, i) => L.visible ? null : ocgIds[i]).filter(Boolean);
    objs[catalogId - 1] = enc(`<< /Type /Catalog /Pages ${pagesId} 0 R /OCProperties << /OCGs [${ocgIds.map(i => i + ' 0 R').join(' ')}] /D << /Order [${[...ocgIds].reverse().map(i => i + ' 0 R').join(' ')}] /OFF [${off.map(i => i + ' 0 R').join(' ')}] >> >> >>`);
    const out = [enc('%PDF-1.5\n%\xe2\xe3\xcf\xd3\n')], xref = []; let pos = out[0].length;
    objs.forEach((o, i) => { xref.push(pos); const b = cat([enc(`${i + 1} 0 obj\n`), o, enc('\nendobj\n')]); out.push(b); pos += b.length; });
    const xr = `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n` + xref.map(x => String(x).padStart(10, '0') + ' 00000 n \n').join('') + `trailer\n<< /Size ${objs.length + 1} /Root ${catalogId} 0 R >>\nstartxref\n${pos}\n%%EOF\n`; out.push(enc(xr)); return cat(out);
  }
  return { segment, splitLayer, manifest, build, placed, composite, flatten, addMaskRegion, zip, ora, layerZip, svg, psd, pdf, crc32 };
}
if (typeof module !== 'undefined' && module.exports) module.exports = { makeLayers };
