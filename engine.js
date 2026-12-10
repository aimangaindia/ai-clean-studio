/* AI Clean Studio — in-browser image-restoration engine (pure JavaScript, no dependencies, no network).

   Everything lives inside makeEngine() so the SAME source runs in a Web Worker (via Function.toString) and on the
   main thread / in Node (tests). Pixel buffers are RGBA Uint8ClampedArray; masks are Uint8Array (non-zero = restore).

   What this is: classical computer-vision inpainting.
     - telea     : fast-marching diffusion inpainting (Telea 2004) — smooth areas, thin text, small logos
     - patch     : exemplar-based patch synthesis (Criminisi-style) — copies real texture from the surroundings
     - adaptive  : measures the texture around the selection and picks one of the two
   What it is NOT: a neural network. It cannot invent structure that is not nearby. */
function makeEngine() {
  'use strict';
  const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);

  /* ------------------------------------------------------------------ small image-processing helpers */
  function toGray(rgba, w, h) {
    const g = new Float32Array(w * h);
    for (let i = 0, j = 0; i < g.length; i++, j += 4) g[i] = 0.299 * rgba[j] + 0.587 * rgba[j + 1] + 0.114 * rgba[j + 2];
    return g;
  }
  /* separable sliding max / min with a rectangular kernel (kw x kh, odd or even), works for Uint8 and Float32 */
  function rectFilter(src, w, h, kw, kh, isMax) {
    const tmp = new src.constructor(src.length), out = new src.constructor(src.length);
    const rx = kw >> 1, ry = kh >> 1;
    for (let y = 0; y < h; y++) {
      const row = y * w;
      for (let x = 0; x < w; x++) {
        let m = isMax ? -Infinity : Infinity;
        const a = Math.max(0, x - rx), b = Math.min(w - 1, x + rx);
        for (let k = a; k <= b; k++) { const v = src[row + k]; if (isMax ? v > m : v < m) m = v; }
        tmp[row + x] = m;
      }
    }
    for (let x = 0; x < w; x++) {
      for (let y = 0; y < h; y++) {
        let m = isMax ? -Infinity : Infinity;
        const a = Math.max(0, y - ry), b = Math.min(h - 1, y + ry);
        for (let k = a; k <= b; k++) { const v = tmp[k * w + x]; if (isMax ? v > m : v < m) m = v; }
        out[y * w + x] = m;
      }
    }
    return out;
  }
  const dilateRect = (a, w, h, kw, kh) => rectFilter(a, w, h, kw, kh, true);
  const erodeRect = (a, w, h, kw, kh) => rectFilter(a, w, h, kw, kh, false);
  function dilateMask(mask, w, h, r) { if (r <= 0) return mask.slice(); return dilateRect(mask, w, h, 2 * r + 1, 2 * r + 1); }
  function gaussKernel(sigma) {
    const r = Math.max(1, Math.ceil(sigma * 3)), k = new Float32Array(2 * r + 1); let s = 0;
    for (let i = -r; i <= r; i++) { k[i + r] = Math.exp(-(i * i) / (2 * sigma * sigma)); s += k[i + r]; }
    for (let i = 0; i < k.length; i++) k[i] /= s; return k;
  }
  function gaussBlur(src, w, h, sigma) {
    const k = gaussKernel(sigma), r = (k.length - 1) >> 1, tmp = new Float32Array(src.length), out = new Float32Array(src.length);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      let s = 0; for (let i = -r; i <= r; i++) s += k[i + r] * src[y * w + clamp(x + i, 0, w - 1)]; tmp[y * w + x] = s;
    }
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      let s = 0; for (let i = -r; i <= r; i++) s += k[i + r] * tmp[clamp(y + i, 0, h - 1) * w + x]; out[y * w + x] = s;
    }
    return out;
  }
  function maskBBox(mask, w, h) {
    let x0 = w, y0 = h, x1 = -1, y1 = -1;
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (mask[y * w + x]) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
    return x1 < 0 ? null : { x0, y0, x1: x1 + 1, y1: y1 + 1 };
  }
  function ringOf(mask, w, h, inner, outer) {
    const a = dilateMask(mask, w, h, outer), b = dilateMask(mask, w, h, inner), r = new Uint8Array(w * h);
    for (let i = 0; i < r.length; i++) r[i] = a[i] && !b[i] ? 1 : 0; return r;
  }
  function meanStd(vals) {
    let n = 0, s = 0, s2 = 0; for (let i = 0; i < vals.length; i++) { n++; s += vals[i]; s2 += vals[i] * vals[i]; }
    if (!n) return { n: 0, mean: 0, std: 0 }; const m = s / n; return { n, mean: m, std: Math.sqrt(Math.max(0, s2 / n - m * m)) };
  }
  function highPassStd(gray, w, h, sel, sigma = 1.5) {
    const bl = gaussBlur(gray, w, h, sigma), v = []; for (let i = 0; i < sel.length; i++) if (sel[i]) v.push(gray[i] - bl[i]);
    return meanStd(v);
  }
  /* mulberry32 PRNG + Gaussian noise (deterministic: same seed -> same result) */
  function rng(seed) { let a = seed >>> 0; return () => { a = (a + 0x6D2B79F5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
  function gaussNoise(n, seed) { const r = rng(seed), o = new Float32Array(n); for (let i = 0; i < n; i++) { const u = Math.max(1e-9, r()), v = r(); o[i] = Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v); } return o; }

  /* ------------------------------------------------------------------ Telea fast-marching inpainting */
  function telea(img, w, h, mask, radius) {
    const N = w * h, KNOWN = 0, BAND = 1, INSIDE = 2, INF = 1e6;
    const flag = new Uint8Array(N), T = new Float32Array(N).fill(0);
    let any = false;
    for (let i = 0; i < N; i++) if (mask[i]) { flag[i] = INSIDE; T[i] = INF; any = true; }
    if (!any) return;
    // heap
    let hs = 0, hT = new Float32Array(1024), hI = new Int32Array(1024);
    const push = (t, idx) => {
      if (hs === hT.length) { const a = new Float32Array(hs * 2), b = new Int32Array(hs * 2); a.set(hT); b.set(hI); hT = a; hI = b; }
      let i = hs++; while (i > 0) { const p = (i - 1) >> 1; if (hT[p] <= t) break; hT[i] = hT[p]; hI[i] = hI[p]; i = p; } hT[i] = t; hI[i] = idx;
    };
    let popT = 0, popI = 0;
    const pop = () => {
      popT = hT[0]; popI = hI[0]; hs--; if (hs > 0) {
        const t = hT[hs], id = hI[hs]; let i = 0;
        for (;;) { let c = 2 * i + 1; if (c >= hs) break; if (c + 1 < hs && hT[c + 1] < hT[c]) c++; if (hT[c] >= t) break; hT[i] = hT[c]; hI[i] = hI[c]; i = c; }
        hT[i] = t; hI[i] = id;
      }
    };
    // initial band: known pixels 4-adjacent to the hole
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const i = y * w + x; if (flag[i] === INSIDE) continue;
      if ((x > 0 && flag[i - 1] === INSIDE) || (x < w - 1 && flag[i + 1] === INSIDE) || (y > 0 && flag[i - w] === INSIDE) || (y < h - 1 && flag[i + w] === INSIDE)) { flag[i] = BAND; T[i] = 0; push(0, i); }
    }
    const solve = (x1, y1, x2, y2) => {
      let sol = INF;
      if (x1 < 0 || y1 < 0 || x1 >= w || y1 >= h || x2 < 0 || y2 < 0 || x2 >= w || y2 >= h) {
        // out-of-image neighbours count as unknown
        const ok1 = !(x1 < 0 || y1 < 0 || x1 >= w || y1 >= h) && flag[y1 * w + x1] !== INSIDE;
        const ok2 = !(x2 < 0 || y2 < 0 || x2 >= w || y2 >= h) && flag[y2 * w + x2] !== INSIDE;
        if (ok1) return 1 + T[y1 * w + x1]; if (ok2) return 1 + T[y2 * w + x2]; return INF;
      }
      const f1 = flag[y1 * w + x1] !== INSIDE, f2 = flag[y2 * w + x2] !== INSIDE;
      if (f1) {
        const d1 = T[y1 * w + x1];
        if (f2) {
          const d2 = T[y2 * w + x2], r = Math.sqrt(Math.max(0, 2 - (d1 - d2) * (d1 - d2)));
          if (r >= d1 && r >= d2) return (d1 + d2 + r) / 2;
        }
        sol = 1 + d1;
      } else if (f2) sol = 1 + T[y2 * w + x2];
      return sol;
    };
    const rad = Math.max(1, Math.round(radius)), r2lim = rad * rad;
    const inb = (x, y) => x >= 0 && y >= 0 && x < w && y < h;
    const known = (x, y) => inb(x, y) && flag[y * w + x] !== INSIDE;
    const inpaintPixel = (x, y) => {
      const i = y * w + x; let gx = 0, gy = 0;
      if (known(x + 1, y)) gx = known(x - 1, y) ? (T[i + 1] - T[i - 1]) * 0.5 : T[i + 1] - T[i]; else if (known(x - 1, y)) gx = T[i] - T[i - 1];
      if (known(x, y + 1)) gy = known(x, y - 1) ? (T[i + w] - T[i - w]) * 0.5 : T[i + w] - T[i]; else if (known(x, y - 1)) gy = T[i] - T[i - w];
      let s0 = 0, s1 = 0, s2 = 0, sw = 0;
      for (let k = y - rad; k <= y + rad; k++) for (let l = x - rad; l <= x + rad; l++) {
        if (!inb(l, k)) continue; const ry = y - k, rx = x - l, d2 = rx * rx + ry * ry; if (d2 > r2lim || d2 === 0) continue;
        const ki = k * w + l; if (flag[ki] === INSIDE) continue;
        let dir = rx * gx + ry * gy; if (Math.abs(dir) <= 0.01) dir = 1e-6;
        const wgt = Math.abs((1 / (d2 * Math.sqrt(d2))) * (1 / (1 + Math.abs(T[ki] - T[i]))) * dir);
        const p = ki * 4; let g0x = 0, g0y = 0, g1x = 0, g1y = 0, g2x = 0, g2y = 0;
        const kx1 = known(l + 1, k), kx0 = known(l - 1, k), ky1 = known(l, k + 1), ky0 = known(l, k - 1);
        for (let c = 0; c < 3; c++) {
          let ax = 0, ay = 0;
          if (kx1) ax = kx0 ? (img[p + 4 + c] - img[p - 4 + c]) * 0.5 : img[p + 4 + c] - img[p + c]; else if (kx0) ax = img[p + c] - img[p - 4 + c];
          if (ky1) ay = ky0 ? (img[p + 4 * w + c] - img[p - 4 * w + c]) * 0.5 : img[p + 4 * w + c] - img[p + c]; else if (ky0) ay = img[p + c] - img[p - 4 * w + c];
          const v = img[p + c] + clamp(ax * rx + ay * ry, -4, 4); // capped: on noisy texture raw gradients would overshoot
          if (c === 0) s0 += wgt * v; else if (c === 1) s1 += wgt * v; else s2 += wgt * v;
        }
        sw += wgt;
      }
      if (sw > 0) { img[i * 4] = clamp(s0 / sw, 0, 255); img[i * 4 + 1] = clamp(s1 / sw, 0, 255); img[i * 4 + 2] = clamp(s2 / sw, 0, 255); }
    };
    while (hs > 0) {
      pop(); const idx = popI; if (flag[idx] === KNOWN) continue; flag[idx] = KNOWN;
      const x = idx % w, y = (idx / w) | 0;
      const nbs = [[x - 1, y], [x + 1, y], [x, y - 1], [x, y + 1]];
      for (const [nx, ny] of nbs) {
        if (!inb(nx, ny)) continue; const ni = ny * w + nx; if (flag[ni] === KNOWN) continue;
        const t = Math.min(solve(nx - 1, ny, nx, ny - 1), solve(nx + 1, ny, nx, ny - 1), solve(nx - 1, ny, nx, ny + 1), solve(nx + 1, ny, nx, ny + 1));
        T[ni] = t;
        if (flag[ni] === INSIDE) { inpaintPixel(nx, ny); flag[ni] = BAND; }
        push(t, ni);
      }
    }
  }

  /* ------------------------------------------------------------------ exemplar-based patch synthesis (Criminisi-style) */
  /* Returns true on success. `opts`: half (patch half-size), stride (source grid step), maxUnknown, onProgress */
  function patchFill(img, w, h, mask, opts = {}) {
    const hp = opts.half || 4, stride = opts.stride || 2, N = w * h;
    let unknown = 0; for (let i = 0; i < N; i++) if (mask[i]) unknown++;
    if (!unknown) return true;
    if (unknown > (opts.maxUnknown || 60000)) return false;
    // integral image of the ORIGINAL hole: source patches must be fully known and fully inside the crop
    const W1 = w + 1, I = new Int32Array(W1 * (h + 1));
    for (let y = 0; y < h; y++) { let row = 0; for (let x = 0; x < w; x++) { row += mask[y * w + x] ? 1 : 0; I[(y + 1) * W1 + x + 1] = I[y * W1 + x + 1] + row; } }
    const ps = 2 * hp + 1, cand = [];
    for (let y = hp; y < h - hp; y += stride) for (let x = hp; x < w - hp; x += stride) {
      const s = I[(y + hp + 1) * W1 + x + hp + 1] - I[(y - hp) * W1 + x + hp + 1] - I[(y + hp + 1) * W1 + x - hp] + I[(y - hp) * W1 + x - hp];
      if (s === 0) cand.push(y * w + x);
    }
    if (cand.length < 8) return false;
    const knownM = new Uint8Array(N), conf = new Float32Array(N), gray = new Float32Array(N);
    for (let i = 0; i < N; i++) { knownM[i] = mask[i] ? 0 : 1; conf[i] = knownM[i]; gray[i] = 0.299 * img[i * 4] + 0.587 * img[i * 4 + 1] + 0.114 * img[i * 4 + 2]; }
    const total = unknown; let guard = total + 50;
    while (unknown > 0 && guard-- > 0) {
      // 1. highest-priority pixel on the fill front
      let bestP = -1, bx = -1, by = -1, bestC = 0;
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
        const i = y * w + x; if (knownM[i]) continue;
        if (!((x > 0 && knownM[i - 1]) || (x < w - 1 && knownM[i + 1]) || (y > 0 && knownM[i - w]) || (y < h - 1 && knownM[i + w]))) continue;
        let cs = 0, cn = 0;
        for (let dy = -hp; dy <= hp; dy++) { const yy = y + dy; if (yy < 0 || yy >= h) continue; for (let dx = -hp; dx <= hp; dx++) { const xx = x + dx; if (xx < 0 || xx >= w) continue; cs += conf[yy * w + xx]; cn++; } }
        const C = cs / cn;
        // normal from the known-mask gradient, isophote from the image gradient on known pixels
        const kv = (xx, yy) => (xx < 0 || yy < 0 || xx >= w || yy >= h) ? 0 : knownM[yy * w + xx];
        const nx = kv(x + 1, y) - kv(x - 1, y), ny = kv(x, y + 1) - kv(x, y - 1), nl = Math.hypot(nx, ny) || 1;
        const gv = (xx, yy) => (xx < 0 || yy < 0 || xx >= w || yy >= h || !knownM[yy * w + xx]) ? gray[i] : gray[yy * w + xx];
        const gx = (gv(x + 1, y) - gv(x - 1, y)) * 0.5, gy = (gv(x, y + 1) - gv(x, y - 1)) * 0.5;
        const D = Math.abs((-gy) * (nx / nl) + gx * (ny / nl)) / 255;
        const P = C * (D + 0.001);
        if (P > bestP) { bestP = P; bx = x; by = y; bestC = C; }
      }
      if (bx < 0) break;
      // 2. best-matching fully-known source patch (SSD on the known part of the target patch)
      const tl = []; // known target pixels: [offset, r, g, b]
      for (let dy = -hp; dy <= hp; dy++) { const yy = by + dy; if (yy < 0 || yy >= h) continue; for (let dx = -hp; dx <= hp; dx++) { const xx = bx + dx; if (xx < 0 || xx >= w) continue; const ti = yy * w + xx; if (knownM[ti]) tl.push(dy * w + dx, img[ti * 4], img[ti * 4 + 1], img[ti * 4 + 2]); } }
      const base = by * w + bx; let best = Infinity, bestS = cand[0];
      for (let c = 0; c < cand.length; c++) {
        const s = cand[c]; let ssd = 0;
        for (let k = 0; k < tl.length; k += 4) {
          const p = (s + tl[k]) * 4, dr = img[p] - tl[k + 1], dg = img[p + 1] - tl[k + 2], db = img[p + 2] - tl[k + 3];
          ssd += dr * dr + dg * dg + db * db; if (ssd >= best) break;
        }
        if (ssd < best) { best = ssd; bestS = s; }
      }
      // 3. copy the unknown part of the patch
      for (let dy = -hp; dy <= hp; dy++) { const yy = by + dy; if (yy < 0 || yy >= h) continue; for (let dx = -hp; dx <= hp; dx++) { const xx = bx + dx; if (xx < 0 || xx >= w) continue; const ti = yy * w + xx; if (knownM[ti]) continue;
        const si = bestS + dy * w + dx; img[ti * 4] = img[si * 4]; img[ti * 4 + 1] = img[si * 4 + 1]; img[ti * 4 + 2] = img[si * 4 + 2];
        gray[ti] = gray[si]; conf[ti] = bestC; knownM[ti] = 1; unknown--; } }
      if (opts.onProgress && (guard & 7) === 0) opts.onProgress(1 - unknown / total);
    }
    if (unknown > 0) { // safety net: finish anything left with diffusion
      const rest = new Uint8Array(N); for (let i = 0; i < N; i++) rest[i] = knownM[i] ? 0 : 1; telea(img, w, h, rest, 3);
    }
    return true;
  }

  /* ------------------------------------------------------------------ parameters (what the quality presets really do) */
  const TEXTURE_THRESHOLD = 5.0;
  function qualityParams(engine, q) {
    const i = { standard: 0, high: 1, maximum: 2 }[q]; if (i === undefined) throw new Error('bad quality');
    const common = { radius: [3, 5, 7][i], mask_dilate: [2, 3, 4][i], context_pad: [48, 64, 80][i] };
    if (engine === 'telea') return common;
    const patch = { patch_size: [9, 9, 11][i], source_stride: [3, 2, 2][i], max_hole_pixels: [30000, 45000, 60000][i] };
    if (engine === 'patch') return { ...common, ...patch };
    return { ...common, ...patch, texture_threshold: TEXTURE_THRESHOLD };
  }

  function textureLevel(rgba, w, h, mask) {
    const ring = ringOf(mask, w, h, 3, 20); let n = 0; for (let i = 0; i < ring.length; i++) n += ring[i]; if (n < 50) return 0;
    return highPassStd(toGray(rgba, w, h), w, h, ring).std;
  }

  /* ------------------------------------------------------------------ fill + camouflage + blend */
  /* origRGBA: crop of the source; mask: Uint8Array non-zero=restore (NOT yet dilated).
     params: { engine, radius, mask_dilate, patch_size, source_stride, max_hole_pixels, texture_threshold, force, camo|null, seed, onProgress }
     state (video): { prevFill, prevGray, choice } for temporal smoothing. Returns { fill, alpha, choice, mask } (fill is RGBA, alpha Float32 0..1) */
  function fillRegion(orig, w, h, mask0, params, state) {
    const mask = dilateMask(mask0, w, h, params.mask_dilate | 0), m = new Uint8Array(w * h); for (let i = 0; i < m.length; i++) m[i] = mask[i] ? 1 : 0;
    const work = new Uint8ClampedArray(orig); let choice = 'diffusion';
    const eng = params.engine || 'adaptive';
    const usePatch = () => {
      if (params.force) return params.force === 'patch';
      if (eng === 'patch') return true; if (eng === 'telea') return false;
      return textureLevel(orig, w, h, m) > (params.texture_threshold || TEXTURE_THRESHOLD);
    };
    if (usePatch()) {
      const ok = patchFill(work, w, h, m, { half: ((params.patch_size || 9) - 1) >> 1, stride: params.source_stride || 2, maxUnknown: params.max_hole_pixels || 30000, onProgress: params.onProgress });
      if (ok) choice = 'patch'; else { work.set(orig); telea(work, w, h, m, params.radius || 3); choice = 'diffusion (hole too large for patch synthesis)'; }
    } else telea(work, w, h, m, params.radius || 3);
    if (state) { state.choice = state.choice || (choice.startsWith('patch') ? 'patch' : 'diffusion'); temporalSmooth(state, orig, work, w, h, m, params.ema === undefined ? 0.75 : params.ema); }
    let fill = work;
    const camo = params.camo;
    if (camo) {
      if (camo.color_match) fill = colorMatch(orig, fill, m, w, h);
      if (camo.texture_match) fill = textureMatch(orig, fill, m, w, h, params.seed || 1);
    }
    const feather = camo ? Math.max(1, camo.feather_px | 0 || 4) : 2;
    const edge = camo ? camo.edge_blend : 'feather';
    return { fill, alpha: makeAlpha(m, w, h, edge === 'none' ? 0 : feather), choice, mask: m };
  }

  function makeAlpha(m, w, h, feather) {
    const a = new Float32Array(w * h); if (feather <= 0) { for (let i = 0; i < a.length; i++) a[i] = m[i] ? 1 : 0; return a; }
    const f = new Float32Array(w * h); for (let i = 0; i < f.length; i++) f[i] = m[i];
    const bl = gaussBlur(f, w, h, Math.max(0.5, feather / 2)), core = erodeRect(m, w, h, 2 * feather + 1, 2 * feather + 1);
    for (let i = 0; i < a.length; i++) a[i] = core[i] ? 1 : (bl[i] < 0.004 ? 0 : bl[i]); return a; /* drop the invisible Gaussian tail so pixels far from the selection stay bit-identical */
  }
  function blend(orig, fill, alpha, w, h) {
    const out = new Uint8ClampedArray(orig);
    for (let i = 0, p = 0; i < alpha.length; i++, p += 4) { const a = alpha[i]; if (a <= 0) continue; for (let c = 0; c < 3; c++) out[p + c] = orig[p + c] * (1 - a) + fill[p + c] * a; } /* Uint8ClampedArray already rounds to nearest */
    return out;
  }

  /* Reinhard-style mean/std transfer in YCbCr, measured on the ring around the hole; std gain limited */
  function colorMatch(orig, fill, m, w, h) {
    const ring = ringOf(m, w, h, 3, 18); const ch = [[], [], []], fc = [[], [], []];
    const ycc = (a, p) => { const r = a[p], g = a[p + 1], b = a[p + 2]; return [0.299 * r + 0.587 * g + 0.114 * b, 128 - 0.168736 * r - 0.331264 * g + 0.5 * b, 128 + 0.5 * r - 0.418688 * g - 0.081312 * b]; };
    let nr = 0, ni = 0; for (let i = 0; i < m.length; i++) { if (ring[i]) { nr++; const v = ycc(orig, i * 4); for (let c = 0; c < 3; c++) ch[c].push(v[c]); } if (m[i]) { ni++; const v = ycc(fill, i * 4); for (let c = 0; c < 3; c++) fc[c].push(v[c]); } }
    if (nr < 50 || ni < 10) return fill;
    const st = [0, 1, 2].map(c => ({ r: meanStd(ch[c]), f: meanStd(fc[c]) })); const out = new Uint8ClampedArray(fill);
    for (let i = 0; i < m.length; i++) {
      if (!m[i]) continue; const v = ycc(fill, i * 4), t = [0, 1, 2].map(c => (v[c] - st[c].f.mean) * clamp(st[c].r.std / (st[c].f.std + 1e-3), 0.6, 1.4) + st[c].r.mean);
      const Y = t[0], Cb = t[1] - 128, Cr = t[2] - 128; out[i * 4] = Y + 1.402 * Cr; out[i * 4 + 1] = Y - 0.344136 * Cb - 0.714136 * Cr; out[i * 4 + 2] = Y + 1.772 * Cb;
    }
    return out;
  }
  /* Adds the grain the diffusion/patch fill lacks, so its high-frequency statistics match the surroundings */
  function textureMatch(orig, fill, m, w, h, seed) {
    const ring = ringOf(m, w, h, 3, 18); let nr = 0, ni = 0; for (let i = 0; i < m.length; i++) { nr += ring[i]; ni += m[i]; } if (nr < 50 || ni < 10) return fill;
    const target = highPassStd(toGray(orig, w, h), w, h, ring).std, have = highPassStd(toGray(fill, w, h), w, h, m).std, missing = target * target - have * have;
    if (missing <= 0.25) return fill;
    const noise = gaussBlur(gaussNoise(w * h, seed), w, h, 0.7); const ms = []; for (let i = 0; i < m.length; i++) if (m[i]) ms.push(noise[i]);
    const gain = Math.sqrt(missing) / (meanStd(ms).std + 1e-6), out = new Uint8ClampedArray(fill);
    for (let i = 0; i < m.length; i++) if (m[i]) { const n = noise[i] * gain; out[i * 4] += n; out[i * 4 + 1] += n; out[i * 4 + 2] += n; }
    return out;
  }
  /* video: blend with the previous frame's fill only while the scene around the hole is static (otherwise it would ghost) */
  function temporalSmooth(st, orig, work, w, h, m, ema) {
    const gray = toGray(orig, w, h);
    if (ema > 0 && st.prevFill && st.prevFill.length === work.length) {
      const ring = ringOf(m, w, h, 2, 15); let s = 0, n = 0; for (let i = 0; i < ring.length; i++) if (ring[i]) { s += Math.abs(gray[i] - st.prevGray[i]); n++; }
      const motion = n ? s / n : 99; st.static = (st.static || 0) + (motion < 2.5 ? 1 : 0); st.moving = (st.moving || 0) + (motion < 2.5 ? 0 : 1);
      if (motion < 2.5) for (let i = 0; i < m.length; i++) if (m[i]) for (let c = 0; c < 3; c++) { const p = i * 4 + c; work[p] = ema * st.prevFill[p] + (1 - ema) * work[p]; }
    }
    st.prevFill = new Uint8ClampedArray(work); st.prevGray = gray;
  }

  /* ------------------------------------------------------------------ candidate detection (heuristic) */
  function components(bin, w, h, minArea, maxArea) {
    const seen = new Uint8Array(w * h), out = [], stack = [];
    for (let s = 0; s < bin.length; s++) {
      if (!bin[s] || seen[s]) continue; let x0 = w, y0 = h, x1 = 0, y1 = 0, area = 0; stack.push(s); seen[s] = 1;
      while (stack.length) {
        const i = stack.pop(), x = i % w, y = (i / w) | 0; area++; if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
        for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) { const nx = x + dx, ny = y + dy; if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue; const ni = ny * w + nx; if (bin[ni] && !seen[ni]) { seen[ni] = 1; stack.push(ni); } }
      }
      const bw = x1 - x0 + 1, bh = y1 - y0 + 1; if (bw * bh >= minArea && bw * bh <= maxArea) out.push({ x0, y0, x1: x1 + 1, y1: y1 + 1, area });
    }
    return out;
  }
  function otsu(g) {
    const hist = new Float64Array(256); for (let i = 0; i < g.length; i++) hist[clamp(g[i] | 0, 0, 255)]++;
    let sum = 0; for (let t = 0; t < 256; t++) sum += t * hist[t]; let sB = 0, wB = 0, best = 0, thr = 128; const tot = g.length;
    for (let t = 0; t < 256; t++) { wB += hist[t]; if (!wB) continue; const wF = tot - wB; if (!wF) break; sB += t * hist[t]; const d = sB / wB - (sum - sB) / wF, v = wB * wF * d * d; if (v > best) { best = v; thr = t; } }
    return thr;
  }
  function percentile(g, p) { const hist = new Float64Array(256); for (let i = 0; i < g.length; i++) hist[clamp(g[i] | 0, 0, 255)]++; let acc = 0; const t = g.length * p; for (let v = 0; v < 256; v++) { acc += hist[v]; if (acc >= t) return v; } return 255; }
  function nearCorner(b, w, h, frac = 0.28) { const cx = (b.x0 + b.x1) / 2 / w, cy = (b.y0 + b.y1) / 2 / h, dx = Math.min(cx, 1 - cx), dy = Math.min(cy, 1 - cy); return dx < frac && dy < frac ? 1 : (dx < frac || dy < frac) ? 0.5 : 0; }
  function iou(a, b) { const iw = Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)), ih = Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y)), inter = iw * ih, u = a.w * a.h + b.w * b.h - inter; return u ? inter / u : 0; }
  function cand(kind, b, score, reason, w, h) {
    const x0 = Math.max(0, b.x0), y0 = Math.max(0, b.y0), x1 = Math.min(w, b.x1), y1 = Math.min(h, b.y1), s = Math.min(1, Math.max(0, score));
    return { kind, x: x0, y: y0, w: x1 - x0, h: y1 - y0, score: Math.round(s * 1000) / 1000, confidence: s >= 0.6 ? 'medium' : 'low', reason };
  }
  function dedupe(c) { c.sort((a, b) => b.score - a.score); const kept = []; for (const x of c) if (kept.every(k => iou(x, k) < 0.45)) kept.push(x); return kept; }
  function finishCands(c, focus, max) {
    c = dedupe(c); if (focus && focus.length) { const want = new Set(focus); if (want.has('corner')) { want.add('logo'); want.add('translucent'); } c = c.filter(x => want.has(x.kind)); }
    c.sort((a, b) => b.score - a.score); c = c.slice(0, max); c.forEach((x, i) => { x.id = i + 1; }); return c;
  }
  function repeatedPattern(gray, w, h) {
    const S = 128, g = new Float32Array(S * S); for (let y = 0; y < S; y++) for (let x = 0; x < S; x++) g[y * S + x] = gray[Math.min(h - 1, (y * h / S) | 0) * w + Math.min(w - 1, (x * w / S) | 0)];
    const bl = gaussBlur(g, S, S, 3), hp = new Float32Array(S * S); let mean = 0; for (let i = 0; i < hp.length; i++) { hp[i] = g[i] - bl[i]; mean += hp[i]; } mean /= hp.length; let v0 = 0; for (let i = 0; i < hp.length; i++) { hp[i] -= mean; v0 += hp[i] * hp[i]; }
    if (Math.sqrt(v0 / hp.length) < 1) return null;
    let bestPeak = 0, bdx = 0, bdy = 0;
    for (let dy = 0; dy <= 48; dy += 2) for (let dx = (dy ? -48 : 0); dx <= 48; dx += 2) {
      if (Math.hypot(dx, dy) < 12) continue; let s = 0, n = 0;
      for (let y = 0; y + dy < S; y += 2) for (let x = Math.max(0, -dx); x + dx < S; x += 2) { s += hp[y * S + x] * hp[(y + dy) * S + x + dx]; n++; }
      const r = s / (n * (v0 / hp.length)); if (r > bestPeak) { bestPeak = r; bdx = dx; bdy = dy; }
    }
    return bestPeak > 0.35 ? { score: 0.35 + 0.4 * Math.min(1, (bestPeak - 0.35) / 0.4), dx: Math.round(Math.abs(bdx) * w / S), dy: Math.round(Math.abs(bdy) * h / S) } : null;
  }
  /* image: RGBA of at most ~1280 px on the long side (the caller downsizes and rescales the result) */
  function detectImage(rgba, w, h, focus, max = 12) {
    const gray = toGray(rgba, w, h), A = w * h, cands = [];
    // gradient magnitude (Sobel) + morphological gradient
    const mag = new Float32Array(A);
    for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) { const i = y * w + x, gx = -gray[i - w - 1] - 2 * gray[i - 1] - gray[i + w - 1] + gray[i - w + 1] + 2 * gray[i + 1] + gray[i + w + 1], gy = -gray[i - w - 1] - 2 * gray[i - w] - gray[i - w + 1] + gray[i + w - 1] + 2 * gray[i + w] + gray[i + w + 1]; mag[i] = Math.min(255, Math.hypot(gx, gy) / 4); }
    // 1) text-like
    const mg = new Float32Array(A), dl = dilateRect(gray, w, h, 3, 3), er = erodeRect(gray, w, h, 3, 3); for (let i = 0; i < A; i++) mg[i] = dl[i] - er[i];
    const ot = otsu(mg), bw = new Uint8Array(A); for (let i = 0; i < A; i++) bw[i] = mg[i] > Math.max(ot, 20) ? 1 : 0;
    let joined = erodeRect(dilateRect(bw, w, h, Math.max(9, (w / 60) | 0), Math.max(3, (h / 150) | 0)), w, h, Math.max(9, (w / 60) | 0), Math.max(3, (h / 150) | 0));
    joined = dilateRect(erodeRect(joined, w, h, 3, 3), w, h, 3, 3);
    for (const b of components(joined, w, h, Math.max(120, (A / 4000) | 0), (A * 0.18) | 0)) {
      const bw_ = b.x1 - b.x0, bh_ = b.y1 - b.y0, aspect = bw_ / Math.max(1, bh_); let on = 0; for (let y = b.y0; y < b.y1; y++) for (let x = b.x0; x < b.x1; x++) on += bw[y * w + x];
      const fill = on / (bw_ * bh_); if (aspect < 1.8 || !(fill > 0.08 && fill < 0.6)) continue;
      const sd = []; for (let y = b.y0; y < b.y1; y++) for (let x = b.x0; x < b.x1; x++) sd.push(gray[y * w + x]); const contrast = meanStd(sd).std / 64;
      cands.push(cand('text', b, 0.3 + 0.25 * Math.min(1, aspect / 6) + 0.2 * nearCorner(b, w, h) + 0.25 * Math.min(1, contrast), 'Text-like cluster of strokes (wide, dense edges).', w, h));
    }
    // 2) translucent overlays near edges/corners (top-hat / black-hat)
    const op = dilateRect(erodeRect(gray, w, h, 15, 15), w, h, 15, 15), cl = erodeRect(dilateRect(gray, w, h, 15, 15), w, h, 15, 15);
    for (const [name, sign] of [['light', 1], ['dark', -1]]) {
      const resp = new Float32Array(A); for (let i = 0; i < A; i++) resp[i] = sign > 0 ? gray[i] - op[i] : cl[i] - gray[i];
      const t = Math.max(6, percentile(resp, 0.96)), mk = new Uint8Array(A); for (let i = 0; i < A; i++) mk[i] = resp[i] > t ? 1 : 0;
      const closed = erodeRect(dilateRect(mk, w, h, 21, 21), w, h, 21, 21);
      for (const b of components(closed, w, h, Math.max(200, (A / 3000) | 0), (A * 0.12) | 0)) {
        const corner = nearCorner(b, w, h); if (corner === 0) continue; let s = 0, n = 0; for (let y = b.y0; y < b.y1; y++) for (let x = b.x0; x < b.x1; x++) { s += resp[y * w + x]; n++; }
        cands.push(cand('translucent', b, 0.25 + 0.35 * corner + 0.25 * Math.min(1, s / n / 30), `Faint ${name} overlay-like structure near an edge/corner.`, w, h));
      }
    }
    // 3) corner logos: windows with edge density far above the image average
    let edgeSum = 0; const edge = new Uint8Array(A); for (let i = 0; i < A; i++) { edge[i] = mag[i] > 40 ? 1 : 0; edgeSum += edge[i]; }
    const gd = edgeSum / A + 1e-4, cw = (w * 0.30) | 0, ch = (h * 0.22) | 0;
    for (const [name, cx, cy] of [['top-left', 0, 0], ['top-right', w - cw, 0], ['bottom-left', 0, h - ch], ['bottom-right', w - cw, h - ch]]) {
      const xs = [], ys = []; let n = 0; for (let y = cy; y < cy + ch; y++) for (let x = cx; x < cx + cw; x++) if (edge[y * w + x]) { n++; xs.push(x); ys.push(y); }
      const dens = n / (cw * ch), ratio = dens / gd; if (ratio > 1.8 && dens > 0.01 && n >= 30) {
        xs.sort((a, b) => a - b); ys.sort((a, b) => a - b); const q = (a, p) => a[Math.min(a.length - 1, Math.floor(a.length * p))];
        cands.push(cand('corner', { x0: q(xs, 0.03) - 4, y0: q(ys, 0.03) - 4, x1: q(xs, 0.97) + 4, y1: q(ys, 0.97) + 4 }, 0.35 + 0.25 * Math.min(1, (ratio - 1.8) / 4) + 0.2, `Edge-dense region in the ${name} corner (${ratio.toFixed(1)}x the image average).`, w, h));
      }
    }
    // 4) logo-like compact blobs near corners
    const thr = otsu(gray);
    for (const pol of [1, 0]) {
      let src = new Uint8Array(A); for (let i = 0; i < A; i++) src[i] = (gray[i] > thr ? 1 : 0) === pol ? 1 : 0; src = dilateRect(erodeRect(src, w, h, 3, 3), w, h, 3, 3);
      for (const b of components(src, w, h, Math.max(300, (A / 2500) | 0), (A * 0.05) | 0)) {
        const aspect = (b.x1 - b.x0) / Math.max(1, b.y1 - b.y0); if (!(aspect > 0.4 && aspect < 3.5)) continue; const corner = nearCorner(b, w, h); if (corner < 1) continue;
        const solidity = b.area / ((b.x1 - b.x0) * (b.y1 - b.y0)); if (solidity < 0.2) continue;
        cands.push(cand('logo', b, 0.35 + 0.3 * corner + 0.15 * solidity, 'Compact high-contrast shape near a corner.', w, h));
      }
    }
    // 5) repeated tiled pattern
    const rep = repeatedPattern(gray, w, h); if (rep) cands.push(cand('repeated', { x0: 0, y0: 0, x1: w, y1: h }, rep.score, `Periodic structure repeating about every ${rep.dx}x${rep.dy} px. Covers much of the image; review carefully and select only the part you want to restore.`, w, h));
    return finishCands(cands, focus, max);
  }
  /* video: frames = array of Float32 grayscale (w*h) sampled across the clip */
  function detectStatic(frames, w, h, focus) {
    if (frames.length < 4) return { candidates: [], note: 'Not enough frames sampled to analyse.' };
    const A = w * h, mean = new Float32Array(A), sd = new Float32Array(A), n = frames.length;
    for (const f of frames) for (let i = 0; i < A; i++) mean[i] += f[i] / n; for (const f of frames) for (let i = 0; i < A; i++) { const d = f[i] - mean[i]; sd[i] += d * d / n; } for (let i = 0; i < A; i++) sd[i] = Math.sqrt(sd[i]);
    const sceneMotion = percentile(sd, 0.5);
    if (sceneMotion < 3) return { candidates: [], scene_motion: sceneMotion, note: 'The footage barely changes between sampled frames, so a fixed overlay cannot be told apart from the scene. Select the region manually.' };
    const dl = dilateRect(mean, w, h, 3, 3), er = erodeRect(mean, w, h, 3, 3), grad = new Float32Array(A); for (let i = 0; i < A; i++) grad[i] = dl[i] - er[i];
    const gthr = Math.max(12, percentile(grad, 0.85)), sthr = Math.max(2, sceneMotion * 0.25), cm = new Uint8Array(A); for (let i = 0; i < A; i++) cm[i] = sd[i] < sthr && grad[i] > gthr ? 1 : 0;
    let m2 = erodeRect(dilateRect(cm, w, h, 15, 15), w, h, 15, 15); m2 = dilateRect(erodeRect(m2, w, h, 3, 3), w, h, 3, 3);
    const out = [];
    for (const b of components(m2, w, h, Math.max(150, (A / 6000) | 0), (A * 0.15) | 0)) {
      const corner = nearCorner(b, w, h), sol = b.area / ((b.x1 - b.x0) * (b.y1 - b.y0)); let gs = 0, gn = 0; for (let y = b.y0; y < b.y1; y++) for (let x = b.x0; x < b.x1; x++) { gs += grad[y * w + x]; gn++; }
      out.push(cand(corner >= 1 ? 'corner' : 'logo', { x0: b.x0 - 4, y0: b.y0 - 4, x1: b.x1 + 4, y1: b.y1 + 4 }, 0.35 + 0.2 * corner + 0.2 * Math.min(1, gs / gn / 60) + 0.15 * Math.min(1, sol), 'Region that stays fixed with strong structure while the rest of the video changes.', w, h));
    }
    return { candidates: finishCands(out, focus && focus.length ? [...focus, 'logo', 'corner'] : focus, 10), scene_motion: sceneMotion, note: 'Heuristic: fixed regions with strong edges. Review each candidate before accepting.' };
  }

  /* ------------------------------------------------------------------ Smart Cleanup: restore modes, mask tools, verification */
  const erodeMask = (mask, w, h, r) => (r <= 0 ? mask.slice() : erodeRect(mask, w, h, 2 * r + 1, 2 * r + 1));

  /* Each restore mode is a different real method (engine choice, mask margin, context size, patch size, post-processing), not a label. */
  const RESTORE_MODES = {
    precision:  { label: 'Precision Restore',  video: false, summary: 'Diffusion (Telea) with a tight mask margin and small context: touches as few pixels as possible. Best for small logos, thin text and timestamps on smooth backgrounds.' },
    contextual: { label: 'Contextual Restore', video: false, summary: 'Adaptive: patch synthesis or diffusion chosen from the surrounding texture, with a wider context and larger patches, plus colour matching. Best for larger overlays.' },
    texture:    { label: 'Texture Restore',    video: false, summary: 'Patch-based synthesis only (copies real texture from the surroundings), denser source search, plus colour and grain matching. Best for fabric, foliage, noise and patterns.' },
    camouflage: { label: 'Camouflage Restore', video: false, summary: 'Adaptive restoration followed by colour matching, grain matching and a wide feathered edge so the fix blends into the surroundings.' },
    video:      { label: 'Video Consistency Restore', video: true, summary: 'Adaptive per-frame restoration with the method locked after the first frame, strong temporal smoothing while the scene is static, scene-cut detection and colour matching.' },
  };
  const odd = (n) => (n % 2 ? n : n + 1);
  function modeParams(mode, quality) {
    if (!RESTORE_MODES[mode]) throw new Error('unknown restore mode ' + mode);
    const qi = { standard: 0, high: 1, maximum: 2 }[quality]; if (qi === undefined) throw new Error('bad quality');
    let engine = 'adaptive', params, camo = null, ema = 0.75;
    if (mode === 'precision') { engine = 'telea'; params = qualityParams('telea', quality); params.mask_dilate = Math.max(1, params.mask_dilate - 1); params.context_pad = Math.min(params.context_pad, 40); camo = { color_match: false, texture_match: false, edge_blend: 'feather', feather_px: 1 }; }
    else if (mode === 'contextual') { params = qualityParams('adaptive', quality); params.context_pad += 32; params.patch_size = odd(params.patch_size + 2); params.max_hole_pixels = Math.round(params.max_hole_pixels * 1.5); camo = { color_match: true, texture_match: false, edge_blend: 'feather', feather_px: 4 }; }
    else if (mode === 'texture') { engine = 'patch'; params = qualityParams('patch', quality); params.source_stride = [2, 2, 1][qi]; camo = { color_match: true, texture_match: true, edge_blend: 'feather', feather_px: 3 }; }
    else if (mode === 'camouflage') { params = qualityParams('adaptive', quality); camo = { color_match: true, texture_match: true, edge_blend: 'feather', feather_px: 6 }; }
    else { params = qualityParams('adaptive', quality); camo = { color_match: true, texture_match: false, edge_blend: 'feather', feather_px: 4 }; ema = 0.85; }
    return { engine, params, camo, ema, label: RESTORE_MODES[mode].label, summary: RESTORE_MODES[mode].summary };
  }

  /* Click-to-select: flood fill of pixels whose colour is within `tol` (RGB distance) of the clicked colour.
     Returns { mask, count, leaked }; leaked = the fill escaped over more than maxFrac of the image (tolerance too high). */
  function floodSelect(rgba, w, h, sx, sy, tol, maxFrac = 0.4) {
    sx |= 0; sy |= 0; const empty = () => new Uint8Array(w * h);
    if (sx < 0 || sy < 0 || sx >= w || sy >= h) return { mask: empty(), count: 0, leaked: false };
    let r = 0, g = 0, b = 0, n = 0;
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) { const x = sx + dx, y = sy + dy; if (x < 0 || y < 0 || x >= w || y >= h) continue; const p = (y * w + x) * 4; r += rgba[p]; g += rgba[p + 1]; b += rgba[p + 2]; n++; }
    r /= n; g /= n; b /= n; const t2 = tol * tol, out = new Uint8Array(w * h), stack = new Int32Array(w * h), cap = Math.floor(maxFrac * w * h);
    const ok = (i) => { const p = i * 4, dr = rgba[p] - r, dg = rgba[p + 1] - g, db = rgba[p + 2] - b; return dr * dr + dg * dg + db * db <= t2; };
    let sp = 0, cnt = 0; const s0 = sy * w + sx; out[s0] = 1; stack[sp++] = s0;
    while (sp) {
      const p = stack[--sp]; if (++cnt > cap) return { mask: empty(), count: 0, leaked: true };
      const x = p % w, y = (p / w) | 0;
      if (x > 0 && !out[p - 1] && ok(p - 1)) { out[p - 1] = 1; stack[sp++] = p - 1; }
      if (x < w - 1 && !out[p + 1] && ok(p + 1)) { out[p + 1] = 1; stack[sp++] = p + 1; }
      if (y > 0 && !out[p - w] && ok(p - w)) { out[p - w] = 1; stack[sp++] = p - w; }
      if (y < h - 1 && !out[p + w] && ok(p + w)) { out[p + w] = 1; stack[sp++] = p + w; }
    }
    return { mask: out, count: cnt, leaked: false };
  }

  /* Compares the result with the original. Pixels farther than the mask margin + blend feather from the selection must be byte-identical.
     Also flags a filled area that is much smoother than its surroundings (a sign of a blurry patch). */
  function verifyRestoration(orig, out, w, h, mask0, opts = {}) {
    const margin = (opts.mask_dilate | 0) + Math.ceil(1.5 * Math.max(2, opts.feather_px | 0)) + 2, allowed = dilateMask(mask0, w, h, margin);
    let outside = 0, changed = 0, maxDelta = 0;
    for (let i = 0; i < allowed.length; i++) {
      if (allowed[i]) continue; outside++; const p = i * 4;
      const d = Math.max(Math.abs(orig[p] - out[p]), Math.abs(orig[p + 1] - out[p + 1]), Math.abs(orig[p + 2] - out[p + 2]), Math.abs(orig[p + 3] - out[p + 3]));
      if (d > 0) { changed++; if (d > maxDelta) maxDelta = d; }
    }
    const m = dilateMask(mask0, w, h, opts.mask_dilate | 0), ring = ringOf(m, w, h, 3, 20); let nr = 0, ni = 0; for (let i = 0; i < m.length; i++) { nr += ring[i]; ni += m[i]; }
    let ringStd = null, fillStd = null, ratio = null; const flags = [];
    if (nr >= 50 && ni >= 20) {
      ringStd = highPassStd(toGray(orig, w, h), w, h, ring).std; fillStd = highPassStd(toGray(out, w, h), w, h, m).std; ratio = ringStd > 0 ? fillStd / ringStd : null;
      if (ringStd >= 3 && ratio !== null && ratio < 0.4) flags.push('The restored area is much smoother than its surroundings, so it may look blurred. Try another version or Texture Restore.');
    }
    if (changed > 0) flags.push(`${changed} pixel(s) changed outside the selection and its blend margin (largest change ${maxDelta}/255).`);
    return { outside_pixels: outside, changed_outside: changed, max_outside_delta: maxDelta, margin_px: margin, ring_std: ringStd, fill_std: fillStd, smooth_ratio: ratio, flags, ok: flags.length === 0 };
  }

  return { telea, patchFill, fillRegion, blend, makeAlpha, dilateMask, erodeMask, maskBBox, textureLevel, qualityParams, modeParams, RESTORE_MODES, floodSelect, verifyRestoration, detectImage, detectStatic, colorMatch, textureMatch, toGray, TEXTURE_THRESHOLD };
}

/* Worker entry. Receives {id, op, ...}; replies {id, ok, result|error} and {id, progress}. */
function aicsWorkerMain(makeEngine) {
  const E = makeEngine();
  self.onmessage = (ev) => {
    const m = ev.data;
    try {
      if (m.op === 'restore') {
        const p = { ...m.params, onProgress: (v) => self.postMessage({ id: m.id, progress: v }) };
        const r = E.fillRegion(m.rgba, m.w, m.h, m.mask, p);
        const out = E.blend(m.rgba, r.fill, r.alpha, m.w, m.h);
        self.postMessage({ id: m.id, ok: true, result: { rgba: out, choice: r.choice } }, [out.buffer]);
      } else if (m.op === 'detect') {
        self.postMessage({ id: m.id, ok: true, result: E.detectImage(m.rgba, m.w, m.h, m.focus) });
      } else self.postMessage({ id: m.id, ok: false, error: 'unknown op' });
    } catch (e) { self.postMessage({ id: m.id, ok: false, error: String((e && e.message) || e) }); }
  };
}
const AICS_ENGINE_SOURCE = '(' + aicsWorkerMain.toString() + ')(' + makeEngine.toString() + ');';
if (typeof module !== 'undefined' && module.exports) module.exports = { makeEngine, AICS_ENGINE_SOURCE };
