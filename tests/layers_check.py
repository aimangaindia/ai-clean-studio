import sys, zipfile, io, xml.etree.ElementTree as ET
from PIL import Image
import numpy as np
d, W, H, n = sys.argv[1], int(sys.argv[2]), int(sys.argv[3]), int(sys.argv[4])
orig = np.frombuffer(open(d + '/orig.rgba', 'rb').read(), dtype=np.uint8).reshape(H, W, 4)
z = zipfile.ZipFile(d + '/out.ora'); assert z.testzip() is None
names = z.namelist(); assert names[0] == 'mimetype' and z.getinfo('mimetype').compress_type == 0 and z.read('mimetype') == b'image/openraster'
root = ET.fromstring(z.read('stack.xml')); layers = root.find('stack').findall('layer'); assert len(layers) == n + 1, len(layers)
assert root.get('w') == str(W) and root.get('h') == str(H)
for l in layers: im = Image.open(io.BytesIO(z.read(l.get('src')))); assert im.mode == 'RGBA' and im.size[0] <= W and im.size[1] <= H, im.size
# stack is top-first: recomposite bottom->top
canvas = Image.new('RGBA', (W, H))
for l in reversed(layers): canvas.alpha_composite(Image.open(io.BytesIO(z.read(l.get('src')))).convert('RGBA'), (int(l.get('x')), int(l.get('y'))))
diff = np.abs(np.array(canvas).astype(int) - orig.astype(int)).max(); assert diff == 0, 'ORA recomposite differs by %d' % diff
Image.open(io.BytesIO(z.read('mergedimage.png'))).verify(); Image.open(io.BytesIO(z.read('Thumbnails/thumbnail.png'))).verify()
z2 = zipfile.ZipFile(d + '/out.zip'); assert z2.testzip() is None; nm = z2.namelist(); assert nm[0] == '00-background-rebuilt.png' and 'preview.png' in nm and 'README.txt' in nm and 'layers.json' in nm and len(nm) == n + 4, nm
import json; man = json.loads(z2.read('layers.json')); assert man['canvas'] == {'width': W, 'height': H} and len(man['layers']) == n + 1 and all(x['asset'] in nm for x in man['layers']), 'manifest does not match the ZIP'
for x in nm:
    if x.endswith('.png'): assert Image.open(io.BytesIO(z2.read(x))).size == (W, H)
print('python check: ORA %d layers + zip %d files valid (incl. layers.json); recomposite exact' % (n + 1, len(nm)))
