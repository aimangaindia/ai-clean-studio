import sys, zipfile, io, xml.etree.ElementTree as ET
from PIL import Image
import numpy as np
d, W, H, n = sys.argv[1], int(sys.argv[2]), int(sys.argv[3]), int(sys.argv[4])
orig = np.frombuffer(open(d + '/orig.rgba', 'rb').read(), dtype=np.uint8).reshape(H, W, 4)
z = zipfile.ZipFile(d + '/out.ora'); assert z.testzip() is None
names = z.namelist(); assert names[0] == 'mimetype' and z.getinfo('mimetype').compress_type == 0 and z.read('mimetype') == b'image/openraster'
root = ET.fromstring(z.read('stack.xml')); layers = root.find('stack').findall('layer'); assert len(layers) == n + 1, len(layers)
assert root.get('w') == str(W) and root.get('h') == str(H)
for l in layers: im = Image.open(io.BytesIO(z.read(l.get('src')))); assert im.size == (W, H) and im.mode == 'RGBA'
# stack is top-first: recomposite bottom->top
canvas = Image.new('RGBA', (W, H))
for l in reversed(layers): canvas.alpha_composite(Image.open(io.BytesIO(z.read(l.get('src'))).convert('RGBA') if False else io.BytesIO(z.read(l.get('src')))).convert('RGBA'))
diff = np.abs(np.array(canvas).astype(int) - orig.astype(int)).max(); assert diff == 0, 'ORA recomposite differs by %d' % diff
Image.open(io.BytesIO(z.read('mergedimage.png'))).verify(); Image.open(io.BytesIO(z.read('Thumbnails/thumbnail.png'))).verify()
z2 = zipfile.ZipFile(d + '/out.zip'); assert z2.testzip() is None; nm = z2.namelist(); assert nm[0] == '00-background-rebuilt.png' and 'preview.png' in nm and 'README.txt' in nm and len(nm) == n + 3, nm
for x in nm:
    if x.endswith('.png'): assert Image.open(io.BytesIO(z2.read(x))).size == (W, H)
print('python check: ORA %d layers + zip %d files valid; recomposite exact' % (n + 1, len(nm)))
