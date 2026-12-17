import sys, subprocess, io, zipfile
import numpy as np
from PIL import Image
d, W, H, n = sys.argv[1], int(sys.argv[2]), int(sys.argv[3]), int(sys.argv[4])   # n = layers incl. background
want = np.frombuffer(open(d + '/merged.rgba', 'rb').read(), dtype=np.uint8).reshape(H, W, 4)[:, :, :3].astype(int)
im = Image.open(d + '/p.psd'); assert im.size == (W, H) and len(im.layers) == n, (im.size, len(im.layers)); assert im.layers[0][0] == 'Background'
assert np.abs(np.array(im.convert('RGB')).astype(int) - want).max() == 0, 'PSD merged differs'
assert subprocess.run(['qpdf', '--check', d + '/p.pdf'], capture_output=True).returncode == 0
import re; rawb = open(d + '/' + ('out.pdf' if 'check2' in sys.argv[0] else 'p.pdf'), 'rb').read(); sm = re.findall(rb'/SMask (\d+) 0 R', rawb); assert len(sm) >= n and all((b'\n' + x + b' 0 obj') in rawb for x in sm), 'SMask references missing'
subprocess.run(['pdftoppm', '-png', '-r', '72', '-singlefile', d + '/p.pdf', d + '/pdfr'], check=True); got = np.array(Image.open(d + '/pdfr.png').convert('RGB')).astype(int)
assert got.shape[:2] == (H, W); df = np.abs(got - want); assert df.mean() < 1.0 and (df.max(axis=2) > 40).mean() < 0.015, 'PDF render differs %.2f' % df.mean()
z = zipfile.ZipFile(d + '/p.ora'); assert z.testzip() is None and z.namelist()[0] == 'mimetype'
print('python check 3: PSD %d layers merged exact; PDF renders like the page; ORA valid' % n)
