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
  /* ---------------------------------------------------------------- layers */
  /* regionsToBackground: ids that count as background. Returns {bg:RGBA full image, layers:[{id,name,rgba,bbox,area,color}], coverage} where
     layers partition every non-background pixel (1px growth so edge fringes belong to a layer, not the background). */
  function build(rgba, w, h, seg, bgIds, opts = {}) {
    const n = w * h, bgSet = new Set(bgIds), lab = new Int32Array(n); for (let i = 0; i < n; i++) lab[i] = bgSet.has(seg.map[i]) ? 0 : seg.map[i];
    const grow = opts.grow === undefined ? 2 : opts.grow;
    for (let r = 0; r < grow; r++) { const cp = lab.slice(); for (let i = 0; i < n; i++) { if (lab[i]) continue; const x = i % w, y = (i - x) / w; let v = 0;
      if (x > 0 && cp[i - 1]) v = cp[i - 1]; else if (x < w - 1 && cp[i + 1]) v = cp[i + 1]; else if (y > 0 && cp[i - w]) v = cp[i - w]; else if (y < h - 1 && cp[i + w]) v = cp[i + w]; if (v) lab[i] = v; } }
    const hole = new Uint8Array(n); let holeN = 0; for (let i = 0; i < n; i++) if (lab[i]) { hole[i] = 1; holeN++; }
    let bg = new Uint8ClampedArray(rgba), method = 'none';
    if (holeN && holeN < n * 0.97) { const params = { engine: opts.engine || 'adaptive', radius: 3, mask_dilate: 0, patch_size: 9, source_stride: 2, max_hole_pixels: opts.maxHolePixels || 30000, seed: 1 }; const r = E.fillRegion(rgba, w, h, hole, params, null); bg = new Uint8ClampedArray(rgba); for (let i = 0; i < n; i++) if (hole[i]) { const o = i * 4; bg[o] = r.fill[o]; bg[o + 1] = r.fill[o + 1]; bg[o + 2] = r.fill[o + 2]; bg[o + 3] = 255; } method = r.choice; }
    else if (holeN) { for (let i = 0; i < n; i++) if (hole[i]) { const o = i * 4; bg[o] = bg[o + 1] = bg[o + 2] = 128; bg[o + 3] = 255; } method = 'flat grey (almost everything was moved to layers)'; }
    const layers = [], by = new Map(); for (let i = 0; i < n; i++) if (lab[i]) { let L = by.get(lab[i]); if (!L) { L = { id: lab[i], px: [] }; by.set(lab[i], L); } L.px.push(i); }
    const order = [...by.values()].sort((a, b) => b.px.length - a.px.length);
    order.forEach((L, k) => { const out = new Uint8ClampedArray(n * 4); let x0 = w, y0 = h, x1 = -1, y1 = -1; for (const i of L.px) { const o = i * 4; out[o] = rgba[o]; out[o + 1] = rgba[o + 1]; out[o + 2] = rgba[o + 2]; out[o + 3] = rgba[o + 3] === 0 ? 0 : 255; const x = i % w, y = (i - x) / w; if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
      const R = seg.regions[L.id - 1]; layers.push({ id: L.id, name: 'Layer ' + (k + 1), rgba: out, bbox: [x0, y0, x1 - x0 + 1, y1 - y0 + 1], area: L.px.length, color: R ? R.color : [0, 0, 0], visible: true }); });
    return { bg, layers, method, holeFraction: holeN / n };
  }
  /* bottom-to-top composite of background + visible layers */
  function composite(bg, layers, w, h) {
    const out = new Uint8ClampedArray(bg); for (const L of layers) { if (!L.visible) continue; const p = L.rgba; for (let i = 0; i < w * h; i++) { const o = i * 4, a = p[o + 3]; if (!a) continue; if (a === 255) { out[o] = p[o]; out[o + 1] = p[o + 1]; out[o + 2] = p[o + 2]; out[o + 3] = 255; } else { const f = a / 255; out[o] = out[o] * (1 - f) + p[o] * f; out[o + 1] = out[o + 1] * (1 - f) + p[o + 1] * f; out[o + 2] = out[o + 2] * (1 - f) + p[o + 2] * f; out[o + 3] = 255; } } }
    return out;
  }
  /* ---------------------------------------------------------------- ZIP (store only) + OpenRaster */
  const CRC = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
  function crc32(u8) { let c = 0xFFFFFFFF; for (let i = 0; i < u8.length; i++) c = CRC[(c ^ u8[i]) & 255] ^ (c >>> 8); return (c ^ 0xFFFFFFFF) >>> 0; }
  function zip(files) { // files: [{name, data:Uint8Array}] stored in order, no compression (PNG is already compressed)
    const enc = new TextEncoder(), parts = [], cd = []; let off = 0; const d = new Date(), dt = ((d.getFullYear() - 1980) << 9 | (d.getMonth() + 1) << 5 | d.getDate()) & 0xFFFF, tm = (d.getHours() << 11 | d.getMinutes() << 5 | (d.getSeconds() >> 1)) & 0xFFFF;
    for (const f of files) { const nm = enc.encode(f.name), crc = crc32(f.data), h = new DataView(new ArrayBuffer(30)); h.setUint32(0, 0x04034b50, true); h.setUint16(4, 20, true); h.setUint16(6, 0x0800, true); h.setUint16(8, 0, true); h.setUint16(10, tm, true); h.setUint16(12, dt, true); h.setUint32(14, crc, true); h.setUint32(18, f.data.length, true); h.setUint32(22, f.data.length, true); h.setUint16(26, nm.length, true); h.setUint16(28, 0, true);
      parts.push(new Uint8Array(h.buffer), nm, f.data);
      const c = new DataView(new ArrayBuffer(46)); c.setUint32(0, 0x02014b50, true); c.setUint16(4, 20, true); c.setUint16(6, 20, true); c.setUint16(8, 0x0800, true); c.setUint16(10, 0, true); c.setUint16(12, tm, true); c.setUint16(14, dt, true); c.setUint32(16, crc, true); c.setUint32(20, f.data.length, true); c.setUint32(24, f.data.length, true); c.setUint16(28, nm.length, true); c.setUint32(42, off, true); cd.push(new Uint8Array(c.buffer), nm);
      off += 30 + nm.length + f.data.length; }
    let cdLen = 0; for (const p of cd) cdLen += p.length; const end = new DataView(new ArrayBuffer(22)); end.setUint32(0, 0x06054b50, true); end.setUint16(8, files.length, true); end.setUint16(10, files.length, true); end.setUint32(12, cdLen, true); end.setUint32(16, off, true);
    const all = [...parts, ...cd, new Uint8Array(end.buffer)]; let total = 0; for (const p of all) total += p.length; const out = new Uint8Array(total); let o = 0; for (const p of all) { out.set(p, o); o += p.length; } return out;
  }
  const esc = s => String(s).replace(/[<>&"']/g, c => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' }[c]));
  /* pngs: {bg:Uint8Array, layers:[{name,visible,data:Uint8Array}] (bottom->top), merged, thumb}. ORA stacks list top layer first. */
  function ora(w, h, pngs) {
    const rows = []; const all = [...pngs.layers.map((L, i) => ({ ...L, file: `data/layer${i + 1}.png` }))].reverse();
    for (const L of all) rows.push(`    <layer name="${esc(L.name)}" src="${L.file}" x="0" y="0" opacity="1.0" visibility="${L.visible ? 'visible' : 'hidden'}" composite-op="svg:src-over"/>`);
    rows.push('    <layer name="Background (rebuilt)" src="data/background.png" x="0" y="0" opacity="1.0" visibility="visible" composite-op="svg:src-over"/>');
    const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<image version="0.0.3" w="${w}" h="${h}">\n  <stack>\n${rows.join('\n')}\n  </stack>\n</image>\n`, te = new TextEncoder();
    const files = [{ name: 'mimetype', data: te.encode('image/openraster') }, { name: 'stack.xml', data: te.encode(xml) }, { name: 'data/background.png', data: pngs.bg }];
    pngs.layers.forEach((L, i) => files.push({ name: `data/layer${i + 1}.png`, data: L.data })); files.push({ name: 'mergedimage.png', data: pngs.merged }, { name: 'Thumbnails/thumbnail.png', data: pngs.thumb });
    return zip(files);
  }
  function layerZip(pngs, w, h) {
    const te = new TextEncoder(), files = [{ name: '00-background-rebuilt.png', data: pngs.bg }];
    pngs.layers.forEach((L, i) => files.push({ name: `${String(i + 1).padStart(2, '0')}-${L.name.replace(/[^\p{L}\p{N} ._-]/gu, '').trim().replace(/ +/g, '-') || 'layer'}.png`, data: L.data }));
    files.push({ name: 'preview.png', data: pngs.merged }, { name: 'README.txt', data: te.encode(`AI Clean Studio · Magic Layers\nCanvas ${w}x${h}px. Every PNG is the same size, so stack them at 0,0 (bottom to top: 00, 01, 02...).\nLayers were split by colour, not by object. The background was rebuilt with classical inpainting and may look smooth under large layers.\nTo use in Canva: upload all PNGs, add the background first, then place each layer at the top-left corner.\n`) });
    return zip(files);
  }
  return { segment, build, composite, zip, ora, layerZip, crc32 };
}
if (typeof module !== 'undefined' && module.exports) module.exports = { makeLayers };
