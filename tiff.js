/* Minimal TIFF decoder for browsers that cannot open TIFF natively (Chrome, Firefox, Edge).
   Supports: strips, 8/16-bit, grey / RGB / RGBA / palette, uncompressed, PackBits, LZW, Deflate, predictor 2, either byte order.
   Not supported (reports a clear error): tiled TIFFs, CMYK/Lab, JPEG-in-TIFF, multi-page beyond the first image. */
(function (root) {
  'use strict';
  class TiffError extends Error {}
  const fail = m => { throw new TiffError(m); };
  function lzw(src, expect) {
    const out = new Uint8Array(expect); let o = 0, bits = 0, nb = 0, p = 0, width = 9, next = 258, prev = -1;
    const pre = new Int32Array(4096), suf = new Uint8Array(4096), len = new Uint16Array(4096); const tmp = new Uint8Array(4096);
    const reset = () => { width = 9; next = 258; prev = -1; };
    function emit(code) { let n = 0; if (code < 256) { tmp[n++] = code; } else { let c = code; while (c >= 258) { tmp[n++] = suf[c]; c = pre[c]; } tmp[n++] = c; } for (let i = n - 1; i >= 0 && o < expect; i--) out[o++] = tmp[i]; return tmp[n - 1]; }
    while (o < expect) {
      while (nb < width) { if (p >= src.length) return out; bits = (bits << 8) | src[p++]; nb += 8; } 
      const code = (bits >>> (nb - width)) & ((1 << width) - 1); nb -= width; bits &= (1 << nb) - 1;
      if (code === 257) break; if (code === 256) { reset(); continue; }
      if (prev === -1) { emit(code); prev = code; continue; }
      let first;
      if (code < next) first = emit(code);
      else { const t = o; let c = prev; while (c >= 258) c = pre[c]; first = c; emit(prev); if (o < expect) out[o++] = first; void t; }
      if (next < 4096) { pre[next] = prev; suf[next] = first; len[next] = 0; next++; }
      if (next + 1 >= 1 << width && width < 12) width++;
      prev = code;
    }
    return out;
  }
  function packbits(src, expect) { const out = new Uint8Array(expect); let i = 0, o = 0; while (i < src.length && o < expect) { const n = (src[i++] << 24) >> 24; if (n >= 0) { for (let k = 0; k <= n && o < expect; k++) out[o++] = src[i++]; } else if (n !== -128) { const v = src[i++]; for (let k = 0; k < 1 - n && o < expect; k++) out[o++] = v; } } return out; }
  async function inflate(src, expect) { const ds = new DecompressionStream('deflate'); const buf = await new Response(new Blob([src]).stream().pipeThrough(ds)).arrayBuffer(); const u = new Uint8Array(buf); if (u.length >= expect) return u.subarray(0, expect); const out = new Uint8Array(expect); out.set(u); return out; }

  async function decode(arrayBuffer) {
    const dv = new DataView(arrayBuffer), u8 = new Uint8Array(arrayBuffer); if (u8.length < 16) fail('The TIFF file is too small to be valid.');
    const le = u8[0] === 0x49; if (!le && u8[0] !== 0x4d) fail('Not a TIFF file.'); const g16 = o => dv.getUint16(o, le), g32 = o => dv.getUint32(o, le);
    if (g16(2) !== 42) fail('Unsupported TIFF variant (BigTIFF is not supported).');
    let ifd = g32(4); if (ifd + 2 > u8.length) fail('The TIFF file is truncated.');
    const n = g16(ifd), tags = {}; const TS = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 6: 1, 7: 1, 8: 2, 9: 4, 10: 8, 11: 4, 12: 8 };
    for (let i = 0; i < n; i++) { const e = ifd + 2 + i * 12; if (e + 12 > u8.length) fail('The TIFF file is truncated.'); const tag = g16(e), type = g16(e + 2), cnt = g32(e + 4), sz = (TS[type] || 1) * cnt, off = sz <= 4 ? e + 8 : g32(e + 8);
      if (off + sz > u8.length) fail('The TIFF file is truncated.'); const vals = []; for (let k = 0; k < Math.min(cnt, 1 << 20); k++) vals.push(type === 3 ? g16(off + k * 2) : type === 4 ? g32(off + k * 4) : type === 1 ? u8[off + k] : 0); tags[tag] = vals; }
    const one = (t, d) => (tags[t] ? tags[t][0] : d);
    const W = one(256), H = one(257), bps = tags[258] || [1], comp = one(259, 1), photo = one(262), spp = one(277, 1), rps = one(278, H), planar = one(284, 1), pred = one(317, 1), extra = tags[338] || [];
    if (!W || !H) fail('The TIFF has no usable image size.'); if (W * H > 120e6) fail('The TIFF is too large to open in the browser.');
    if (tags[324] || tags[322]) fail('Tiled TIFF files are not supported. Convert the image to PNG or JPG first.');
    if (planar !== 1) fail('Planar TIFF files are not supported. Convert the image to PNG or JPG first.');
    if (![1, 5, 8, 32946, 32773].includes(comp)) fail('This TIFF uses a compression (' + comp + ') the browser decoder does not support. Convert the image to PNG or JPG first.');
    const bits = bps[0]; if (bits !== 8 && bits !== 16 && !(bits === 1 && spp === 1)) fail('Only 1-, 8- and 16-bit TIFFs are supported.');
    if (![0, 1, 2, 3].includes(photo)) fail('This TIFF colour model (CMYK/Lab/YCbCr) is not supported. Convert the image to PNG or JPG first.');
    const offs = tags[273], cnts = tags[279]; if (!offs || !cnts) fail('The TIFF has no image data.');
    const bpp = bits === 16 ? 2 : 1, rowBytes = bits === 1 ? Math.ceil(W / 8) : W * spp * bpp, img = new Uint8ClampedArray(W * H * 4), pal = tags[320];
    let y = 0;
    for (let s = 0; s < offs.length && y < H; s++) {
      const rows = Math.min(rps, H - y), expect = rows * rowBytes, chunk = u8.subarray(offs[s], offs[s] + cnts[s]); if (offs[s] + cnts[s] > u8.length) fail('The TIFF file is truncated.');
      let d = comp === 1 ? chunk : comp === 5 ? lzw(chunk, expect) : comp === 32773 ? packbits(chunk, expect) : await inflate(chunk, expect);
      if (d.length < expect) { const t = new Uint8Array(expect); t.set(d); d = t; }
      if (pred === 2 && bits === 8) for (let r = 0; r < rows; r++) for (let x = spp; x < W * spp; x++) d[r * rowBytes + x] = (d[r * rowBytes + x] + d[r * rowBytes + x - spp]) & 255;
      for (let r = 0; r < rows; r++) for (let x = 0; x < W; x++) {
        const o = ((y + r) * W + x) * 4, i = r * rowBytes; let v = [0, 0, 0], a = 255;
        const px = k => bits === 16 ? (le ? d[i + (x * spp + k) * 2 + 1] : d[i + (x * spp + k) * 2]) : d[i + x * spp + k];
        if (bits === 1) { let b = (d[i + (x >> 3)] >> (7 - (x & 7))) & 1; if (photo === 0) b = 1 - b; b *= 255; v = [b, b, b]; }
        else if (photo === 3 && pal) { const idx = d[i + x * spp], m = pal.length / 3; v = [pal[idx] >> 8, pal[m + idx] >> 8, pal[2 * m + idx] >> 8]; }
        else if (spp >= 3 && photo === 2) { v = [px(0), px(1), px(2)]; if (spp >= 4 && extra.length) a = px(3); }
        else { let g = px(0); if (photo === 0) g = 255 - g; v = [g, g, g]; if (spp >= 2 && extra.length) a = px(1); }
        img[o] = v[0]; img[o + 1] = v[1]; img[o + 2] = v[2]; img[o + 3] = a;
      }
      y += rows;
    }
    return { width: W, height: H, data: img };
  }
  root.TiffDecoder = { decode, TiffError };
})(typeof window !== 'undefined' ? window : globalThis);
