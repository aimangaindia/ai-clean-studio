# AI CLEAN STUDIO — browser edition (no Python, no server, no API)

Everything runs **inside the browser** in plain JavaScript. Nothing is uploaded, there are no API keys, and no network requests are made with your media.

**Use it:** open `index.html` (double-click; the tool itself is `app.html`), or host the folder on any static host (GitHub Pages, Netlify, Vercel, any web server). No build step, no install.

> Only use this on content you own or are authorised to edit. The UI requires you to confirm this before every job.
> It changes visible pixels only. It does not remove, forge or bypass invisible provenance data or content credentials.

## What it does
| Feature | Status |
|---|---|
| Image upload + validation (extension, file signature, size, pixel count, decode check) | Works |
| Mask editor: brush, rectangle, freehand, polygon, eraser, undo/redo, clear/reset, zoom, touch | Works |
| Heuristic candidate detection (text-like, translucent, corner logo, logo-like, repeated; static overlays in video) | Works, heuristic only; you must confirm every region |
| Image restoration, **classical** (not neural): Telea diffusion, patch-based texture synthesis, and an Adaptive mode that picks between them from the texture around the selection | Works |
| Camouflage: colour matching, grain/texture matching, feathered edge blending | Works |
| Quality presets (Standard/High/Maximum) | Works; only change radius, margin, context size, patch search (shown in the UI) |
| Before/after slider, side-by-side, zoom, fullscreen, synced video compare | Works |
| Image download PNG / JPG / WEBP at original size | Works |
| Video: fixed or keyframed region, time range, audio kept, CRF-like quality | Works with limits below |
| Five restore modes (Precision, Contextual, Texture, Camouflage, Video Consistency), each with different real parameters; edge softness slider | Works |
| Object (click) selection, grow/shrink mask, up to 3 alternative versions of an image result | Works |
| Automatic quality checks after every job (dimensions, readable output, protected pixels untouched, smeared/flat-fill warning; video: duration, flicker, audio) | Works. A warning means look closer, not that it failed |
| Video: template tracking of a moving mark, scene-cut detection | Works. Tracking stops and tells you when the mark is lost |
| TIFF files (raw, LZW, Deflate, PackBits, RGB/RGBA/grey/palette, 8/16-bit) decoded by a built-in decoder, checked pixel-for-pixel against Pillow | Works. Tiled, CMYK and JPEG-in-TIFF files give a clear error |
| Video audio kept in the exported file (checked with ffprobe: audio stream present, tone level intact) | Works for WebM in Chromium. MP4 depends on the browser's recorder |
| My Projects: save an image, its selection, settings and result on this device (IndexedDB), reopen and delete | Works. Images only. Stays in this browser, clearing site data removes it |
| **Magic Layers** (`layers.html`): split a flat image into colour/shape layers (up to 3200px), rebuild the hidden background, hide / rename / reorder / **move / resize** layers (drag on the preview or sliders), fold a layer into the background, split a grouped layer further, export **PSD, OpenRaster, SVG, PDF (toggleable layers), ZIP of PNGs and a scene JSON**; "ZIP + open Canva" downloads the ZIP and opens Canva. Every format is checked with Python (Pillow, zipfile, qpdf, poppler); layers recomposite to the original exactly | Works. Colour-based, not object-based. Background under large layers is a smooth guess |
| Magic Layers **AI cut-out** (SlimSAM) and **Find text** (Tesseract OCR): optional open models downloaded to the browser on first use | **Experimental, not run against the real models** (no internet in the build environment). Tested with stand-in models for the page logic; if the download fails you get a clear message |
| Magic Layers **AI cut-out** (click an object; SlimSAM open model via Transformers.js, downloads from jsDelivr/Hugging Face on first use, then runs locally) | **Experimental, model path untested.** The click-to-layer wiring and the offline failure path are tested with a stand-in mask; I could not reach the model hosts from the build environment, so the real model has not been run |
| Neural inpainting (camouflage options A and F), genuine video-inpainting model | **Not included.** Controls are disabled and explain why |

## Honest limits
- Classical inpainting reconstructs from nearby pixels. It cannot invent structure that is not there, and large selections look artificial. A smeared area is not a successful removal.
- Video is restored frame by frame with temporal smoothing only while the surrounding scene is static. Moving backgrounds can shimmer.
- Video export is **recorded in real time** (a 60 s clip takes about 60 s to export, plus restoring the frames first) with MediaRecorder. Output is MP4 (H.264) if your browser can record it, otherwise WebM. The tab must stay open and visible. Other containers (MOV/MKV) need a desktop converter such as FFmpeg.
- Frame-rate detection is an estimate, and output keeps the original playback timing.
- The browser must be able to decode the input (TIFF is not decodable in most browsers; HEVC is not in some).
- Limits: image 40 MB / 50 MP, video 500 MB / 180 s / up to 4K. Large video needs RAM, since restored regions are held in memory.
- Files live only in the tab; deleting them or closing the tab removes them.

## Files
`index.html` (landing) · `app.html` (the 4-step tool: choose file, mark it, remove, download) · `about.html` (how it works, privacy, FAQ) · `style.css script.js flow.js nav.js` (UI) · `api.js` (local "server": validation, jobs, video pipeline) · `engine.js` (inpainting, blending, detection; also runs in a Web Worker) · `mask-worker.js`

## Tests
```bash
node tests/engine.test.js     # engine on synthetic pixels (no browser)
node tests/e2e.js             # real image flow in Chromium (needs playwright)
node tests/e2e-video.js       # records a clip, restores it, checks the output decodes
node tests/pages.js           # landing/about/app: no errors, no overflow, links work
node tests/e2e-ui.js          # real clicks: upload, detect, select, process, compare, download, mobile overflow
```
Tests build their own synthetic media.

## Adding a neural model later
Not built in. You could add one with ONNX Runtime Web or transformers.js and a LaMa ONNX file you are licensed to use, by implementing it in `api.js` next to the classical engines and flipping `neural_available`.
