/* AI Clean Studio — front-end logic (vanilla ES6+).
   Everything shown here reflects real backend state: capabilities, job status, progress and results. */
(function () {
  'use strict';

  /* ------------------------------------------------------------------ helpers */
  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => Array.from(r.querySelectorAll(s));
  function el(tag, props = {}, ...kids) {
    const n = document.createElement(tag);
    for (const [k, v] of Object.entries(props)) {
      if (v === undefined || v === null || v === false) continue;
      if (k === 'class') n.className = v;
      else if (k === 'text') n.textContent = v;
      else if (k.startsWith('on')) n.addEventListener(k.slice(2), v);
      else if (k === 'dataset') Object.assign(n.dataset, v);
      else n.setAttribute(k, v === true ? '' : v);
    }
    for (const kid of kids.flat()) if (kid !== undefined && kid !== null) n.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
    return n;
  }
  const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
  const fmtBytes = (n) => n < 1024 ? n + ' B' : n < 1048576 ? (n / 1024).toFixed(1) + ' KB' : (n / 1048576).toFixed(1) + ' MB';
  const fmtTime = (t) => { t = Math.max(0, t || 0); const m = Math.floor(t / 60), s = t - m * 60; return `${m}:${s.toFixed(3).padStart(6, '0')}`; };
  const sleep = (ms) => new Promise(r => setTimeout(r, ms));

  function toast(msg, type = 'info', opts = {}) {
    const t = el('div', { class: 'toast ' + (type === 'info' ? '' : type), role: 'alert' }, el('div', { text: msg }));
    if (opts.action) {
      t.append(el('div', { class: 'row gap' }, el('button', { class: 'btn sm', type: 'button', text: opts.action.label, onclick: () => { t.remove(); opts.action.fn(); } })));
    }
    $('#toasts').append(t);
    setTimeout(() => t.remove(), opts.timeout || (type === 'bad' ? 12000 : 5000));
    return t;
  }
  const errText = (e) => (e && e.message) || 'Something went wrong.';

  /* ------------------------------------------------------------------ state */
  const S = {
    caps: null,
    active: null, // 'image' | 'video'
    image: { info: null, editor: null, cands: [] },
    video: { info: null, editor: null, kf: [], grabT: null, vt: 0, zoom: 1 },
    job: null, abort: null, result: null,
    crfTouched: false, versions: [], sel: 0, lastBody: null, modeTouched: false,
  };

  /* ------------------------------------------------------------------ mask editor */
  class MaskEditor {
    constructor(root, opts = {}) {
      this.root = root; this.kind = opts.kind || 'image'; this.onChange = opts.onChange || (() => {});
      this.tool = 'brush'; this.size = 24; this.z = 1; this.undoS = []; this.redoS = [];
      this.cands = []; this.shape = null; this.poly = null; this.cursor = null; this.stats = { count: 0, coverage: 0, bbox: null };
      this.w = 0; this.h = 0; this.scale = 1; this.worker = null; this._timer = null; this._busy = false;
      this._build();
    }
    _btn(label, tool, title) {
      return el('button', { type: 'button', class: 'btn sm', dataset: { tool }, 'aria-pressed': 'false', title: title || label, text: label,
        onclick: () => this.setTool(tool) });
    }
    _build() {
      const r = this.root; r.textContent = '';
      this.toolBtns = [this._btn('Brush', 'brush', 'Brush (B)'), this._btn('Rectangle', 'rect', 'Rectangle (R)'), this._btn('Freehand', 'free', 'Freehand (F)'),
        this._btn('Polygon', 'poly', 'Polygon (P)'), this._btn('Object (click)', 'wand', 'Click an area: selects the connected region of similar colour'), this._btn('Eraser', 'erase', 'Eraser (E)'), this._btn('Pan / scroll', 'pan', 'Pan: scroll the zoomed image (touch friendly)')];
      this.finishBtn = el('button', { type: 'button', class: 'btn sm primary', text: 'Finish polygon', hidden: true, onclick: () => this.finishPoly() });
      this.sizeIn = el('input', { type: 'range', min: '2', max: '200', value: '24', 'aria-label': 'Brush size', oninput: () => { this.size = +this.sizeIn.value; this._draw(); } });
      this.undoBtn = el('button', { type: 'button', class: 'btn sm', text: '↶ Undo', title: 'Undo (Ctrl+Z)', onclick: () => this.undo() });
      this.redoBtn = el('button', { type: 'button', class: 'btn sm', text: '↷ Redo', title: 'Redo (Ctrl+Shift+Z)', onclick: () => this.redo() });
      this.clearBtn = el('button', { type: 'button', class: 'btn sm', text: 'Clear selection', onclick: () => this.clear() });
      this.growBtn = el('button', { type: 'button', class: 'btn sm', text: 'Grow', title: 'Expand the selection outward', onclick: () => this.morph(this._mstep()) });
      this.shrinkBtn = el('button', { type: 'button', class: 'btn sm', text: 'Shrink', title: 'Contract the selection inward', onclick: () => this.morph(-this._mstep()) });
      this.tolIn = el('input', { type: 'range', min: '4', max: '120', value: '32', 'aria-label': 'Object selection tolerance' });
      this.resetBtn = el('button', { type: 'button', class: 'btn sm', text: 'Reset', title: 'Clear selection, history, candidates and zoom', onclick: () => this.reset() });
      const zin = el('button', { type: 'button', class: 'btn sm', text: '+', 'aria-label': 'Zoom in', onclick: () => this.setZoom(this.z * 1.25) });
      const zout = el('button', { type: 'button', class: 'btn sm', text: '−', 'aria-label': 'Zoom out', onclick: () => this.setZoom(this.z / 1.25) });
      this.zoomBtn = el('button', { type: 'button', class: 'btn sm', text: '100%', onclick: () => this.setZoom(1) });
      this.toolbar = el('div', { class: 'ed-toolbar' },
        el('div', { class: 'ed-group', role: 'group', 'aria-label': 'Selection tools' }, ...this.toolBtns, this.finishBtn),
        el('label', { class: 'ed-size' }, 'Size', this.sizeIn),
        el('div', { class: 'ed-group', role: 'group', 'aria-label': 'History' }, this.undoBtn, this.redoBtn, this.clearBtn, this.resetBtn),
        el('div', { class: 'ed-group', role: 'group', 'aria-label': 'Refine selection' }, this.shrinkBtn, this.growBtn, el('label', { class: 'ed-size' }, 'Object tolerance', this.tolIn)),
        el('div', { class: 'ed-group', role: 'group', 'aria-label': 'Zoom' }, zout, this.zoomBtn, zin));
      this.hint = el('p', { class: 'ed-hint small muted', 'aria-live': 'polite' });
      this.base = el('canvas', { class: 'base' }); this.maskC = el('canvas', { class: 'mask' }); this.over = el('canvas', { class: 'over' });
      this.wrap = el('div', { class: 'zoomwrap' }, this.base, this.maskC, this.over);
      this.stage = el('div', { class: 'stage' }, this.wrap);
      this.readout = el('p', { class: 'small muted top', 'aria-live': 'polite' });
      r.append(this.toolbar, this.hint, this.stage, this.readout);
      r.tabIndex = -1;
      this.bctx = this.base.getContext('2d'); this.mctx = this.maskC.getContext('2d', { willReadFrequently: true }); this.octx = this.over.getContext('2d');
      this.over.addEventListener('pointerdown', (e) => this._down(e));
      this.over.addEventListener('pointermove', (e) => this._move(e));
      this.over.addEventListener('pointerup', (e) => this._up(e));
      this.over.addEventListener('pointercancel', (e) => this._cancel(e));
      this.over.addEventListener('pointerleave', () => { this.cursor = null; this._draw(); });
      this.over.addEventListener('contextmenu', (e) => e.preventDefault());
      r.addEventListener('keydown', (e) => this._key(e));
      this.setTool('brush'); this._updateButtons();
    }
    show() { this.root.hidden = false; }
    hide() { this.root.hidden = true; }
    /* image: loaded HTMLImageElement; fullW/H: the media's real pixel size (for candidate coordinates) */
    setImage(img, fullW, fullH, keepMask = false) {
      const w = img.naturalWidth, h = img.naturalHeight;
      const same = keepMask && this.w === w && this.h === h;
      this.w = w; this.h = h; this.scale = w / (fullW || w);
      for (const c of [this.base, this.maskC, this.over]) { if (c !== this.maskC || !same) { c.width = w; c.height = h; } else if (c.width !== w) { c.width = w; c.height = h; } }
      this.over.width = w; this.over.height = h; this.base.width = w; this.base.height = h;
      this.bctx.drawImage(img, 0, 0, w, h);
      if (!same) { this.mctx.clearRect(0, 0, w, h); this.undoS = []; this.redoS = []; }
      this.maxDepth = clamp(Math.floor(160e6 / (w * h * 4)), 3, 30);
      this.size = Math.max(4, Math.round(Math.max(w, h) / 60));
      this.sizeIn.max = String(Math.max(20, Math.round(Math.max(w, h) / 6))); this.sizeIn.value = String(this.size);
      this.cands = []; this.shape = null; this.poly = null;
      this.show(); this._draw(); this._updateButtons(); this.analyze(true);
    }
    setTool(t) {
      if (this.poly && t !== 'poly') this.poly = null;
      this.tool = t; this.shape = null;
      this.toolBtns.forEach(b => b.setAttribute('aria-pressed', String(b.dataset.tool === t)));
      this.over.style.pointerEvents = t === 'pan' ? 'none' : 'auto';
      this.over.style.cursor = t === 'pan' ? 'grab' : 'crosshair';
      this.finishBtn.hidden = true;
      const hints = {
        brush: 'Paint over the overlay. Everything you paint is what the AI may change.',
        erase: 'Paint over selected areas to remove them from the selection.',
        wand: 'Click an object or area: everything connected to it with a similar colour is selected. Raise “Object tolerance” to include more shades; click again to add more.',
        rect: 'Drag to draw a rectangle.',
        free: 'Press and draw a loop around the area; it is filled when you let go.',
        poly: 'Tap/click to place corners. Click the first point, double-click, press Enter, or use “Finish polygon” to close. Esc cancels.',
        pan: 'Pan mode: drag to scroll around when zoomed in. Pick another tool to draw.',
      };
      this.hint.textContent = hints[t]; this._draw();
    }
    setZoom(z) { this.z = clamp(z, 1, 8); this.wrap.style.width = (this.z * 100) + '%'; this.zoomBtn.textContent = Math.round(this.z * 100) + '%'; }
    /* ---- coordinates */
    _pt(e) {
      const r = this.over.getBoundingClientRect();
      return { x: (e.clientX - r.left) * this.w / r.width, y: (e.clientY - r.top) * this.h / r.height };
    }
    _k() { return this.w / Math.max(1, this.over.getBoundingClientRect().width); }
    /* ---- history */
    _snap() { return this.mctx.getImageData(0, 0, this.w, this.h); }
    _push(snap) { this.undoS.push(snap); if (this.undoS.length > this.maxDepth) this.undoS.shift(); this.redoS = []; this._updateButtons(); this.analyze(); }
    undo() { if (!this.undoS.length) return; this.redoS.push(this._snap()); this.mctx.putImageData(this.undoS.pop(), 0, 0); this._updateButtons(); this.analyze(); }
    redo() { if (!this.redoS.length) return; this.undoS.push(this._snap()); this.mctx.putImageData(this.redoS.pop(), 0, 0); this._updateButtons(); this.analyze(); }
    clear() { if (!this.stats.count && !this._hasInk()) return; const s = this._snap(); this.mctx.clearRect(0, 0, this.w, this.h); this._push(s); }
    _hasInk() { return this.stats.count > 0; }
    reset() {
      this.mctx.clearRect(0, 0, this.w, this.h); this.undoS = []; this.redoS = []; this.cands = []; this.shape = null; this.poly = null;
      this.setZoom(1); this.stage.scrollTo(0, 0); this.setTool('brush'); this._draw(); this._updateButtons(); this.analyze(true);
      this.root.dispatchEvent(new CustomEvent('editor-reset', { bubbles: true }));
    }
    _updateButtons() { this.undoBtn.disabled = !this.undoS.length; this.redoBtn.disabled = !this.redoS.length; this.clearBtn.disabled = !this.stats.count; this.growBtn.disabled = this.shrinkBtn.disabled = !this.stats.count; }
    /* ---- drawing on the mask */
    _ink(fn, erase = false) {
      const c = this.mctx; c.save(); c.globalCompositeOperation = erase ? 'destination-out' : 'source-over';
      c.fillStyle = c.strokeStyle = '#ff2d95'; c.lineCap = 'round'; c.lineJoin = 'round'; fn(c); c.restore();
    }
    _dot(p, erase) { this._ink(c => { c.beginPath(); c.arc(p.x, p.y, this.size / 2, 0, Math.PI * 2); c.fill(); }, erase); }
    _line(a, b, erase) { this._ink(c => { c.lineWidth = this.size; c.beginPath(); c.moveTo(a.x, a.y); c.lineTo(b.x, b.y); c.stroke(); }, erase); }
    _down(e) {
      if (this.tool === 'pan') return;
      this.root.focus({ preventScroll: true });
      if (e.button !== undefined && e.button > 0) return;
      if (this.tool === 'wand') { e.preventDefault(); this._wand(this._pt(e)); return; }
      e.preventDefault(); this.over.setPointerCapture(e.pointerId);
      const p = this._pt(e); this.drag = { p0: p, last: p, moved: false, snap: null };
      if (this.tool === 'brush' || this.tool === 'erase') { this.drag.snap = this._snap(); this._dot(p, this.tool === 'erase'); this._renderMask(); }
      else if (this.tool === 'rect') this.shape = { type: 'rect', a: p, b: p };
      else if (this.tool === 'free') this.shape = { type: 'free', pts: [p] };
      this._draw();
    }
    _move(e) {
      const p = this._pt(e); this.cursor = (e.pointerType === 'mouse' || e.pointerType === 'pen') ? p : null;
      if (this.drag) {
        const d = this.drag; if (Math.hypot(p.x - d.p0.x, p.y - d.p0.y) > 3 * this._k()) d.moved = true;
        if (this.tool === 'brush' || this.tool === 'erase') { this._line(d.last, p, this.tool === 'erase'); d.last = p; }
        else if (this.shape && this.shape.type === 'rect') this.shape.b = p;
        else if (this.shape && this.shape.type === 'free') this.shape.pts.push(p);
        else if (this.tool === 'poly' && this.poly) this.poly.hover = p;
      } else if (this.tool === 'poly' && this.poly) this.poly.hover = p;
      this._draw();
    }
    _up(e) {
      const d = this.drag; if (!d) return; this.drag = null;
      try { this.over.releasePointerCapture(e.pointerId); } catch (_) { /* already released */ }
      const p = this._pt(e);
      if (this.tool === 'brush' || this.tool === 'erase') { this._push(d.snap); }
      else if (this.tool === 'rect' && this.shape) {
        const s = this.shape; this.shape = null;
        const x = Math.min(s.a.x, s.b.x), y = Math.min(s.a.y, s.b.y), w = Math.abs(s.a.x - s.b.x), h = Math.abs(s.a.y - s.b.y);
        if (w > 2 && h > 2) { const snap = this._snap(); this._ink(c => c.fillRect(x, y, w, h)); this._push(snap); }
      } else if (this.tool === 'free' && this.shape) {
        const pts = this.shape.pts; this.shape = null;
        if (pts.length >= 3) { const snap = this._snap(); this._ink(c => { c.beginPath(); pts.forEach((q, i) => i ? c.lineTo(q.x, q.y) : c.moveTo(q.x, q.y)); c.closePath(); c.fill(); }); this._push(snap); }
      } else if (this.tool === 'poly') {
        if (d.moved) { this._draw(); return; } // a drag in polygon mode is ignored
        const now = performance.now();
        if (!this.poly) this.poly = { pts: [], hover: p, t: 0, lp: null };
        const P = this.poly;
        const near = (a, b) => Math.hypot(a.x - b.x, a.y - b.y) < 14 * this._k();
        if (P.pts.length >= 3 && near(p, P.pts[0])) { this.finishPoly(); return; }
        if (P.lp && now - P.t < 350 && near(p, P.lp) && P.pts.length >= 3) { this.finishPoly(); return; }
        P.pts.push(p); P.t = now; P.lp = p; this.finishBtn.hidden = P.pts.length < 3;
        this.hint.textContent = `${P.pts.length} point(s). Click the first point, press Enter or “Finish polygon” to close; Backspace removes the last point; Esc cancels.`;
      }
      this._renderMask(); this._draw();
    }
    _cancel() { if (this.drag && this.drag.snap) { this.mctx.putImageData(this.drag.snap, 0, 0); } this.drag = null; this.shape = null; this._draw(); }
    finishPoly() {
      const P = this.poly; if (!P || P.pts.length < 3) return;
      const snap = this._snap(); this._ink(c => { c.beginPath(); P.pts.forEach((q, i) => i ? c.lineTo(q.x, q.y) : c.moveTo(q.x, q.y)); c.closePath(); c.fill(); });
      this._push(snap); this.poly = null; this.finishBtn.hidden = true; this.setTool('poly'); this._draw();
    }
    _key(e) {
      const k = e.key.toLowerCase();
      if ((e.ctrlKey || e.metaKey) && k === 'z') { e.preventDefault(); e.shiftKey ? this.redo() : this.undo(); return; }
      if ((e.ctrlKey || e.metaKey) && k === 'y') { e.preventDefault(); this.redo(); return; }
      if (e.target && /^(input|select|textarea)$/i.test(e.target.tagName)) return;
      if (k === 'enter' && this.poly) { e.preventDefault(); this.finishPoly(); }
      else if (k === 'escape' && this.poly) { this.poly = null; this.finishBtn.hidden = true; this._draw(); }
      else if (k === 'backspace' && this.poly) { e.preventDefault(); this.poly.pts.pop(); this.finishBtn.hidden = this.poly.pts.length < 3; this._draw(); }
      else if ({ b: 'brush', e: 'erase', r: 'rect', f: 'free', p: 'poly' }[k] && !e.ctrlKey && !e.metaKey) this.setTool({ b: 'brush', e: 'erase', r: 'rect', f: 'free', p: 'poly' }[k]);
    }
    _eng_() { return this._eng || (this._eng = makeEngine()); }
    _notice(msg) { this.root.dispatchEvent(new CustomEvent('editor-notice', { bubbles: true, detail: { msg } })); }
    _mstep() { return Math.max(1, Math.round(Math.max(this.w, this.h) / 300)); }
    _wand(p) {
      const img = this.bctx.getImageData(0, 0, this.w, this.h), res = this._eng_().floodSelect(img.data, this.w, this.h, Math.round(p.x), Math.round(p.y), +this.tolIn.value);
      if (res.leaked) { this._notice('That colour area spreads over most of the image at this tolerance. Lower “Object tolerance” or use another tool.'); return; }
      if (!res.count) { this._notice('Nothing could be selected there.'); return; }
      const snap = this._snap(), cur = this.mctx.getImageData(0, 0, this.w, this.h), d = cur.data;
      for (let i = 0; i < res.mask.length; i++) if (res.mask[i]) { d[i * 4] = 255; d[i * 4 + 1] = 45; d[i * 4 + 2] = 149; d[i * 4 + 3] = 255; }
      this.mctx.putImageData(cur, 0, 0); this._push(snap); this._draw();
    }
    /* grow (delta > 0) or shrink (delta < 0) the selection by |delta| editor pixels */
    morph(delta) {
      if (!this.stats.count || !delta) return;
      const snap = this._snap(), cur = this.mctx.getImageData(0, 0, this.w, this.h), d = cur.data, m = new Uint8Array(this.w * this.h);
      for (let i = 0; i < m.length; i++) m[i] = d[i * 4 + 3] > 127 ? 1 : 0;
      const E = this._eng_(), out = delta > 0 ? E.dilateMask(m, this.w, this.h, delta) : E.erodeMask(m, this.w, this.h, -delta);
      for (let i = 0; i < out.length; i++) { if (out[i]) { d[i * 4] = 255; d[i * 4 + 1] = 45; d[i * 4 + 2] = 149; d[i * 4 + 3] = 255; } else d[i * 4 + 3] = 0; }
      this.mctx.putImageData(cur, 0, 0); this._push(snap); this._draw();
    }
    _renderMask() { /* the mask canvas is displayed directly; nothing to composite */ }
    /* ---- candidates (coordinates arrive in the media's full resolution) */
    setCandidates(list) { this.cands = list.map(c => ({ id: c.id, kind: c.kind, x: c.x * this.scale, y: c.y * this.scale, w: c.w * this.scale, h: c.h * this.scale, added: false })); this._draw(); }
    addCandidate(id) {
      const c = this.cands.find(q => q.id === id); if (!c) return;
      const snap = this._snap(); this._ink(ctx => ctx.fillRect(c.x, c.y, c.w, c.h)); this._push(snap); c.added = true; this._draw();
    }
    dismissCandidate(id) { this.cands = this.cands.filter(c => c.id !== id); this._draw(); }
    /* ---- overlay rendering */
    _draw() {
      const c = this.octx; if (!this.w) return; c.clearRect(0, 0, this.w, this.h); const k = this._k();
      c.lineWidth = 2 * k; c.font = `${Math.round(13 * k)}px sans-serif`;
      for (const q of this.cands) {
        c.setLineDash([8 * k, 5 * k]); c.strokeStyle = q.added ? '#34d399' : '#22d3ee'; c.strokeRect(q.x, q.y, q.w, q.h);
        c.setLineDash([]); c.fillStyle = q.added ? '#34d399' : '#22d3ee'; c.fillText(`#${q.id} ${q.kind}`, q.x + 3 * k, Math.max(14 * k, q.y - 4 * k));
      }
      c.setLineDash([6 * k, 4 * k]); c.strokeStyle = '#ffffff';
      if (this.shape && this.shape.type === 'rect') { const s = this.shape; c.strokeRect(Math.min(s.a.x, s.b.x), Math.min(s.a.y, s.b.y), Math.abs(s.a.x - s.b.x), Math.abs(s.a.y - s.b.y)); }
      if (this.shape && this.shape.type === 'free') { c.beginPath(); this.shape.pts.forEach((q, i) => i ? c.lineTo(q.x, q.y) : c.moveTo(q.x, q.y)); c.stroke(); }
      if (this.poly) {
        const P = this.poly; c.beginPath(); P.pts.forEach((q, i) => i ? c.lineTo(q.x, q.y) : c.moveTo(q.x, q.y)); if (P.hover && P.pts.length) c.lineTo(P.hover.x, P.hover.y); c.stroke(); c.setLineDash([]);
        P.pts.forEach((q, i) => { c.fillStyle = i === 0 ? '#34d399' : '#fff'; c.beginPath(); c.arc(q.x, q.y, (i === 0 ? 6 : 4) * k, 0, 7); c.fill(); });
      }
      c.setLineDash([]);
      if (this.cursor && (this.tool === 'brush' || this.tool === 'erase')) { c.strokeStyle = this.tool === 'erase' ? '#fbbf24' : '#fff'; c.lineWidth = 1.5 * k; c.beginPath(); c.arc(this.cursor.x, this.cursor.y, this.size / 2, 0, 7); c.stroke(); }
    }
    /* ---- analysis in a Web Worker (coverage + bounding box of the selection) */
    analyze(immediate = false) {
      clearTimeout(this._timer);
      const run = () => this._analyzeNow();
      if (immediate) this._pending = run(); else this._timer = setTimeout(() => { this._pending = run(); }, 180);
    }
    analyzeNow() { clearTimeout(this._timer); this._pending = this._analyzeNow(); return this._pending; }
    _analyzeNow() {
      if (!this.w) return Promise.resolve(this.stats);
      const m = Math.min(1, 1024 / Math.max(this.w, this.h)), sw = Math.max(1, Math.round(this.w * m)), sh = Math.max(1, Math.round(this.h * m));
      const tmp = this._tmp || (this._tmp = document.createElement('canvas')); tmp.width = sw; tmp.height = sh;
      const tc = tmp.getContext('2d', { willReadFrequently: true }); tc.clearRect(0, 0, sw, sh); tc.drawImage(this.maskC, 0, 0, sw, sh);
      const data = tc.getImageData(0, 0, sw, sh);
      return new Promise((resolve) => {
        const done = (res) => {
          this.stats = { count: res.count, coverage: res.count / (sw * sh), bbox: res.bbox ? [res.bbox[0] / sw, res.bbox[1] / sh, res.bbox[2] / sw, res.bbox[3] / sh] : null };
          this.readout.textContent = res.count ? `Selected: ${(this.stats.coverage * 100).toFixed(this.stats.coverage < .01 ? 2 : 1)}% of the ${this.kind === 'video' ? 'frame' : 'image'}.` : 'Nothing selected yet.';
          this._updateButtons(); this.onChange(this); resolve(this.stats);
        };
        const inline = () => { const d = data.data; let n = 0, x0 = sw, y0 = sh, x1 = -1, y1 = -1; for (let y = 0; y < sh; y++) for (let x = 0; x < sw; x++) if (d[(y * sw + x) * 4 + 3] > 8) { n++; if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; } done({ count: n, bbox: n ? [x0, y0, x1 + 1, y1 + 1] : null }); };
        try {
          if (!this.worker) { this.worker = new Worker('mask-worker.js'); }
          const w = this.worker; w.onerror = () => { this.worker = null; inline(); };
          w.onmessage = (ev) => done(ev.data);
          w.postMessage({ buf: data.data.buffer, w: sw, h: sh, t: 8 }, [data.data.buffer]);
        } catch (_) { inline(); }
      });
    }
    /* PNG of the selection: white = restore, black = keep */
    async maskBase64() {
      const out = document.createElement('canvas'); out.width = this.w; out.height = this.h; const c = out.getContext('2d');
      c.fillStyle = '#000'; c.fillRect(0, 0, this.w, this.h);
      const tmp = document.createElement('canvas'); tmp.width = this.w; tmp.height = this.h; const t = tmp.getContext('2d');
      t.drawImage(this.maskC, 0, 0); t.globalCompositeOperation = 'source-in'; t.fillStyle = '#fff'; t.fillRect(0, 0, this.w, this.h);
      c.drawImage(tmp, 0, 0);
      const blob = await new Promise(r => out.toBlob(r, 'image/png'));
      if (!blob) throw new Error('Could not encode the selection.');
      return await new Promise((res, rej) => { const fr = new FileReader(); fr.onload = () => res(String(fr.result).split(',')[1]); fr.onerror = rej; fr.readAsDataURL(blob); });
    }
    /* put a saved selection (white = restore) back on the editor */
    async loadMask(blob) {
      const bmp = await createImageBitmap(blob), t = document.createElement('canvas'); t.width = this.w; t.height = this.h; const x = t.getContext('2d', { willReadFrequently: true });
      x.drawImage(bmp, 0, 0, this.w, this.h); bmp.close(); const d = x.getImageData(0, 0, this.w, this.h), p = d.data;
      for (let i = 0; i < p.length; i += 4) { const on = p[i] > 127; p[i] = 255; p[i + 1] = 45; p[i + 2] = 149; p[i + 3] = on ? 255 : 0; }
      const snap = this._snap(); this.mctx.putImageData(d, 0, 0); this._push(snap); this._draw();
    }
    get selected() { return this.stats.count > 0; }
  }

  /* ------------------------------------------------------------------ capabilities */
  function engineById(list, name) { return list.find(e => e.name === name); }

  function renderCaps() {
    const caps = S.caps, box = $('#capStatus'); box.textContent = '';
    if (!caps) return;
    const row = (ok, label, detail) => el('li', {}, el('span', { class: 'dot ' + (ok ? 'ok' : 'off'), 'aria-hidden': 'true' }),
      el('span', {}, el('strong', { text: label }), ' ', el('span', { class: 'muted', text: ok ? 'ready' : 'not configured' }), detail ? el('br') : null, detail ? el('span', { class: 'muted small', text: detail }) : null));
    const items = [];
    for (const e of caps.engines.image) items.push(row(e.available, e.label, e.available ? null : e.unavailable_reason));
    const vf = caps.engines.video.find(v => v.name === 'framewise_fallback');
    items.push(row(!!vf && vf.available, 'Video: frame-by-frame fallback', 'Not a temporal AI model; moving backgrounds may shimmer.'));
    const vg = caps.engines.video.find(v => v.genuine_video_model);
    items.push(row(!!vg && vg.available, 'Video: genuine inpainting model', vg && vg.available ? null : (vg && vg.unavailable_reason)));
    items.push(row(caps.ffmpeg.available, 'Video export (MediaRecorder)', caps.ffmpeg.available ? null : caps.ffmpeg.reason));
    box.append(el('h4', { text: 'What this browser can do right now' }), el('ul', {}, items),
      el('p', { class: 'small muted top', text: 'Everything runs on this device; nothing is uploaded. Detection is heuristic; results vary.' }));
    $$('[data-limit]').forEach(n => { const v = caps.limits[n.dataset.limit]; if (v !== undefined) n.textContent = v; });
    $('#dlRetention').textContent = 'Privacy: files never leave this device. Results live in this tab until you delete them or close it.';
    // engine select
    const sel = $('#engineSelect'); sel.textContent = '';
    sel.append(el('option', { value: 'auto', text: 'Auto (best available)' }));
    for (const e of caps.engines.image) sel.append(el('option', { value: e.name, text: e.label + (e.available ? '' : ' — unavailable'), disabled: !e.available }));
    // neural-dependent options
    const neural = caps.neural_available;
    for (const id of ['optA', 'optF']) { const cb = $('#' + id); cb.disabled = !neural; if (!neural) cb.checked = false; cb.closest('.opt').classList.toggle('disabled', !neural); }
    $$('[data-needs-neural]').forEach(n => { n.textContent = neural ? 'a neural engine is configured' : 'unavailable: the browser edition ships no neural model (see README)'; });
    $('#crfWrap').hidden = false;
    updateNotes();
  }

  function activeEngineName() {
    const v = $('#engineSelect').value; if (v !== 'auto') return v;
    const c = S.caps; if (!c) return 'adaptive';
    return 'adaptive';
  }
  const radioVal = (name) => (document.querySelector(`input[name="${name}"]:checked`) || {}).value;

  function updateNotes() {
    const c = S.caps; if (!c) return;
    const eng = engineById(c.engines.image, activeEngineName()); const q = radioVal('quality') || 'standard';
    if (eng) {
      const p = eng.quality[q] || {};
      const pairs = Object.entries(p).filter(([, v]) => v !== null && v !== undefined).map(([k, v]) => `${k.replace(/_/g, ' ')}: ${v}`).join(', ');
      $('#qualityNote').textContent = `${q[0].toUpperCase() + q.slice(1)} on “${eng.label}” sets: ${pairs || 'no tunable parameters'}.` + (eng.kind === 'classical' ? ' (The classical engine only changes radius and margin.)' : '');
      $('#engineNote').textContent = eng.description + (eng.sends_data_off_server ? ' ⚠ Sends the selected crop to an external service.' : '');
    }
    const vg = c.engines.video.find(v => v.genuine_video_model);
    const rm = (c.restore_modes || []).find(m => m.id === radioVal('mode'));
    $('#modeNote').textContent = rm ? rm.summary : '';
    $('#camoNote').textContent = 'Ticked steps are applied after inpainting. Options A and F need a neural model, which the browser edition does not include.';
    if (!S.crfTouched) { $('#crf').value = c.quality_presets.video_crf[q]; $('#crfOut').textContent = $('#crf').value; }
    $('#engineNote').textContent += S.active === 'video' ? (vg && vg.available ? ' Video: genuine video model will be used.' : ' Video: no genuine video model is configured; the labelled frame-by-frame fallback will be used.') : '';
  }

  /* ------------------------------------------------------------------ status panel */
  const STATUS = {
    waiting: ['Waiting for upload', ''], uploading: ['Uploading', 'busy'], queued: ['Queued', 'busy'], preparing_media: ['Preparing media', 'busy'], detecting: ['Detecting candidate regions', 'busy'],
    processing: ['Processing', 'busy'], reconstructing_video: ['Reconstructing video', 'busy'], finalizing: ['Finalizing', 'busy'], completed: ['Completed', 'ok'], failed: ['Failed', 'bad'], cancelled: ['Cancelled', 'bad'], ready: ['Ready', ''],
  };
  function setStatus(key, msg, progress, extra = {}) {
    const [label, cls] = STATUS[key] || [key, 'busy'];
    const b = $('#statusBadge'); b.textContent = label; b.className = 'badge ' + cls;
    $('#statusMsg').textContent = msg || '';
    const bar = $('#statusBar'); const busy = cls === 'busy';
    bar.classList.toggle('indeterminate', busy && (progress === null || progress === undefined));
    const pct = progress === null || progress === undefined ? (key === 'completed' ? 100 : 0) : Math.round(progress * 100);
    $('i', bar).style.width = (busy && (progress === null || progress === undefined)) ? '' : pct + '%'; bar.setAttribute('aria-valuenow', String(pct));
    $('#statusStage').textContent = extra.stage || '—'; $('#statusElapsed').textContent = extra.elapsed ? `${extra.elapsed}s elapsed` : '';
    const notes = $('#statusNotes'); notes.textContent = '';
    for (const n of extra.notes || []) notes.append(el('li', { text: n }));
  }

  /* ------------------------------------------------------------------ uploads */
  function validateClient(file, kind) {
    const exts = kind === 'image' ? ['jpg', 'jpeg', 'png', 'webp', 'bmp', 'tif', 'tiff'] : ['mp4', 'mov', 'webm', 'mkv'];
    const ext = (file.name.split('.').pop() || '').toLowerCase();
    if (!exts.includes(ext)) return `Unsupported file type “.${ext}”. Allowed: ${exts.join(', ')}.`;
    const max = S.caps ? S.caps.limits[kind === 'image' ? 'max_image_mb' : 'max_video_mb'] : (kind === 'image' ? 25 : 300);
    if (file.size > max * 1048576) return `This file is ${fmtBytes(file.size)}; the limit is ${max} MB.`;
    if (file.size === 0) return 'The file is empty.';
    return null;
  }
  const loadImg = (url) => new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = () => rej(new Error('The image could not be displayed.')); i.src = url; });

  function infoList(node, pairs) { node.textContent = ''; for (const [k, v] of pairs) node.append(el('div', {}, el('dt', { text: k }), el('dd', { text: v }))); node.hidden = false; }

  async function handleUpload(kind, file) {
    const err = validateClient(file, kind); if (err) { toast(err, 'bad'); return; }
    const bar = $(kind === 'image' ? '#imgUp' : '#vidUp'); bar.hidden = false; $('i', bar).style.width = '0';
    setStatus('uploading', `Uploading ${file.name}…`, 0, { stage: 'Upload' });
    try {
      const info = await (kind === 'image' ? API.uploadImage : API.uploadVideo)(file, (p) => { $('i', bar).style.width = (p * 100) + '%'; setStatus('uploading', `Uploading ${file.name}… ${Math.round(p * 100)}%`, p, { stage: 'Upload' }); });
      const prev = S[kind].info; if (prev) API.deleteMedia(prev.media_id).catch(() => {});
      S[kind].info = info;
      if (kind === 'image') await onImageReady(info); else await onVideoReady(info);
      setActive(kind);
      setStatus('ready', `${kind === 'image' ? 'Image' : 'Video'} ready. Select the region to restore.`, 0, { stage: 'Waiting for selection' });
    } catch (e) {
      setStatus('failed', errText(e), 0, { stage: 'Upload' });
      toast(errText(e), 'bad', e.recoverable ? { action: { label: 'Try again', fn: () => handleUpload(kind, file) } } : {});
    } finally { setTimeout(() => { bar.hidden = true; }, 600); }
  }

  async function onImageReady(info) {
    infoList($('#imgInfo'), [['File', info.name], ['Format', (info.format || '').toUpperCase()], ['Resolution', `${info.width} × ${info.height}px`], ['Size', fmtBytes(info.size_bytes)], ['Megapixels', info.megapixels + ' MP']]);
    const img = await loadImg(API.url(info.url));
    if (!S.image.editor) S.image.editor = new MaskEditor($('#imgEditor'), { kind: 'image', onChange: updateStart });
    S.image.editor.setImage(img, info.width, info.height);
    $('#imgActions').hidden = false; $('#imgCands').textContent = ''; S.image.cands = [];
    $('#imgEditor').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }

  /* ------------------------------------------------------------------ video workspace */
  const V = () => $('#vidPlayer');
  function vFps() { return S.video.info ? S.video.info.fps : 30; }
  function vDur() { return S.video.info ? S.video.info.duration : 0; }
  function vSetTime(t, fromVideo = false) {
    const s = S.video; s.vt = clamp(t, 0, Math.max(0, vDur() - 1 / vFps()));
    if (!fromVideo) { try { V().currentTime = s.vt; } catch (_) { /* not seekable yet */ } }
    $('#vSeek').value = vDur() ? Math.round(s.vt / vDur() * 1000) : 0;
    $('#vTime').textContent = `${fmtTime(s.vt)} · frame ${Math.round(s.vt * vFps())}`;
  }
  async function onVideoReady(info) {
    const s = S.video; s.kf = []; s.grabT = null; renderKf();
    infoList($('#vidInfo'), [['File', info.name], ['Container', (info.detected_container || info.container || '').toUpperCase()], ['Codec', info.codec], ['Resolution', `${info.width} × ${info.height}px`],
      ['Frame rate', info.fps + ' fps'], ['Duration', info.duration + ' s'], ['Frames', '≈ ' + info.frames], ['Audio', info.has_audio ? (info.audio_codec || 'yes') : 'none']]);
    $('#vidWork').hidden = false; $('#vDur').textContent = `of ${fmtTime(info.duration)}`; $('#vEnd').max = info.duration; $('#vEnd').value = ''; $('#vStart').value = '0';
    const v = V(); $('#vidPlayErr').hidden = true; v.src = API.url(info.url); v.load();
    if (!s.editor) s.editor = new MaskEditor($('#vidEditor'), { kind: 'video', onChange: updateStart });
    s.editor.hide(); vSetTime(0, true); setVZoom(1);
    $('#vidWork').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }
  function setVZoom(z) { S.video.zoom = clamp(z, 1, 6); $('#vidZoomWrap').style.width = (S.video.zoom * 100) + '%'; $('#vZoomReset').textContent = Math.round(S.video.zoom * 100) + '%'; }

  async function grabFrame() {
    const s = S.video; if (!s.info) return;
    const btn = $('#vGrab'); btn.disabled = true; const label = btn.textContent; btn.textContent = 'Extracting frame…';
    try {
      const t = s.vt; const res = await API.extractFrames(s.info.media_id, t); const f = res.frames[0];
      const img = await loadImg(API.url(f.url));
      s.editor.setImage(img, s.info.width, s.info.height, true); s.grabT = t; s.editor.show();
      $('#vidEditor').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      toast(`Frame ${f.frame_index} (${fmtTime(t)}) loaded. Mark the region to restore.`, 'ok', { timeout: 3500 });
      updateStart();
    } catch (e) { toast(errText(e), 'bad', { action: { label: 'Retry', fn: grabFrame } }); }
    finally { btn.disabled = false; btn.textContent = label; }
  }

  function renderKf() {
    const list = $('#kfList'); list.textContent = ''; const kf = S.video.kf.sort((a, b) => a.t - b.t), auto = kf.filter(k => k.auto), manual = kf.filter(k => !k.auto);
    if (auto.length) list.append(el('li', {}, el('span', { text: `Tracked ${auto.length} positions, ${fmtTime(auto[0].t)} → ${fmtTime(auto[auto.length - 1].t)}` }),
      el('button', { class: 'btn sm danger', type: 'button', text: 'Clear tracking', onclick: () => { S.video.kf = S.video.kf.filter(k => !k.auto); renderKf(); updateStart(); } })));
    manual.forEach((k, i) => list.append(el('li', {}, el('span', { text: `#${i + 1} · ${fmtTime(k.t)} · x ${(k.x * 100).toFixed(1)}% y ${(k.y * 100).toFixed(1)}% · ${(k.w * 100).toFixed(1)}×${(k.h * 100).toFixed(1)}%` }),
      el('button', { class: 'btn sm danger', type: 'button', text: 'Remove', onclick: () => { S.video.kf.splice(S.video.kf.indexOf(k), 1); renderKf(); updateStart(); } }))));
  }
  async function trackFromSelection() {
    const s = S.video, ed = s.editor, btn = $('#kfTrack');
    if (s.tracking) { s.tracking.abort(); return; }
    if (!ed || !ed.root || ed.root.hidden || s.grabT === null) { toast('Grab a frame first, then draw a rectangle around the mark.', 'warn'); return; }
    const b = ed.stats.bbox; if (!b) { toast('Draw a rectangle around the mark on this frame first.', 'warn'); return; }
    const rect = { x: clamp(b[0], 0, 0.999), y: clamp(b[1], 0, 0.999), w: clamp(b[2] - b[0], 0.002, 1), h: clamp(b[3] - b[1], 0.002, 1) };
    document.querySelector('input[name="vregion"][value="moving"]').checked = true; $('#kfBox').hidden = false;
    const ctl = new AbortController(); s.tracking = ctl; const label = btn.textContent; btn.textContent = 'Stop tracking'; $('#trackNote').textContent = 'Tracking… 0%';
    setStatus('processing', 'Tracking the mark through the video…', null, { stage: 'Tracking' });
    try {
      const res = await API.trackRegion(s.info.media_id, rect, s.grabT, { signal: ctl.signal, onProgress: (f) => { $('#trackNote').textContent = `Tracking… ${Math.round(f * 100)}%`; } });
      const t0 = res.keyframes[0].t, t1 = res.keyframes[res.keyframes.length - 1].t;
      s.kf = s.kf.filter(k => k.t < t0 - 1e-3 || k.t > t1 + 1e-3).concat(res.keyframes.map(k => ({ t: k.t, x: k.x, y: k.y, w: k.w, h: k.h, auto: true }))); renderKf(); ed.clear();
      if (res.lost.length) { const l = res.lost[0]; $('#trackNote').textContent = `Tracking stopped at ${fmtTime(l.t)} (${l.direction}): the mark could not be found with confidence. Move the playhead there, grab the frame, mark it again and press Track again.`; toast(`Tracking lost the mark at ${fmtTime(l.t)}. Correct it there and track again.`, 'warn', { timeout: 9000 }); }
      else $('#trackNote').textContent = `Tracked ${res.keyframes.length} positions across ${fmtTime(t0)} → ${fmtTime(t1)}. Check them by playing the result, and fix any spot by marking it again.`;
      setStatus('ready', 'Tracking finished.', 0, { stage: 'Waiting for selection' });
    } catch (e) {
      if (e && e.name === 'AbortError') $('#trackNote').textContent = 'Tracking stopped.'; else { $('#trackNote').textContent = errText(e); toast(errText(e), 'bad'); }
      setStatus('ready', 'Ready.', 0, {});
    } finally { s.tracking = null; btn.textContent = label; updateStart(); }
  }
  function addKeyframe() {
    const s = S.video, ed = s.editor;
    if (!ed || !ed.root || ed.root.hidden || s.grabT === null) { toast('Grab a frame first.', 'warn'); return; }
    const b = ed.stats.bbox; if (!b) { toast('Select the region on this frame first (any tool). Its bounding box becomes the keyframe.', 'warn'); return; }
    const x = clamp(b[0], 0, 0.999), y = clamp(b[1], 0, 0.999), w = clamp(b[2] - b[0], 0.002, 1 - x), h = clamp(b[3] - b[1], 0.002, 1 - y);
    s.kf = s.kf.filter(k => Math.abs(k.t - s.grabT) > 1e-3); s.kf.push({ t: s.grabT, x, y, w, h }); renderKf();
    ed.clear(); toast(`Keyframe added at ${fmtTime(s.grabT)}. Move the playhead, grab another frame and mark the region again.`, 'ok'); updateStart();
  }

  /* ------------------------------------------------------------------ detection UI */
  function focusList() { return $$('#focusChips .chip[aria-pressed="true"]').map(c => c.dataset.focus); }
  function renderCands(kind, res) {
    const box = $(kind === 'image' ? '#imgCands' : '#vidCands'); box.textContent = '';
    const ed = S[kind].editor; ed.setCandidates(res.candidates);
    if (!res.candidates.length) box.append(el('p', { class: 'cand-note', text: (res.note || 'No candidates found.') + ' This does not mean the media has no overlay — you can always select the region yourself.' }));
    else {
      box.append(el('p', { class: 'cand-note', text: res.disclaimer || 'Heuristic suggestions; review each one.' }));
      for (const c of res.candidates) {
        const card = el('div', { class: 'cand', id: `${kind}-cand-${c.id}` }, el('div', { class: 'tagk', text: `#${c.id} · ${c.kind} · ${c.confidence} confidence (${c.score})` }), el('div', { text: c.reason }),
          el('div', { class: 'small muted', text: `${c.w}×${c.h}px at (${c.x}, ${c.y})` }));
        const add = el('button', { class: 'btn sm primary', type: 'button', text: 'Add to selection', onclick: () => { ed.addCandidate(c.id); card.classList.add('added'); add.disabled = true; add.textContent = 'Added'; } });
        card.append(el('div', { class: 'row gap' }, add, el('button', { class: 'btn sm', type: 'button', text: 'Dismiss', onclick: () => { ed.dismissCandidate(c.id); card.remove(); } })));
        box.append(card);
      }
      if (res.candidates.length > 1) box.append(el('button', { class: 'btn sm', type: 'button', text: 'Add all', onclick: () => $$('.btn.primary', box).forEach(b => b.click()) }));
    }
    if (res.note && res.candidates.length) box.append(el('p', { class: 'cand-note', text: res.note }));
  }
  async function detect(kind) {
    const s = S[kind]; if (!s.info) { toast(`Upload a ${kind} first.`, 'warn'); return; }
    if (kind === 'video' && (!s.editor.root || s.editor.root.hidden)) { await grabFrame(); if (s.editor.root.hidden) return; }
    const btn = $(kind === 'image' ? '#imgDetect' : '#vidDetect'); btn.disabled = true; const label = btn.textContent; btn.textContent = 'Scanning…';
    setStatus('detecting', 'Looking for candidate overlays (heuristic)…', null, { stage: 'Detection' });
    try {
      const res = await (kind === 'image' ? API.detectImage : API.detectVideo)(s.info.media_id, focusList());
      renderCands(kind, res); setStatus('ready', `${res.candidates.length} candidate(s) found. Review them before adding.`, 0, { stage: 'Waiting for selection' });
    } catch (e) { setStatus('failed', errText(e), 0, { stage: 'Detection' }); toast(errText(e), 'bad', { action: { label: 'Retry', fn: () => detect(kind) } }); }
    finally { btn.disabled = false; btn.textContent = label; }
  }

  /* ------------------------------------------------------------------ active media + start gating */
  function setActive(kind) {
    S.active = kind; $('#activeMedia').textContent = S[kind].info ? `${kind === 'image' ? 'Image' : 'Video'}: ${S[kind].info.name}` : 'none yet';
    $('#useImage').hidden = !(S.image.info && S.video.info && kind !== 'image'); $('#useVideo').hidden = !(S.image.info && S.video.info && kind !== 'video');
    $('#crfWrap').hidden = kind !== 'video'; $('#optE').closest('.opt').classList.toggle('disabled', kind !== 'video'); $('#optE').disabled = kind !== 'video';
    const vr = document.querySelector('input[name="mode"][value="video"]'); if (vr) { vr.disabled = kind !== 'video'; const card = vr.closest('label'); if (card) card.classList.toggle('disabled', kind !== 'video');
      if (kind !== 'video' && vr.checked) document.querySelector('input[name="mode"][value="contextual"]').checked = true;
      else if (kind === 'video' && !S.modeTouched && radioVal('mode') === 'contextual') vr.checked = true; }
    $('#camoBox').hidden = radioVal('mode') !== 'camouflage';
    updateNotes(); updateStart();
  }
  function selectionReady() {
    if (S.active === 'image') return S.image.editor && S.image.editor.selected;
    if (S.active === 'video') { const moving = radioVal('vregion') === 'moving'; return moving ? S.video.kf.length > 0 : (S.video.editor && S.video.editor.selected); }
    return false;
  }
  function updateStart() {
    const busy = S.job && ['queued', 'preparing_media', 'detecting', 'processing', 'reconstructing_video', 'finalizing'].includes(S.job.status);
    const ok = !!S.active && selectionReady() && $('#rights').checked && !busy;
    $('#startBtn').disabled = !ok;
    let hint = 'Upload media and select a region to begin.';
    if (busy) hint = 'A job is running. You can cancel it.';
    else if (!S.active) hint = 'Upload an image or a video first.';
    else if (!selectionReady()) hint = S.active === 'video' && radioVal('vregion') === 'moving' ? 'Add at least one keyframe (select a region on a grabbed frame, then “Add keyframe”).' : (S.active === 'video' && (!S.video.editor || S.video.editor.root.hidden) ? 'Grab a frame, then mark the region to restore.' : 'Select the region to restore (brush, box, outline or polygon).');
    else if (!$('#rights').checked) hint = 'Confirm that you own or are authorised to edit this content.';
    else hint = 'Ready. Nothing outside your selection will be changed.';
    $('#startHint').textContent = hint;
  }

  /* ------------------------------------------------------------------ jobs */
  function collectParams() {
    const mode = radioVal('mode'), quality = radioVal('quality'), engine = $('#engineSelect').value;
    const p = { mode, quality, engine: engine === 'auto' ? null : engine, rights_confirmed: $('#rights').checked, camouflage: null };
    if (mode === 'camouflage') {
      p.camouflage = { ai_background: $('#optA').checked, content_aware: $('#optF').checked, color_match: $('#optD').checked, texture_match: $('#optB').checked,
        edge_blend: $('#optC').checked ? $('#edgeMode').value : 'none', temporal: $('#optE').checked || S.active !== 'video' };
    }
    if (!$('#featherAuto').checked) p.feather_px = +$('#feather').value;
    return p;
  }
  const ACTIVE = ['queued', 'preparing_media', 'detecting', 'processing', 'reconstructing_video', 'finalizing'];

  async function startJob() {
    if (!S.active) return;
    const kind = S.active, s = S[kind], ed = s.editor; const btn = $('#startBtn'); btn.disabled = true;
    try {
      await ed.analyzeNow();
      const body = { media_id: s.info.media_id, ...collectParams() };
      if (kind === 'image') { if (!ed.selected) throw new Error('Nothing is selected.'); body.mask_png_base64 = await ed.maskBase64(); }
      else {
        if (radioVal('vregion') === 'moving') body.keyframes = s.kf.map(k => ({ t: k.t, x: k.x, y: k.y, w: k.w, h: k.h }));
        else { if (!ed.selected) throw new Error('Nothing is selected.'); body.mask_png_base64 = await ed.maskBase64(); }
        const st = parseFloat($('#vStart').value), en = parseFloat($('#vEnd').value);
        if (!Number.isNaN(st) && st > 0) body.start = st; if (!Number.isNaN(en) && en > 0) body.end = en;
        if (S.crfTouched) body.crf = +$('#crf').value;
      }
      S.lastBody = JSON.parse(JSON.stringify(body)); S.versions = []; S.sel = 0;
      setStatus('queued', 'Submitting job…', null, { stage: 'Submitting' });
      const job = await (kind === 'image' ? API.processImage : API.processVideo)(body);
      beginTracking(job);
    } catch (e) {
      setStatus('failed', errText(e), 0, { stage: 'Submit' });
      toast(errText(e), 'bad', e.recoverable ? { action: { label: 'Try again', fn: startJob } } : {}); updateStart();
    }
  }

  async function beginTracking(job) {
    if (S.abort) S.abort.abort(); S.abort = new AbortController(); S.job = job; S.result = null;
    $('#cancelBtn').hidden = false; $('#retryBtn').hidden = true; $('#dlCard').hidden = true; updateStart(); showJob(job);
    let fails = 0;
    for (;;) {
      try {
        const final = await API.pollJob(job.job_id, (st) => { fails = 0; S.job = st; showJob(st); updateStart(); }, S.abort.signal);
        await finishJob(final); return;
      } catch (e) {
        if (e && e.name === 'AbortError') return;
        if (e.code === 'job_not_found' || e.status === 404) { setStatus('failed', 'The job no longer exists (the page may have been reloaded).', 0, { stage: 'Job lost' }); S.job = null; finishUi(); return; }
        if (++fails > 12) { setStatus('failed', 'Lost track of the job. Use Retry to resubmit.', 0, { stage: 'Network' }); toast('Network failure while tracking the job.', 'bad'); finishUi(true); return; }
        setStatus('processing', `Connection problem — retrying (${fails})…`, null, { stage: 'Reconnecting' }); await sleep(Math.min(5000, 800 * fails));
      }
    }
  }
  function showJob(j) {
    const d = j.detail || {}; const notes = [];
    if (d.plan) { notes.push(`Engine: ${d.plan.engine_label || d.plan.video_engine_label || d.plan.engine}`); (d.plan.notes || []).forEach(n => notes.push(n)); if (d.plan.warning) notes.push('⚠ ' + d.plan.warning); }
    const stage = d.frames_total ? `Frames ${d.frames_done || 0}/${d.frames_total}` : (STATUS[j.status] || [j.status])[0];
    setStatus(j.status, j.error ? j.error.message : j.message, j.progress, { stage, elapsed: j.elapsed_seconds, notes });
  }
  function finishUi(allowRetry) { $('#cancelBtn').hidden = true; $('#retryBtn').hidden = !allowRetry && !(S.job && ['failed', 'cancelled'].includes(S.job.status)); updateStart(); }
  async function finishJob(j) {
    S.job = j; finishUi();
    if (j.status === 'completed') {
      if (!S.versions.some(v => v.job.job_id === j.job_id)) S.versions.push({ job: j }); S.sel = S.versions.findIndex(v => v.job.job_id === j.job_id);
      await showResult(j); const ver = (j.detail || {}).verification; toast(ver && !ver.ok ? 'Done, but a quality check raised a warning. Please read the checks below.' : 'Done — your restored media is ready below.', ver && !ver.ok ? 'warn' : 'ok', { timeout: 6000 });
    }
    else if (j.status === 'failed') {
      const e = j.error || {}; toast(e.message || 'Processing failed.', 'bad', e.recoverable ? { action: { label: 'Retry', fn: retryJob } } : {});
      if (e.hint) $('#statusNotes').append(el('li', { text: 'Hint: ' + e.hint }));
    } else if (j.status === 'cancelled') toast('Processing cancelled.', 'warn');
    if (j.status !== 'completed' && S.versions.length) await showResult(S.versions[S.sel].job); // go back to the last good version
  }
  async function cancelJob() {
    if (!S.job) return; $('#cancelBtn').disabled = true;
    try { await API.cancelJob(S.job.job_id); } catch (e) { toast(errText(e), 'bad'); } finally { $('#cancelBtn').disabled = false; }
  }
  async function retryJob() {
    if (!S.job) return;
    try { const j = await API.retryJob(S.job.job_id); beginTracking(j); } catch (e) {
      toast(errText(e), 'bad'); if (e.code === 'media_not_found' || e.code === 'job_not_found') startJob();
    }
  }

  /* ------------------------------------------------------------------ compare + download */
  const cmp = { view: 'slider', zoom: 1, vids: null };
  function mediaEl(kind, url, which) {
    if (kind === 'image') return el('img', { src: url, alt: which + ' version', draggable: 'false' });
    const v = el('video', { src: url, muted: true, playsinline: true, preload: 'auto', 'aria-label': which + ' video' }); v.muted = true; return v;
  }
  async function showResult(j) {
    const kind = j.kind, s = S[kind]; S.result = j;
    const before = $('#cmpStage .cmp-layer.before'), after = $('#cmpStage .cmp-layer.after');
    $$('img,video', before).forEach(n => n.remove()); $$('img,video', after).forEach(n => n.remove());
    const origUrl = API.url(s.info.url);
    const resUrl = kind === 'image' ? API.resultUrl(j.job_id, 'png', { preview: true }) : API.resultUrl(j.job_id, 'mp4');
    const a = mediaEl(kind, origUrl, 'Original'), b = mediaEl(kind, resUrl, 'Processed');
    before.prepend(a); after.prepend(b);
    if (kind === 'image') await Promise.all([a, b].map(i => i.decode ? i.decode().catch(() => {}) : null));
    const inner = $('#cmpInner'); let handle = $('#cmpHandle'), line = $('#cmpLine');
    if (!line) { line = el('div', { class: 'cmp-line', id: 'cmpLine', 'aria-hidden': 'true' }); }
    inner.append(line, handle);
    cmp.vids = kind === 'video' ? [a, b] : null; $('#cmpVidCtl').hidden = kind !== 'video';
    if (kind === 'video') wireVideoCompare(a, b);
    resetCompare(); $('#cmpEmpty').hidden = true; $('#cmpPanel').hidden = false;
    renderDownload(j);
    $('#resultSection').hidden = false; $('#download').scrollIntoView({ behavior: 'smooth', block: 'start' });
  }
  function resetCompare() { setCmpView('slider'); $('#cmpHandle').value = 50; $('#cmpStage').style.setProperty('--pos', '50%'); $('#cmpZoom').value = 1; setCmpZoom(1); const st = $('#cmpStage'); st.scrollTo(0, 0); }
  function setCmpView(v) { cmp.view = v; $('#cmpStage').dataset.view = v; $$('.segbtn').forEach(b => b.classList.toggle('active', b.dataset.view === v)); }
  function setCmpZoom(z) { cmp.zoom = z; $('#cmpInner').style.width = (z * 100) + '%'; }
  function wireVideoCompare(a, b) {
    const seek = $('#cmpSeek'), play = $('#cmpPlay'), time = $('#cmpTime'); play.textContent = '▶ Play both'; seek.value = 0;
    a.addEventListener('error', () => toast('Your browser cannot play the original video’s codec; showing the processed video only.', 'warn'), { once: true });
    a.addEventListener('timeupdate', () => {
      if (a.duration) seek.value = Math.round(a.currentTime / a.duration * 1000); time.textContent = fmtTime(a.currentTime);
      if (Math.abs(a.currentTime - b.currentTime) > 0.08) b.currentTime = a.currentTime;
    });
    a.addEventListener('ended', () => { play.textContent = '▶ Play both'; b.pause(); });
    play.onclick = async () => {
      if (a.paused) { try { b.currentTime = a.currentTime; await Promise.all([a.play(), b.play()]); play.textContent = '⏸ Pause both'; } catch (e) { toast('Playback was blocked or failed: ' + errText(e), 'warn'); } }
      else { a.pause(); b.pause(); play.textContent = '▶ Play both'; }
    };
    seek.oninput = () => { const t = (+seek.value / 1000) * (a.duration || b.duration || 0); a.currentTime = t; b.currentTime = t; time.textContent = fmtTime(t); };
  }
  function renderVerification(v) {
    const box = $('#dlVerify'), ul = $('#dlChecks'), fl = $('#dlFlags'); ul.textContent = ''; if (!v) { box.hidden = true; return; } box.hidden = false;
    for (const c of v.checks) ul.append(el('li', { class: c.ok ? 'ok' : 'bad' }, el('span', { class: 'ico', text: c.ok ? '✓' : '⚠', 'aria-hidden': 'true' }), el('span', {}, el('strong', { text: c.label }), c.detail ? ' — ' + c.detail : '')));
    fl.hidden = v.ok; fl.textContent = v.ok ? '' : '⚠ ' + v.flags.join(' ') + ' You can try another version, adjust the selection, or discard this result. Your original file is untouched.';
  }
  function renderVersions() {
    const bar = $('#verBar'); bar.textContent = ''; const more = $('#dlMore'), img = S.versions.length && S.versions[0].job.kind === 'image';
    if (S.versions.length > 1) S.versions.forEach((v, i) => { const ver = (v.job.detail || {}).verification, bad = ver && !ver.ok;
      bar.append(el('button', { class: 'btn sm' + (i === S.sel ? ' primary' : ''), type: 'button', 'aria-pressed': String(i === S.sel), text: `Version ${i + 1} ${bad ? '⚠' : '✓'}`, onclick: () => { S.sel = i; showResult(v.job); } })); });
    more.hidden = !img || S.versions.length >= 3; more.textContent = `🔁 Try another version (${S.versions.length}/3 made)`;
  }
  /* ---- My Projects (this device only) */
  async function saveProject(withResult) {
    const info = S.image.info; if (!info) { toast('Add an image first.', 'warn'); return; }
    if (!window.Projects) { toast('Saving is not available in this browser.', 'bad'); return; }
    const btn = $(withResult ? '#dlSave' : '#imgSave'); btn.disabled = true;
    try {
      const ed = S.image.editor, rec = { id: S.projectId, created: S.projectCreated, name: S.projectName || info.name.replace(/\.[^.]+$/, ''), original: API.originalFile(info.media_id), originalName: info.name, width: info.width, height: info.height,
        params: { mode: radioVal('mode'), quality: radioVal('quality'), feather: $('#featherAuto').checked ? null : +$('#feather').value } };
      if (ed.selected) { const b64 = await ed.maskBase64(); rec.mask = new Blob([Uint8Array.from(atob(b64), c => c.charCodeAt(0))], { type: 'image/png' }); }
      if (S.versions.length && S.versions[S.sel] && S.versions[S.sel].job.kind === 'image') { const j = S.versions[S.sel].job, fmt = (j.detail || {}).output_format || 'png'; rec.result = await (await fetch(API.resultUrl(j.job_id))).blob(); rec.resultFmt = fmt; const v = (j.detail || {}).verification; rec.verified = v ? v.ok : null; }
      const id = await Projects.save(rec); S.projectId = id; S.projectCreated = rec.created || Date.now(); S.projectName = rec.name;
      toast('Saved to My Projects on this device.', 'ok', { action: { label: 'Open My Projects', fn: () => { location.href = 'projects.html'; } } });
    } catch (e) { toast(e.message || 'Could not save the project.', 'bad'); } finally { btn.disabled = false; }
  }
  async function openSavedProject() {
    const id = new URLSearchParams(location.search).get('project'); if (!id || !window.Projects) return;
    try {
      const p = await Projects.get(id); if (!p) { toast('That project was not found on this device.', 'bad'); return; }
      S.projectId = p.id; S.projectCreated = p.created; S.projectName = p.name;
      await handleUpload('image', new File([p.original], p.originalName || 'image', { type: p.original.type }));
      if (!S.image.info) return;
      if (p.params) { const r = (n, v) => { const e = document.querySelector(`input[name="${n}"][value="${v}"]`); if (e && !e.disabled) e.checked = true; }; r('mode', p.params.mode); r('quality', p.params.quality); if (p.params.feather != null) { $('#featherAuto').checked = false; $('#feather').disabled = false; $('#feather').value = p.params.feather; $('#featherOut').textContent = p.params.feather; } updateNotes(); }
      if (p.mask) await S.image.editor.loadMask(p.mask);
      updateStart(); toast(`Opened “${p.name}”. ${p.result ? 'Press Start to process again; the saved result is not shown until you do.' : 'Your selection is back.'}`, 'ok');
    } catch (e) { toast(e.message || 'Could not open the project.', 'bad'); }
  }
  async function tryAnother() {
    if (!S.lastBody || !S.versions.length || S.versions.length >= 3 || S.versions[0].job.kind !== 'image') return;
    const body = { ...S.lastBody, variant: S.versions.length + 1, avoid_method: (S.versions[0].job.detail || {}).method };
    $('#dlMore').disabled = true;
    try { const job = await API.processImage(body); beginTracking(job); } catch (e) { toast(errText(e), 'bad'); } finally { $('#dlMore').disabled = false; }
  }
  function renderDownload(j) {
    const d = j.detail || {}, kind = j.kind, box = $('#dlFormats'); box.textContent = '';
    $('#dlCard').hidden = false; $$('.dl-placeholder').forEach(n => n.hidden = true);
    const formats = kind === 'image' ? ['png', 'jpg', 'webp'] : [d.output_format || 'webm'];
    const stem = (S[kind].info.name || 'media').replace(/\.[^.]+$/, '').replace(/[^\w.-]+/g, '_');
    for (const f of formats) {
      const b = el('button', { class: 'btn lg' + (f === formats[0] ? ' primary' : ''), type: 'button', text: `⬇ Download ${f.toUpperCase()}` });
      b.onclick = async () => {
        b.disabled = true; const t = b.textContent; b.textContent = 'Preparing…';
        try { const n = await API.download(j.job_id, f, `${stem}_restored.${f}`); toast(`Downloaded ${f.toUpperCase()} (${fmtBytes(n)}).`, 'ok', { timeout: 3500 }); }
        catch (e) { toast(errText(e), 'bad', { action: { label: 'Retry', fn: () => b.click() } }); }
        finally { b.disabled = false; b.textContent = t; }
      };
      box.append(b);
    }
    const out = d.output || {}; const w = d.width || out.width, h = d.height || out.height;
    $('#dlSummary').textContent = kind === 'image' ? `Original dimensions preserved (${w} × ${h}px).` : `${out.width} × ${out.height}px · ${out.fps} fps · ${Number(out.duration).toFixed(1)} s · ${(d.output_format || 'webm').toUpperCase()} (recorded in your browser)` + (d.had_audio ? (d.audio_preserved ? ' · audio preserved' : ' · ⚠ audio could not be preserved') : ' · no audio track in the original');
    const notes = $('#dlNotes'); notes.textContent = '';
    if (d.plan) { notes.append(el('li', { text: `Method: ${d.plan.engine_label || d.plan.video_engine_label} · mode ${d.plan.mode} · quality ${d.plan.quality}.` })); (d.plan.notes || []).forEach(n => notes.append(el('li', { text: n }))); if (d.plan.warning) notes.append(el('li', { text: '⚠ ' + d.plan.warning })); }
    renderVerification(d.verification); renderVersions();
    notes.append(el('li', { text: 'Inpainting invents plausible pixels; zoom in and check the result before using it. It does not remove invisible provenance data or content credentials.' }));
  }

  /* ------------------------------------------------------------------ delete + reset */
  async function deleteMedia(kind) {
    const s = S[kind]; if (!s.info) return; S.versions = []; S.sel = 0;
    try { await API.deleteMedia(s.info.media_id); } catch (e) { if (e.status !== 404) { toast(errText(e), 'bad'); return; } }
    s.info = null; if (s.editor) { s.editor.hide(); } if (kind === 'video') { const v = V(); v.removeAttribute('src'); v.load(); s.kf = []; renderKf(); $('#vidWork').hidden = true; }
    $(kind === 'image' ? '#imgInfo' : '#vidInfo').hidden = true; if (kind === 'image') { $('#imgActions').hidden = true; $('#imgCands').textContent = ''; }
    if (S.job && S.job.media_id && S.result && S.result.kind === kind) { $('#dlCard').hidden = true; $('#cmpPanel').hidden = true; $('#cmpEmpty').hidden = false; $$('.dl-placeholder').forEach(n => n.hidden = false); }
    S.active = S.image.info ? 'image' : S.video.info ? 'video' : null; if (S.active) setActive(S.active); else { $('#activeMedia').textContent = 'none yet'; updateStart(); }
    setStatus(S.active ? 'ready' : 'waiting', S.active ? 'File removed from this tab.' : 'Nothing running.', 0, {}); toast('Uploaded file removed.', 'ok', { timeout: 3000 });
  }
  async function deleteResult() {
    if (!S.job && !S.versions.length) return; const ids = new Set(S.versions.map(v => v.job.job_id)); if (S.job) ids.add(S.job.job_id);
    for (const id of ids) { try { await API.deleteJob(id); } catch (e) { if (e.status !== 404) { toast(errText(e), 'bad'); return; } } }
    S.versions = []; S.sel = 0; S.job = null; S.result = null; $('#dlCard').hidden = true; $('#cmpPanel').hidden = true; $('#cmpEmpty').hidden = false; $$('.dl-placeholder').forEach(n => n.hidden = false);
    $('#cancelBtn').hidden = true; $('#retryBtn').hidden = true; setStatus('ready', 'Result deleted.', 0, {}); updateStart(); toast('Result deleted.', 'ok', { timeout: 3000 });
  }

  /* ------------------------------------------------------------------ wiring */
  function wireDrop(kind) {
    const z = $(kind === 'image' ? '#imgDrop' : '#vidDrop'), input = $(kind === 'image' ? '#imgFile' : '#vidFile'), browse = $(kind === 'image' ? '#imgBrowse' : '#vidBrowse');
    const open = () => input.click();
    browse.addEventListener('click', (e) => { e.stopPropagation(); open(); });
    z.addEventListener('click', open);
    z.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(); } });
    input.addEventListener('change', () => { if (input.files[0]) handleUpload(kind, input.files[0]); input.value = ''; });
    ['dragenter', 'dragover'].forEach(ev => z.addEventListener(ev, (e) => { e.preventDefault(); z.classList.add('drag'); }));
    ['dragleave', 'drop'].forEach(ev => z.addEventListener(ev, (e) => { e.preventDefault(); z.classList.remove('drag'); }));
    z.addEventListener('drop', (e) => { const f = e.dataTransfer && e.dataTransfer.files[0]; if (f) handleUpload(kind, f); });
  }

  function init() {
    // nav
    const nt = $('#navToggle'), links = $('#navLinks');
    nt.addEventListener('click', () => { const o = links.classList.toggle('open'); nt.setAttribute('aria-expanded', String(o)); });
    links.addEventListener('click', (e) => { if (e.target.closest('a')) { links.classList.remove('open'); nt.setAttribute('aria-expanded', 'false'); } });
    wireDrop('image'); wireDrop('video');
    $('#imgDetect').onclick = () => detect('image'); $('#vidDetect').onclick = () => detect('video');
    $('#imgDelete').onclick = () => deleteMedia('image'); $('#vidDelete').onclick = () => deleteMedia('video');
    $('#scanActive').onclick = () => { if (!S.active) { toast('Upload an image or video first.', 'warn'); document.getElementById('image').scrollIntoView(); return; } detect(S.active); };
    $$('#focusChips .chip').forEach(c => c.addEventListener('click', () => c.setAttribute('aria-pressed', String(c.getAttribute('aria-pressed') !== 'true'))));
    $$('#focusChips .chip').forEach(c => c.setAttribute('aria-pressed', 'false'));
    // video controls
    const v = V();
    v.addEventListener('timeupdate', () => { if (!v.paused) vSetTime(v.currentTime, true); });
    v.addEventListener('seeked', () => vSetTime(v.currentTime, true));
    v.addEventListener('error', () => { $('#vidPlayErr').hidden = false; });
    v.addEventListener('ended', () => { $('#vPlay').textContent = '▶ Play'; });
    $('#vSeek').addEventListener('input', (e) => vSetTime(+e.target.value / 1000 * vDur()));
    $('#vPlay').onclick = async () => { if (v.paused) { try { await v.play(); $('#vPlay').textContent = '⏸ Pause'; } catch (e) { $('#vidPlayErr').hidden = false; } } else { v.pause(); $('#vPlay').textContent = '▶ Play'; } };
    $('#vPrev').onclick = () => { v.pause(); $('#vPlay').textContent = '▶ Play'; vSetTime(S.video.vt - 1 / vFps()); };
    $('#vNext').onclick = () => { v.pause(); $('#vPlay').textContent = '▶ Play'; vSetTime(S.video.vt + 1 / vFps()); };
    $('#vZoomIn').onclick = () => setVZoom(S.video.zoom * 1.25); $('#vZoomOut').onclick = () => setVZoom(S.video.zoom / 1.25); $('#vZoomReset').onclick = () => setVZoom(1);
    $('#vGrab').onclick = grabFrame;
    $('#vSetStart').onclick = () => { $('#vStart').value = S.video.vt.toFixed(2); }; $('#vSetEnd').onclick = () => { $('#vEnd').value = S.video.vt.toFixed(2); };
    $$('input[name="vregion"]').forEach(r => r.addEventListener('change', () => { $('#kfBox').hidden = radioVal('vregion') !== 'moving'; updateStart(); }));
    $('#kfAdd').onclick = addKeyframe; $('#kfTrack').onclick = trackFromSelection;
    document.addEventListener('editor-notice', (e) => toast(e.detail.msg, 'warn'));
    // modes / settings
    $$('input[name="mode"]').forEach(r => r.addEventListener('change', () => { $('#camoBox').hidden = radioVal('mode') !== 'camouflage'; updateNotes(); }));
    $$('input[name="quality"]').forEach(r => r.addEventListener('change', updateNotes)); $('#engineSelect').addEventListener('change', updateNotes);
    $('#crf').addEventListener('input', () => { S.crfTouched = true; $('#crfOut').textContent = $('#crf').value; });
    $('#rights').addEventListener('change', updateStart);
    $('#useImage').onclick = () => setActive('image'); $('#useVideo').onclick = () => setActive('video');
    // jobs
    $('#startBtn').onclick = startJob; $('#cancelBtn').onclick = cancelJob; $('#retryBtn').onclick = retryJob;
    $('#dlDelete').onclick = deleteResult; $('#dlMore').onclick = tryAnother;
    $('#imgSave').onclick = () => saveProject(); $('#dlSave').onclick = () => saveProject(true); openSavedProject();
    $$('input[name="mode"]').forEach(r => r.addEventListener('change', () => { S.modeTouched = true; }));
    $('#featherAuto').addEventListener('change', () => { $('#feather').disabled = $('#featherAuto').checked; });
    $('#feather').addEventListener('input', () => { $('#featherOut').textContent = $('#feather').value; });
    $('#dlAgain').onclick = () => { if (window.showTab) window.showTab(S.active === 'video' ? 'video' : 'image'); (S.active === 'video' ? $('#video') : $('#image')).scrollIntoView({ behavior: 'smooth' }); };
    document.addEventListener('editor-reset', updateStart);
    // compare
    $$('.segbtn').forEach(b => b.addEventListener('click', () => setCmpView(b.dataset.view)));
    $('#cmpHandle').addEventListener('input', (e) => $('#cmpStage').style.setProperty('--pos', e.target.value + '%'));
    $('#cmpZoom').addEventListener('input', (e) => setCmpZoom(+e.target.value)); $('#cmpReset').onclick = resetCompare;
    $('#cmpFull').onclick = () => { const st = $('#cmpStage'); if (document.fullscreenElement) document.exitFullscreen(); else if (st.requestFullscreen) st.requestFullscreen().catch(() => toast('Full screen is not available here.', 'warn')); else toast('Full screen is not supported by this browser.', 'warn'); };
    setStatus('waiting', 'Nothing running.', 0, {}); updateStart();
    loadCaps();
  }
  async function loadCaps() {
    try { S.caps = await API.capabilities(); renderCaps(); }
    catch (e) {
      const box = $('#capStatus'); box.textContent = ''; box.append(el('span', { class: 'dot warn' }), ' Cannot reach the backend: ', errText(e), ' ', el('button', { class: 'linklike', type: 'button', text: 'Retry', onclick: () => { box.textContent = 'Checking…'; loadCaps(); } }));
    }
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init); else init();
})();
