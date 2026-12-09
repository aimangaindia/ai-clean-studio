// Run: node tests/engine.test.js   (pure JS, no dependencies)
const assert = require('assert');
const { makeEngine } = require('../engine.js');
const E = makeEngine();
let passed = 0; const t = (name, fn) => { const s = Date.now(); fn(); passed++; console.log('ok  ', name, `(${Date.now() - s} ms)`); };
function rng(seed) { let a = seed >>> 0; return () => { a = (a + 0x6D2B79F5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
function gradient(w, h) { const o = new Uint8ClampedArray(w * h * 4), r = rng(7); for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const p = (y * w + x) * 4, n = (r() - 0.5) * 4; o[p] = 200 - 100 * (x + y) / (w + h) + n; o[p + 1] = 60 + 140 * y / h + n; o[p + 2] = 80 + 120 * x / w + n; o[p + 3] = 255; } return o; }
function textured(w, h) { const o = new Uint8ClampedArray(w * h * 4), r = rng(3); for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const p = (y * w + x) * 4, base = (x % 24 < 3) ? 190 : 110, n = (r() - 0.5) * 90; o[p] = base + n; o[p + 1] = base + n * 0.8; o[p + 2] = base + n * 1.1; o[p + 3] = 255; } return o; }
function rect(w, h, x0, y0, x1, y1) { const m = new Uint8Array(w * h); for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) m[y * w + x] = 1; return m; }
function mse(a, b, m) { let s = 0, n = 0; for (let i = 0; i < m.length; i++) if (m[i]) for (let c = 0; c < 3; c++) { const d = a[i * 4 + c] - b[i * 4 + c]; s += d * d; n++; } return s / n; }
const psnr = (a, b, m) => 10 * Math.log10(255 * 255 / mse(a, b, m));

const W = 300, H = 200, clean = gradient(W, H), mask = rect(W, H, 100, 80, 220, 120);
const marked = new Uint8ClampedArray(clean); for (let i = 0; i < mask.length; i++) if (mask[i]) { marked[i * 4] = marked[i * 4 + 1] = marked[i * 4 + 2] = 255; }

t('telea reconstructs a smooth background (>> input error)', () => {
  const img = new Uint8ClampedArray(marked); E.telea(img, W, H, mask, 5);
  const p = psnr(img, clean, mask); console.log('     telea psnr', p.toFixed(1), 'dB vs', psnr(marked, clean, mask).toFixed(1), 'before');
  assert(p > 26 && p > psnr(marked, clean, mask) + 15);
  for (let i = 0; i < mask.length; i++) if (!mask[i]) for (let c = 0; c < 4; c++) assert.strictEqual(img[i * 4 + c], marked[i * 4 + c]); // outside untouched
});
t('patch synthesis keeps texture that diffusion smears', () => {
  const tex = textured(W, H), src = new Uint8ClampedArray(tex); for (let i = 0; i < mask.length; i++) if (mask[i]) src[i * 4] = src[i * 4 + 1] = src[i * 4 + 2] = 255;
  const a = new Uint8ClampedArray(src), b = new Uint8ClampedArray(src); E.telea(a, W, H, mask, 5); assert(E.patchFill(b, W, H, mask, { half: 4, stride: 2 }));
  const g = (im) => { const v = []; for (let i = 0; i < mask.length; i++) if (mask[i]) v.push(im[i * 4]); const m = v.reduce((x, y) => x + y) / v.length; return Math.sqrt(v.reduce((x, y) => x + (y - m) ** 2, 0) / v.length); };
  console.log('     std inside hole: original', g(tex).toFixed(1), 'telea', g(a).toFixed(1), 'patch', g(b).toFixed(1)); assert(g(b) > 2 * g(a) && g(b) > 0.5 * g(tex));
  for (let i = 0; i < mask.length; i++) assert(b[i * 4 + 3] === 255);
});
t('adaptive picks patch for texture and diffusion for smooth', () => {
  const tex = textured(W, H); assert(E.textureLevel(tex, W, H, mask) > E.TEXTURE_THRESHOLD); assert(E.textureLevel(clean, W, H, mask) < E.TEXTURE_THRESHOLD);
  const q = E.qualityParams('adaptive', 'standard');
  assert.strictEqual(E.fillRegion(tex, W, H, mask, { engine: 'adaptive', ...q }).choice, 'patch');
  assert.strictEqual(E.fillRegion(clean, W, H, mask, { engine: 'adaptive', ...q }).choice, 'diffusion');
});
t('quality presets map to different real parameters', () => {
  const a = E.qualityParams('telea', 'standard'), b = E.qualityParams('telea', 'maximum'); assert(b.radius > a.radius && b.mask_dilate > a.mask_dilate);
  assert.throws(() => E.qualityParams('telea', 'ultra'));
});
t('camouflage + blend: result is not a copy of the input and outside the feather band is bit-identical', () => {
  const q = E.qualityParams('adaptive', 'high'); const camo = { color_match: true, texture_match: true, edge_blend: 'feather', feather_px: 4 };
  const r = E.fillRegion(marked, W, H, mask, { engine: 'adaptive', ...q, camo, seed: 5 }); const out = E.blend(marked, r.fill, r.alpha, W, H);
  assert(psnr(out, clean, mask) > psnr(marked, clean, mask) + 15);
  const far = new Uint8Array(W * H); for (let y = 0; y < H; y++) for (let x = 0; x < 60; x++) far[y * W + x] = 1; assert.strictEqual(mse(out, marked, far), 0);
  const r2 = E.fillRegion(marked, W, H, mask, { engine: 'adaptive', ...q, camo, seed: 5 }); assert.deepStrictEqual(Array.from(E.blend(marked, r2.fill, r2.alpha, W, H).slice(0, 5000)), Array.from(out.slice(0, 5000))); // deterministic
});
t('detector flags a text-like overlay in the corner', () => {
  const w = 480, h = 320, im = gradient(w, h); const draw = (x0, y0, x1, y1) => { for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) { const p = (y * w + x) * 4; im[p] = im[p + 1] = im[p + 2] = 255; } };
  for (let k = 0; k < 9; k++) { draw(230 + k * 26, 275, 230 + k * 26 + 5, 300); draw(230 + k * 26, 275, 230 + k * 26 + 18, 280); draw(230 + k * 26 + 6, 288, 230 + k * 26 + 20, 292); }
  const c = E.detectImage(im, w, h, null); console.log('     candidates:', c.map(x => `${x.kind}@${x.x},${x.y} ${x.w}x${x.h} ${x.score}`).join(' | '));
  assert(c.some(x => x.x < 470 && x.x + x.w > 230 && x.y < 300 && x.y + x.h > 275));
  assert.deepStrictEqual(E.detectImage(im, w, h, ['text']).filter(x => x.kind !== 'text'), []);
});
t('detector on a clean gradient does not crash and flags little', () => { const c = E.detectImage(gradient(400, 300), 400, 300, null); assert(Array.isArray(c) && c.length <= 12); });
t('static-overlay detection finds a fixed box over changing frames', () => {
  const w = 160, h = 90, fr = [], r = rng(2); for (let k = 0; k < 10; k++) { const f = new Float32Array(w * h); for (let i = 0; i < f.length; i++) f[i] = 60 + r() * 120; for (let y = 8; y < 28; y++) for (let x = 110; x < 150; x++) f[y * w + x] = (x + y) % 6 < 3 ? 250 : 20; fr.push(f); }
  const res = E.detectStatic(fr, w, h, null); assert(res.candidates.some(c => c.x < 150 && c.x + c.w > 110 && c.y < 28 && c.y + c.h > 8), JSON.stringify(res));
});
t('edge cases: hole touching the image border, tiny and huge holes', () => {
  const m1 = rect(W, H, 0, 0, 40, 30), a = new Uint8ClampedArray(clean); E.telea(a, W, H, m1, 4); assert(psnr(a, clean, m1) > 28);
  const b = new Uint8ClampedArray(textured(W, H)); assert(E.patchFill(b, W, H, rect(W, H, 260, 170, 300, 200), { half: 4, stride: 2 }));
  const big = rect(W, H, 10, 10, 290, 190); assert.strictEqual(E.patchFill(new Uint8ClampedArray(clean), W, H, big, { half: 4, stride: 2, maxUnknown: 1000 }), false);
  const one = rect(W, H, 50, 50, 51, 51), c = new Uint8ClampedArray(clean); E.telea(c, W, H, one, 3); assert(Math.abs(c[(50 * W + 50) * 4] - clean[(50 * W + 50) * 4]) < 12);
});
console.log(`\n${passed} engine tests passed`);
