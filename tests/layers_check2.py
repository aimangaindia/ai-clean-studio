import sys, subprocess, os, io
import numpy as np
from PIL import Image, PsdImagePlugin
d, W, H, n = sys.argv[1], int(sys.argv[2]), int(sys.argv[3]), int(sys.argv[4])
# PSD: Pillow reads header, merged image and layer records
im = Image.open(d + '/out.psd'); assert im.size == (W, H) and im.mode == 'RGB'
layers = im.layers; assert len(layers) == n, (len(layers), n); assert layers[0][0] == 'Background' and layers[1][0].startswith('Layer'), [l[0] for l in layers]
merged = np.array(im.convert('RGB')); want = np.frombuffer(open(d + '/merged_hidden.rgba', 'rb').read(), dtype=np.uint8).reshape(H, W, 4)[:, :, :3]
assert np.abs(merged.astype(int) - want.astype(int)).max() == 0, 'PSD merged image differs'
# a layer's own pixels (frame 2 = first object layer): Pillow decodes the channels
im.seek(2); fr = np.array(im.convert('RGBA')); assert fr.shape[0] > 0 and fr[..., 3].max() == 255, 'layer pixels missing'
# PDF: structure, optional content, render
r = subprocess.run(['qpdf', '--check', d + '/out.pdf'], capture_output=True, text=True); assert r.returncode == 0, r.stdout + r.stderr
raw = open(d + '/out.pdf', 'rb').read(); assert raw.count(b'/Type /OCG') == n and b'/OFF [' in raw and b'/OFF [] ' not in raw
import re; rawb = open(d + '/' + ('out.pdf' if 'check2' in sys.argv[0] else 'p.pdf'), 'rb').read(); sm = re.findall(rb'/SMask (\d+) 0 R', rawb); assert len(sm) >= n and all((b'\n' + x + b' 0 obj') in rawb for x in sm), 'SMask references missing'
subprocess.run(['pdftoppm', '-png', '-r', '72', '-singlefile', d + '/out.pdf', d + '/pdfr'], check=True); got = np.array(Image.open(d + '/pdfr.png').convert('RGB'))
assert got.shape[:2] == (H, W), got.shape; diff = np.abs(got.astype(int) - want.astype(int)); assert diff.mean() < 1.0 and (diff.max(axis=2) > 40).mean() < 0.01, 'PDF render differs mean=%.2f' % diff.mean()
print('python check 2: PSD (%d layers, merged exact), PDF valid + renders like preview with hidden layer off' % n)
