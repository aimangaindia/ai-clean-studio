// Magic Layers logic: segmentation, background rebuild, exact recomposite, ZIP/ORA structure (validated by Python's zipfile + Pillow in layers_check.py).
const assert = require('assert'), zlib = require('zlib'), fs = require('fs'), path = require('path'), cp = require('child_process');
const { makeEngine } = require('../engine.js'), { makeLayers } = require('../layers.js'), E = makeEngine(), L = makeLayers(E);
function png(rgba, w, h) { const raw = Buffer.alloc((w * 4 + 1) * h); for (let y = 0; y < h; y++) { raw[y * (w * 4 + 1)] = 0; Buffer.from(rgba.buffer, rgba.byteOffset + y * w * 4, w * 4).copy(raw, y * (w * 4 + 1) + 1); }
  const crc = L.crc32, chunk = (t, d) => { const b = Buffer.alloc(12 + d.length); b.writeUInt32BE(d.length, 0); b.write(t, 4); d.copy(b, 8); b.writeUInt32BE(crc(new Uint8Array(b.subarray(4, 8 + d.length))), 8 + d.length); return b; };
  const ih = Buffer.alloc(13); ih.writeUInt32BE(w, 0); ih.writeUInt32BE(h, 4); ih[8] = 8; ih[9] = 6; return new Uint8Array(Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ih), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))])); }
const W = 240, H = 160, img = new Uint8ClampedArray(W * H * 4);
for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) { const o = (y * W + x) * 4; let c = [235, 225, 200]; // cream background
  if ((x - 70) ** 2 + (y - 80) ** 2 < 40 ** 2) c = [200, 40, 40];            // red disc
  if (x > 140 && x < 215 && y > 40 && y < 110) c = [30, 80, 200];             // blue box
  if (x > 150 && x < 205 && y > 55 && y < 65) c = [250, 250, 250];            // white bar on the box
  if (y > 135) c = [40, 40, 40];                                              // dark footer
  img[o] = c[0]; img[o + 1] = c[1]; img[o + 2] = c[2]; img[o + 3] = 255; }
let t = 0; const T = (name, fn) => { fn(); t++; console.log('ok  ', name); };
const seg = L.segment(img, W, H, { colors: 5, maxLayers: 8, minAreaFrac: 0.003 });
T('segments into the expected shapes', () => { assert(seg.regions.length >= 4 && seg.regions.length <= 8, 'regions ' + seg.regions.length);
  const bg = seg.regions[seg.bgId - 1]; assert(Math.abs(bg.color[0] - 235) < 12 && Math.abs(bg.color[2] - 200) < 12, 'bg colour ' + bg.color);
  const red = seg.regions.find(r => r.color[0] > 170 && r.color[1] < 80), blue = seg.regions.find(r => r.color[2] > 160 && r.color[0] < 80); assert(red && blue, 'red and blue found');
  assert(Math.abs(red.area - Math.PI * 1600) < 400, 'disc area ' + red.area); });
const res = L.build(img, W, H, seg, [seg.bgId]);
T('layers + rebuilt background recomposite to the original exactly', () => { const out = L.composite(res.bg, res.layers, W, H); let bad = 0; for (let i = 0; i < out.length; i++) if (out[i] !== img[i]) bad++; assert.strictEqual(bad, 0, bad + ' bytes differ'); });
T('every non-background pixel belongs to exactly one layer', () => { let multi = 0, cover = 0; for (let i = 0; i < W * H; i++) { let c = 0; for (const l of res.layers) if (l.rgba[i * 4 + 3]) c++; if (c > 1) multi++; cover += c; } assert.strictEqual(multi, 0); assert(Math.abs(cover / (W * H) - res.holeFraction) < 1e-9); });
T('background under the disc is rebuilt from the surroundings (cream), not the red', () => { const o = (80 * W + 70) * 4; assert(res.bg[o] > 200 && res.bg[o + 1] > 190, 'bg at disc centre ' + [res.bg[o], res.bg[o + 1], res.bg[o + 2]]); });
T('hiding a layer removes it from the composite and shows the rebuilt background', () => { const l = res.layers.find(x => x.color[0] > 170 && x.color[1] < 80); l.visible = false; const out = L.composite(res.bg, res.layers, W, H), o = (80 * W + 70) * 4; l.visible = true; assert(out[o] > 200 && out[o + 1] > 190); });
T('merging a layer into the background keeps the others', () => { const red = seg.regions.find(r => r.color[0] > 170 && r.color[1] < 80).id, r2 = L.build(img, W, H, seg, [seg.bgId, red]); assert.strictEqual(r2.layers.length, res.layers.length - 1); });
const px = { bg: png(res.bg, W, H), layers: res.layers.map(l => ({ name: l.name, visible: l.visible, data: png(l.rgba, W, H) })), merged: png(L.composite(res.bg, res.layers, W, H), W, H), thumb: png(res.bg, W, H) };
fs.mkdirSync(path.join(__dirname, '..', 'assets'), { recursive: true }); const dir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'layers-'));
fs.writeFileSync(dir + '/out.ora', L.ora(W, H, px)); fs.writeFileSync(dir + '/out.zip', L.layerZip(px, W, H)); fs.writeFileSync(dir + '/orig.rgba', img);
T('ORA and ZIP validate in Python (zipfile CRCs, mimetype first/stored, stack.xml, PNGs, recomposite)', () => { const r = cp.spawnSync('python3', ['-I', path.join(__dirname, 'layers_check.py'), dir, String(W), String(H), String(res.layers.length)], { encoding: 'utf8' }); console.log(r.stdout.trim()); assert.strictEqual(r.status, 0, r.stderr || r.stdout); });
console.log(t + ' layer tests passed');
