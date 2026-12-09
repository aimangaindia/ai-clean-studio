/* Web Worker: scans the alpha channel of the (downscaled) selection mask off the main thread.
   In:  { buf: ArrayBuffer(RGBA), w, h, t }   Out: { count, w, h, bbox: [x0, y0, x1, y1] | null }  (bbox exclusive end) */
self.onmessage = (e) => {
  const { buf, w, h } = e.data;
  const t = e.data.t === undefined ? 8 : e.data.t;
  const d = new Uint8ClampedArray(buf);
  let count = 0, x0 = w, y0 = h, x1 = -1, y1 = -1;
  for (let y = 0; y < h; y++) {
    const row = y * w * 4;
    for (let x = 0; x < w; x++) {
      if (d[row + x * 4 + 3] > t) {
        count++;
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (y < y0) y0 = y;
        if (y > y1) y1 = y;
      }
    }
  }
  self.postMessage({ count, w, h, bbox: count ? [x0, y0, x1 + 1, y1 + 1] : null });
};
