/*
 * core.js: pure imaging logic (no DOM wiring). Exposed as window.Core.
 *
 * Pipeline:  file -> sniff real type -> decode (native, then HEIC WASM) -> upright source canvas
 *            -> crop geometry (2:3) -> render -> JPEG search that lands under the size limit.
 */
(function (global) {
  'use strict';

  // ---------- constants ----------
  let ASPECT_W = 2; // crop aspect ratio, default 2:3 (a 4x6 portrait). Changeable via setAspect().
  let ASPECT_H = 3;
  const FW = 400; // abstract frame units: width fixed, height follows the aspect (400 x 600 for 2:3)
  let FH = 600;
  const MAX_BYTES = 1999000; // strictly under 2 MB whether you count 2,000,000 or 2,097,152
  const MAX_INPUT_BYTES = 80 * 1024 * 1024;
  const MAX_SOURCE_PIXELS = 16000000; // iOS Safari canvas ceiling is ~16.7 MP; stay under it
  const MAX_DECODE_PIXELS = 400000000; // refuse absurd images (decompression bombs)
  const MIN_QUALITY = 0.62;
  const MAX_QUALITY = 0.92;

  const CANCELLED = { cancelled: true };

  // ---------- small helpers ----------
  function makeCanvas(w, h) {
    const c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(w));
    c.height = Math.max(1, Math.round(h));
    return c;
  }

  /** Output dimensions always match the aspect exactly: width is a multiple of the ratio's width, so height is an integer. */
  function dimsForWidth(w) {
    const W = Math.max(ASPECT_W, Math.floor(w / ASPECT_W) * ASPECT_W);
    return { W, H: (W / ASPECT_W) * ASPECT_H };
  }

  function setAspect(w, h) {
    ASPECT_W = w; ASPECT_H = h; FH = (FW * h) / w;
    api.ASPECT_W = w; api.ASPECT_H = h; api.FH = FH;
  }

  function formatBytes(n) {
    if (n < 1024) return n + ' B';
    if (n < 1024 * 1024) return (n / 1024).toFixed(0) + ' KB';
    return (n / (1024 * 1024)).toFixed(2) + ' MB';
  }

  // ---------- file sniffing (never trust the extension or MIME alone) ----------
  const HEIC_BRANDS = ['heic', 'heix', 'hevc', 'hevx', 'heim', 'heis', 'hevm', 'hevs', 'mif1', 'msf1'];

  function ascii(bytes, from, to) {
    let s = '';
    for (let i = from; i < to && i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
    return s;
  }

  async function sniffFile(file) {
    const head = new Uint8Array(await file.slice(0, 512).arrayBuffer());
    const name = (file.name || '').toLowerCase();
    const mime = (file.type || '').toLowerCase();
    const has = (...sig) => sig.every((b, i) => head[i] === b);

    if (head.length === 0) return { kind: 'empty', label: 'empty file' };
    if (has(0xff, 0xd8, 0xff)) return { kind: 'jpeg', label: 'JPEG' };
    if (has(0x89, 0x50, 0x4e, 0x47)) return { kind: 'png', label: 'PNG' };
    if (ascii(head, 0, 4) === 'GIF8') return { kind: 'gif', label: 'GIF' };
    if (ascii(head, 0, 4) === 'RIFF' && ascii(head, 8, 12) === 'WEBP') return { kind: 'webp', label: 'WebP' };
    if (has(0x42, 0x4d)) return { kind: 'bmp', label: 'BMP' };
    if (has(0x49, 0x49, 0x2a, 0x00) || has(0x4d, 0x4d, 0x00, 0x2a)) return { kind: 'tiff', label: 'TIFF' };
    if (ascii(head, 0, 4) === '%PDF') return { kind: 'pdf', label: 'PDF' };

    if (ascii(head, 4, 8) === 'ftyp') {
      const boxSize = (head[0] << 24) | (head[1] << 16) | (head[2] << 8) | head[3];
      const end = Math.min(head.length, boxSize > 8 ? boxSize : 32);
      const brands = [ascii(head, 8, 12)];
      for (let i = 16; i + 4 <= end; i += 4) brands.push(ascii(head, i, i + 4));
      if (brands.some((b) => b === 'avif' || b === 'avis')) return { kind: 'avif', label: 'AVIF' };
      if (brands.some((b) => HEIC_BRANDS.includes(b))) return { kind: 'heic', label: 'HEIC/HEIF' };
      return { kind: 'unknown', label: 'unsupported container (' + brands[0] + ')' };
    }

    const text = ascii(head, 0, 300).toLowerCase();
    if (text.includes('<svg') || mime === 'image/svg+xml') return { kind: 'svg', label: 'SVG' };

    // Some Windows/Android pickers give an empty MIME and a bare file; last resort is the extension.
    if (/\.(heic|heif)$/.test(name)) return { kind: 'heic', label: 'HEIC/HEIF (by extension)' };
    return { kind: 'unknown', label: mime || 'unknown type' };
  }

  // ---------- EXIF orientation (used for the report only; browsers apply it when decoding) ----------
  const ORIENTATION_TEXT = {
    1: 'upright',
    2: 'mirrored',
    3: 'rotated 180°',
    4: 'flipped vertically',
    5: 'transposed',
    6: 'rotated 90° clockwise',
    7: 'transverse',
    8: 'rotated 90° counter-clockwise',
  };

  async function readJpegOrientation(file) {
    try {
      const buf = new DataView(await file.slice(0, 131072).arrayBuffer());
      if (buf.getUint16(0) !== 0xffd8) return 1;
      let off = 2;
      while (off + 4 < buf.byteLength) {
        const marker = buf.getUint16(off);
        const len = buf.getUint16(off + 2);
        if (marker === 0xffe1 && buf.getUint32(off + 4) === 0x45786966) {
          const t = off + 10;
          const little = buf.getUint16(t) === 0x4949;
          const ifd = t + buf.getUint32(t + 4, little);
          const n = buf.getUint16(ifd, little);
          for (let i = 0; i < n; i++) {
            const e = ifd + 2 + i * 12;
            if (buf.getUint16(e, little) === 0x0112) return buf.getUint16(e + 8, little);
          }
          return 1;
        }
        if ((marker & 0xff00) !== 0xff00) break;
        off += 2 + len;
      }
    } catch (e) {
      /* ignore: report-only */
    }
    return 1;
  }

  // ---------- decoding ----------
  function loadViaImgElement(blob) {
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(blob);
      const img = new Image();
      img.decoding = 'async';
      img.onload = () => resolve({ source: img, w: img.naturalWidth, h: img.naturalHeight, revoke: () => URL.revokeObjectURL(url) });
      img.onerror = () => {
        URL.revokeObjectURL(url);
        reject(new Error('The browser could not decode this image.'));
      };
      img.src = url;
    });
  }

  async function decodeNative(blob) {
    // <img> applies EXIF orientation in every current browser, so naturalWidth/Height are already upright.
    return loadViaImgElement(blob);
  }

  let heicModule = null;
  /** The 3 MB WASM decoder is fetched only when a HEIC file actually needs it. */
  function ensureHeicDecoder() {
    if (!heicModule) {
      const url = new URL('vendor/heic-to.js', document.baseURI).href;
      heicModule = import(url).catch((e) => {
        heicModule = null;
        throw new Error('Could not load the HEIC decoder. Check your connection and try again.');
      });
    }
    return heicModule;
  }

  async function decodeHeicWasm(blob) {
    const mod = await ensureHeicDecoder();
    // libheif applies the HEIC "irot"/"imir" transform boxes, so sideways phone shots come out upright.
    const bitmap = await mod.heicTo({ blob, type: 'bitmap' });
    return { source: bitmap, w: bitmap.width, h: bitmap.height, revoke: () => bitmap.close && bitmap.close() };
  }

  /**
   * Decode any supported file to ONE upright canvas, capped at MAX_SOURCE_PIXELS.
   * Returns { canvas, info } where info lists what happened (for the pipeline log).
   */
  async function decodeToCanvas(file, sniff, opts) {
    opts = opts || {};
    const log = [];
    let decoded = null;
    let usedWasm = false;

    if (sniff.kind === 'heic') {
      const forceWasm = opts.forceWasm === true;
      if (!forceWasm) {
        try {
          decoded = await decodeNative(file);
          log.push('Decoded HEIC natively (this browser supports it)');
        } catch (e) {
          decoded = null;
        }
      }
      if (!decoded) {
        decoded = await decodeHeicWasm(file);
        usedWasm = true;
        log.push('Decoded HEIC with the built-in WebAssembly decoder');
      }
    } else {
      decoded = await decodeNative(file);
    }

    const { source, w, h } = decoded;
    if (!w || !h) throw new Error('The image has no readable pixels.');
    if (w * h > MAX_DECODE_PIXELS) {
      decoded.revoke();
      throw new Error('This image is too large to process safely (' + w + ' x ' + h + ').');
    }

    const scale = Math.min(1, Math.sqrt(MAX_SOURCE_PIXELS / (w * h)));
    const cw = Math.max(1, Math.round(w * scale));
    const ch = Math.max(1, Math.round(h * scale));
    const canvas = makeCanvas(cw, ch);
    const ctx = canvas.getContext('2d');
    // Flatten transparency to white: JPEG has no alpha and would otherwise turn it black.
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, cw, ch);
    drawScaled(ctx, source, 0, 0, w, h, 0, 0, cw, ch);
    decoded.revoke();

    if (scale < 1) log.push('Downscaled from ' + w + ' x ' + h + ' to ' + cw + ' x ' + ch + ' for memory safety');

    return { canvas, originalW: w, originalH: h, usedWasm, log };
  }

  // ---------- scaling ----------
  /** High-quality downscale: halve repeatedly so no pixels are skipped (avoids aliasing/jaggies). */
  function drawScaled(ctx, img, sx, sy, sw, sh, dx, dy, dw, dh) {
    let src = img;
    let cx = sx, cy = sy, cw = sw, ch = sh;
    while (cw / dw > 2 || ch / dh > 2) {
      const nw = Math.max(1, Math.ceil(cw / 2));
      const nh = Math.max(1, Math.ceil(ch / 2));
      const c = makeCanvas(nw, nh);
      const g = c.getContext('2d');
      g.imageSmoothingEnabled = true;
      g.imageSmoothingQuality = 'high';
      g.drawImage(src, cx, cy, cw, ch, 0, 0, nw, nh);
      src = c; cx = 0; cy = 0; cw = nw; ch = nh;
    }
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(src, cx, cy, cw, ch, dx, dy, dw, dh);
  }

  function makePreview(canvas, maxSide) {
    const m = Math.max(canvas.width, canvas.height);
    if (m <= maxSide) return canvas;
    const k = maxSide / m;
    const p = makeCanvas(canvas.width * k, canvas.height * k);
    drawScaled(p.getContext('2d'), canvas, 0, 0, canvas.width, canvas.height, 0, 0, p.width, p.height);
    return p;
  }

  // ---------- crop geometry ----------
  function baseScale(mode, iw, ih) {
    const cover = Math.max(FW / iw, FH / ih);
    const contain = Math.min(FW / iw, FH / ih);
    return mode === 'fit' ? contain : cover;
  }

  /** view = { mode: 'fill'|'fit', zoom: >=1, cx, cy } with cx/cy in source pixels. Returns a clamped copy. */
  function clampView(view, iw, ih) {
    const zoom = Math.min(Math.max(view.zoom, 1), 8);
    const s = baseScale(view.mode, iw, ih) * zoom;
    const sw = FW / s, sh = FH / s;
    const cx = sw >= iw ? iw / 2 : Math.min(Math.max(view.cx, sw / 2), iw - sw / 2);
    const cy = sh >= ih ? ih / 2 : Math.min(Math.max(view.cy, sh / 2), ih - sh / 2);
    return { mode: view.mode, zoom, cx, cy };
  }

  function geometry(view, iw, ih) {
    const v = clampView(view, iw, ih);
    const s = baseScale(v.mode, iw, ih) * v.zoom;
    const sw = FW / s, sh = FH / s;
    return { view: v, s, sw, sh, sx: v.cx - sw / 2, sy: v.cy - sh / 2 };
  }

  function defaultView(mode, iw, ih) {
    return { mode, zoom: 1, cx: iw / 2, cy: ih / 2 };
  }

  /** Largest output width that does not upscale beyond source pixels. */
  function nativeWidth(view, iw, ih) {
    return geometry(view, iw, ih).sw;
  }

  /** Tiny 16x24 colour map of the photo; stretched up it becomes a soft "ambient" backdrop for Fit mode.
   *  (Avoids ctx.filter, which Safari does not support.) */
  function makeAmbient(src, iw, ih) {
    const coverW = Math.min(iw, (ih * ASPECT_W) / ASPECT_H);
    const coverH = (coverW * ASPECT_H) / ASPECT_W;
    const tiny = makeCanvas(16, Math.max(1, Math.round((16 * ASPECT_H) / ASPECT_W)));
    drawScaled(tiny.getContext('2d'), src, (iw - coverW) / 2, (ih - coverH) / 2, coverW, coverH, 0, 0, tiny.width, tiny.height);
    return tiny;
  }

  function drawAmbient(ctx, tiny, x, y, W, H) {
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(tiny, 0, 0, tiny.width, tiny.height, x, y, W, H);
    ctx.fillStyle = 'rgba(255,255,255,0.18)';
    ctx.fillRect(x, y, W, H);
  }

  /** Render the crop to a W x H canvas. */
  function renderCrop(src, iw, ih, view, W, H) {
    const g = geometry(view, iw, ih);
    const canvas = makeCanvas(W, H);
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, W, H);
    const k = W / FW;
    const ix0 = Math.max(0, g.sx), iy0 = Math.max(0, g.sy);
    const ix1 = Math.min(iw, g.sx + g.sw), iy1 = Math.min(ih, g.sy + g.sh);
    const covers = ix0 <= g.sx + 1e-6 && iy0 <= g.sy + 1e-6 && ix1 >= g.sx + g.sw - 1e-6 && iy1 >= g.sy + g.sh - 1e-6;
    if (!covers) drawAmbient(ctx, makeAmbient(src, iw, ih), 0, 0, W, H);
    drawScaled(
      ctx, src,
      ix0, iy0, ix1 - ix0, iy1 - iy0,
      (ix0 - g.sx) * g.s * k, (iy0 - g.sy) * g.s * k,
      (ix1 - ix0) * g.s * k, (iy1 - iy0) * g.s * k
    );
    return canvas;
  }

  // ---------- smart crop ----------
  /** Cheap saliency: edge energy + a mild centre prior. Returns a view for the given mode. */
  function smartView(src, iw, ih, mode) {
    const base = defaultView(mode, iw, ih);
    const g = geometry(base, iw, ih);
    const freeX = g.sw < iw - 0.5;
    const freeY = g.sh < ih - 0.5;
    if (!freeX && !freeY) return base;

    const k = 96 / Math.max(iw, ih);
    const mw = Math.max(8, Math.round(iw * k)), mh = Math.max(8, Math.round(ih * k));
    const c = makeCanvas(mw, mh);
    drawScaled(c.getContext('2d'), src, 0, 0, iw, ih, 0, 0, mw, mh);
    const data = c.getContext('2d').getImageData(0, 0, mw, mh).data;
    const lum = new Float32Array(mw * mh);
    for (let i = 0; i < mw * mh; i++) lum[i] = 0.299 * data[i * 4] + 0.587 * data[i * 4 + 1] + 0.114 * data[i * 4 + 2];
    const energy = (x, y) => Math.abs(lum[y * mw + x + 1] - lum[y * mw + x]) + Math.abs(lum[(y + 1) * mw + x] - lum[y * mw + x]);

    if (freeX) {
      const win = Math.max(1, Math.round((g.sw / iw) * mw));
      const col = new Float32Array(mw);
      for (let x = 0; x < mw - 1; x++) for (let y = 0; y < mh - 1; y++) col[x] += energy(x, y);
      let best = 0, bestScore = -1;
      for (let x0 = 0; x0 + win <= mw; x0++) {
        let sum = 0;
        for (let x = x0; x < x0 + win; x++) sum += col[x];
        const centre = x0 + win / 2;
        const prior = 1 - 0.2 * Math.abs(centre - mw / 2) / (mw / 2);
        if (sum * prior > bestScore) { bestScore = sum * prior; best = x0; }
      }
      return clampView({ ...base, cx: ((best + win / 2) / mw) * iw }, iw, ih);
    }
    const win = Math.max(1, Math.round((g.sh / ih) * mh));
    const row = new Float32Array(mh);
    for (let y = 0; y < mh - 1; y++) for (let x = 0; x < mw - 1; x++) row[y] += energy(x, y);
    let best = 0, bestScore = -1;
    for (let y0 = 0; y0 + win <= mh; y0++) {
      let sum = 0;
      for (let y = y0; y < y0 + win; y++) sum += row[y];
      const centre = y0 + win / 2;
      // Portraits: heads sit in the upper half, so lean slightly upward.
      const prior = 1 - 0.2 * Math.abs(centre - mh * 0.45) / (mh / 2);
      if (sum * prior > bestScore) { bestScore = sum * prior; best = y0; }
    }
    return clampView({ ...base, cy: ((best + win / 2) / mh) * ih }, iw, ih);
  }

  /** Optional upgrade: use the browser's FaceDetector (Chromium) to centre on people. */
  async function faceView(previewCanvas, iw, ih, mode) {
    if (!('FaceDetector' in global)) return null;
    try {
      const faces = await new global.FaceDetector({ fastMode: true, maxDetectedFaces: 10 }).detect(previewCanvas);
      if (!faces.length) return null;
      const k = iw / previewCanvas.width;
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      faces.forEach((f) => {
        const b = f.boundingBox;
        x0 = Math.min(x0, b.x); y0 = Math.min(y0, b.y);
        x1 = Math.max(x1, b.x + b.width); y1 = Math.max(y1, b.y + b.height);
      });
      const base = defaultView(mode, iw, ih);
      return { view: clampView({ ...base, cx: ((x0 + x1) / 2) * k, cy: ((y0 + y1) / 2) * k }, iw, ih), faces: faces.length };
    } catch (e) {
      return null;
    }
  }

  // ---------- compression ----------
  function toBlob(canvas, quality) {
    return new Promise((resolve, reject) => {
      canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('The browser failed to encode the image.'))), 'image/jpeg', quality);
    });
  }

  const nextFrame = () => new Promise((r) => setTimeout(r, 0));

  /**
   * Find the highest-quality JPEG that is under maxBytes.
   *  1. try high quality at the requested size
   *  2. else binary-search quality down to MIN_QUALITY (below that, JPEG artefacts get visible)
   *  3. else shrink pixel dimensions and repeat
   * `render(W, H)` must return a canvas. `isCancelled()` aborts when the user changed the crop.
   */
  async function encodeUnderLimit(render, startW, opts) {
    opts = opts || {};
    const max = opts.maxBytes || MAX_BYTES;
    const minQ = opts.minQuality || MIN_QUALITY;
    const cancelled = opts.isCancelled || (() => false);
    let { W, H } = dimsForWidth(startW);
    const startWidth = W;
    let attempts = 0;

    while (W >= 120 || attempts === 0) {
      const canvas = render(W, H);
      await nextFrame();
      if (cancelled()) throw CANCELLED;

      attempts++;
      let blob = await toBlob(canvas, MAX_QUALITY);
      if (cancelled()) throw CANCELLED;
      if (blob.size <= max) return { blob, W, H, quality: MAX_QUALITY, shrunk: W < startWidth, attempts };

      const lowBlob = await toBlob(canvas, minQ);
      attempts++;
      if (cancelled()) throw CANCELLED;

      if (lowBlob.size <= max) {
        let lo = minQ, hi = MAX_QUALITY, best = lowBlob, bestQ = minQ;
        for (let i = 0; i < 6; i++) {
          const mid = (lo + hi) / 2;
          const b = await toBlob(canvas, mid);
          attempts++;
          if (cancelled()) throw CANCELLED;
          if (b.size <= max) { best = b; bestQ = mid; lo = mid; } else { hi = mid; }
        }
        return { blob: best, W, H, quality: bestQ, shrunk: W < startWidth, attempts };
      }

      // Even the lowest acceptable quality is too big: reduce the pixel count.
      const factor = Math.min(0.92, Math.max(0.5, Math.sqrt(max / lowBlob.size) * 0.96));
      ({ W, H } = dimsForWidth(W * factor));
    }
    throw new Error('Could not compress this image under 2 MB.');
  }

  function safeBaseName(name) {
    const base = (name || 'photo').replace(/\.[^.]+$/, '').replace(/[^\w\-]+/g, '_').replace(/^_+|_+$/g, '');
    return (base || 'photo').slice(0, 60);
  }

  const api = {
    ASPECT_W, ASPECT_H, FW, FH, setAspect, MAX_BYTES, MAX_INPUT_BYTES, CANCELLED,
    makeCanvas, dimsForWidth, formatBytes, safeBaseName,
    sniffFile, readJpegOrientation, ORIENTATION_TEXT,
    decodeToCanvas, drawScaled, makePreview,
    clampView, geometry, defaultView, nativeWidth, renderCrop, makeAmbient, drawAmbient,
    smartView, faceView, encodeUnderLimit,
  };
  global.Core = api;
})(window);
