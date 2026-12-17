/* app.js: UI wiring for the 4x6 cropper. Depends on window.Core. */
(function () {
  'use strict';
  const C = window.Core;
  const $ = (id) => document.getElementById(id);

  const el = {
    intro: $('intro'), workspace: $('workspace'), dropzone: $('dropzone'), introError: $('intro-error'),
    fileInput: $('fileInput'), cameraInput: $('cameraInput'),
    browseBtn: $('browseBtn'), cameraBtn: $('cameraBtn'), sampleBtn: $('sampleBtn'),
    stage: $('stage'), stageWrap: $('stageWrap'), busy: $('busy'), busyText: $('busyText'),
    zoom: $('zoom'), zoomOut: $('zoomOut'),
    autoBtn: $('autoBtn'), rotLeftBtn: $('rotLeftBtn'), rotRightBtn: $('rotRightBtn'), resetBtn: $('resetBtn'),
    modeFill: $('modeFill'), modeFit: $('modeFit'), preset: $('preset'),
    badge: $('badge'), resultImg: $('resultImg'), skeleton: $('previewSkeleton'),
    statSize: $('statSize'), statDims: $('statDims'), statDpi: $('statDpi'), statQ: $('statQ'),
    sizeFill: $('sizeFill'), sizeCap: $('sizeCap'),
    compare: $('compare'), origInfo: $('origInfo'), newInfo: $('newInfo'),
    notes: $('notes'), downloadBtn: $('downloadBtn'), shareBtn: $('shareBtn'), againBtn: $('againBtn'),
    logList: $('logList'), dropOverlay: $('dropOverlay'), toast: $('toast'),
    sizeSel: $('sizeSel'), resultTitle: $('resultTitle'), safeToggle: $('safeToggle'), compareBtn: $('compareBtn'),
    cmpDlg: $('cmpDlg'), cmpClose: $('cmpClose'), cmpZoom: $('cmpZoom'), cmpScroll: $('cmpScroll'), cmpWrap: $('cmpWrap'),
    cmpAfter: $('cmpAfter'), cmpBefore: $('cmpBefore'), cmpLine: $('cmpLine'), cmpRange: $('cmpRange'), cmpAfterCap: $('cmpAfterCap'),
    offlineNote: $('offlineNote'),
  };

  // Output sizes. w:h is the crop aspect; inW is the print width in inches (for dpi); std is the "standard" pixel width.
  const SIZES = {
    '4x6': { name: '4×6', w: 2, h: 3, inW: 4, std: 1200, file: '4x6' },
    '5x7': { name: '5×7', w: 5, h: 7, inW: 5, std: 1500, file: '5x7' },
    passport: { name: 'passport', w: 7, h: 9, inW: 35 / 25.4, std: 413, file: 'passport_35x45mm' },
    ig45: { name: 'Instagram 4:5', w: 4, h: 5, inW: 0, std: 1080, file: 'instagram_4x5' },
    story: { name: 'Instagram story', w: 9, h: 16, inW: 0, std: 1080, file: 'story_9x16' },
    square: { name: 'square', w: 1, h: 1, inW: 0, std: 1080, file: 'square' },
  };
  const PRESET_MULT = { std: 1, high: 1.5, max: 2 };

  const FORCE_WASM = new URLSearchParams(location.search).get('heic') === 'wasm'; // debug: skip native HEIC decode

  const state = {
    file: null, sniff: null, src: null, preview: null, iw: 0, ih: 0, ambient: null,
    view: null, mode: 'fill', size: SIZES['4x6'],
    baseLog: [], result: null, resultUrl: null,
    gen: 0, loadSeq: 0, encodeTimer: null, faceCount: 0, smartNote: '',
    frame: { fx: 0, fy: 0, fw: 0, fh: 0, cssW: 0, cssH: 0, dpr: 1 },
  };

  // ---------- tiny UI helpers ----------
  let toastTimer = null;
  function toast(msg) {
    el.toast.textContent = msg;
    el.toast.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.toast.hidden = true; }, 4200);
  }

  function setBusy(text) {
    if (text) { el.busyText.textContent = text; el.busy.hidden = false; } else { el.busy.hidden = true; }
  }

  function showIntroError(title, detail) {
    el.introError.replaceChildren();
    const s = document.createElement('strong');
    s.textContent = title + ' ';
    el.introError.append(s, document.createTextNode(detail || ''));
    el.introError.hidden = false;
  }

  function setBadge(kind, text) {
    el.badge.dataset.state = kind;
    el.badge.textContent = text;
  }

  // ---------- file intake ----------
  const FRIENDLY = {
    empty: ['That file is empty.', 'Pick a photo that opens on your device.'],
    pdf: ['That is a PDF, not a photo.', 'Export the page as JPEG or PNG and try again.'],
    svg: ['SVG is a vector drawing, not a photo.', 'Export it as PNG or JPEG and try again.'],
    unknown: ['We do not recognise that file type.', 'Use HEIC, JPEG, PNG, WebP, AVIF, GIF or BMP.'],
  };

  async function handleFiles(files) {
    const list = Array.from(files || []).filter((f) => f && f.size !== undefined);
    if (!list.length) return;
    if (list.length > 1) toast('Using the first photo only (' + list.length + ' files were dropped).');
    await loadFile(list[0]);
  }

  async function loadFile(file) {
    const seq = ++state.loadSeq;
    const hadImage = !!state.src;
    el.introError.hidden = true;

    const fail = (title, detail) => {
      if (seq !== state.loadSeq) return;
      setBusy(null);
      if (hadImage) { toast(title + ' ' + detail); } else {
        el.workspace.hidden = true; el.intro.hidden = false; showIntroError(title, detail);
      }
    };

    try {
      if (file.size > C.MAX_INPUT_BYTES) return fail('That file is ' + C.formatBytes(file.size) + '.', 'The limit is ' + C.formatBytes(C.MAX_INPUT_BYTES) + '.');

      // Show the workspace right away so the user sees progress instead of a frozen page.
      el.intro.hidden = true; el.workspace.hidden = false;
      resizeStage();
      setBadge('working', 'Reading…');
      setBusy('Reading your photo…');

      const sniff = await C.sniffFile(file);
      if (seq !== state.loadSeq) return;
      if (FRIENDLY[sniff.kind]) return fail(FRIENDLY[sniff.kind][0], FRIENDLY[sniff.kind][1]);

      const log = [];
      const extMatch = /\.([a-z0-9]+)$/i.exec(file.name || '');
      const ext = extMatch ? extMatch[1].toLowerCase() : '';
      log.push('Detected ' + sniff.label + ' from the file contents' + (ext && !sniff.label.toLowerCase().includes(ext) && sniff.kind !== 'heic' ? ' (the name says .' + ext + ', which was ignored)' : ''));

      if (sniff.kind === 'jpeg') {
        const o = await C.readJpegOrientation(file);
        if (o > 1) log.push('Camera orientation tag says "' + (C.ORIENTATION_TEXT[o] || o) + '". Applied, so the photo is upright');
      }
      if (sniff.kind === 'gif') log.push('GIF: the first frame is used');

      if (sniff.kind === 'heic') setBusy('Converting HEIC… this can take a few seconds');

      let decoded;
      try {
        decoded = await C.decodeToCanvas(file, sniff, { forceWasm: FORCE_WASM });
      } catch (e) {
        console.error(e);
        if (sniff.kind === 'heic') return fail('We could not open this HEIC.', 'It may be damaged or use a rare variant. In Photos, export it as JPEG and try again.');
        if (sniff.kind === 'tiff') return fail('This browser cannot open TIFF files.', 'Export the photo as JPEG or PNG and try again.');
        return fail('We could not read that image.', (e && e.message && e.message.length < 140 ? e.message + ' ' : '') + 'It may be corrupted. Try exporting it as JPEG or PNG.');
      }
      if (seq !== state.loadSeq) return;

      log.push(...decoded.log);
      log.push('Source: ' + decoded.originalW + ' × ' + decoded.originalH + ' px, ' + C.formatBytes(file.size));

      if (decoded.canvas.width < 200 || decoded.canvas.height < 200) {
        log.push('This image is very small, so the print may look soft');
      }

      state.file = file;
      state.sniff = sniff;
      state.baseLog = log;
      setSource(decoded.canvas, true);
      state.origInfo = {
        name: file.name || 'photo', label: sniff.label, size: file.size,
        w: decoded.originalW, h: decoded.originalH,
      };
      await autoCrop(true);
      if (seq !== state.loadSeq) return;
      setBusy(null);
      el.stage.focus({ preventScroll: true });
    } catch (e) {
      console.error(e);
      fail('Something went wrong.', 'Please try another photo.');
    }
  }

  function setSource(canvas) {
    state.src = canvas;
    state.iw = canvas.width;
    state.ih = canvas.height;
    state.preview = C.makePreview(canvas, 1600);
    state.ambient = C.makeAmbient(canvas, state.iw, state.ih);
  }

  // ---------- crop actions ----------
  async function autoCrop(isInitial) {
    const { src, iw, ih } = state;
    let view = null;
    state.faceCount = 0;
    const face = await C.faceView(state.preview, iw, ih, state.mode);
    if (face) { view = face.view; state.faceCount = face.faces; }
    if (!view) view = C.smartView(src, iw, ih, state.mode);

    const g = C.geometry(C.defaultView(state.mode, iw, ih), iw, ih);
    const needsCrop = g.sw < iw - 0.5 || g.sh < ih - 0.5;
    if (state.mode === 'fit') state.smartNote = 'Fit mode: whole photo kept, soft backdrop fills the rest';
    else if (!needsCrop) state.smartNote = 'Photo is already 2:3, so no cropping was needed';
    else if (state.faceCount) state.smartNote = 'Smart crop centred on ' + state.faceCount + (state.faceCount === 1 ? ' face' : ' faces');
    else state.smartNote = 'Smart crop centred on the most detailed part of the photo';

    state.view = view;
    syncAfterViewChange(isInitial ? 'immediate' : 'debounce');
  }

  function rotate(dir) {
    if (!state.src) return;
    const s = state.src;
    const c = C.makeCanvas(s.height, s.width);
    const g = c.getContext('2d');
    g.translate(c.width / 2, c.height / 2);
    g.rotate((dir * Math.PI) / 2);
    g.drawImage(s, -s.width / 2, -s.height / 2);
    setSource(c);
    state.baseLog = state.baseLog.filter((l) => !l.startsWith('You rotated')).concat('You rotated the photo manually');
    autoCrop(false);
  }

  function setMode(mode) {
    if (mode === state.mode || !state.src) return;
    state.mode = mode;
    el.modeFill.classList.toggle('on', mode === 'fill');
    el.modeFit.classList.toggle('on', mode === 'fit');
    el.modeFill.setAttribute('aria-checked', String(mode === 'fill'));
    el.modeFit.setAttribute('aria-checked', String(mode === 'fit'));
    autoCrop(false);
  }

  function resetView() {
    if (!state.src) return;
    state.view = C.defaultView(state.mode, state.iw, state.ih);
    state.smartNote = state.mode === 'fit' ? 'Fit mode: whole photo kept, soft backdrop fills the rest' : 'Crop reset to centre';
    syncAfterViewChange('debounce');
  }

  function setView(v) {
    state.view = C.clampView(v, state.iw, state.ih);
    syncAfterViewChange('debounce');
  }

  function zoomAt(newZoom, px, py) {
    const { fx, fy, fw, fh } = state.frame;
    if (px === undefined) { px = fx + fw / 2; py = fy + fh / 2; }
    const kk = fw / C.FW;
    const g = C.geometry(state.view, state.iw, state.ih);
    const u = (px - fx) / kk, v = (py - fy) / kk;
    const srcX = g.sx + u / g.s, srcY = g.sy + v / g.s;
    const z = Math.min(6, Math.max(1, newZoom));
    const g2 = C.geometry({ ...state.view, zoom: z }, state.iw, state.ih);
    setView({ mode: state.mode, zoom: z, cx: srcX - u / g2.s + g2.sw / 2, cy: srcY - v / g2.s + g2.sh / 2 });
  }

  function panBy(dxCss, dyCss) {
    const g = C.geometry(state.view, state.iw, state.ih);
    const k = g.s * (state.frame.fw / C.FW);
    setView({ ...g.view, cx: g.view.cx - dxCss / k, cy: g.view.cy - dyCss / k });
  }

  function syncAfterViewChange(mode) {
    const z = state.view.zoom;
    el.zoom.value = String(z);
    el.zoomOut.textContent = z.toFixed(1) + '×';
    requestDraw();
    scheduleEncode(mode === 'immediate' ? 0 : 280);
  }

  // ---------- stage drawing ----------
  let drawQueued = false;
  function requestDraw() {
    if (drawQueued) return;
    drawQueued = true;
    requestAnimationFrame(() => { drawQueued = false; drawStage(); });
  }

  function resizeStage() {
    const r = el.stageWrap.getBoundingClientRect();
    if (!r.width || !r.height) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2.5);
    el.stage.width = Math.round(r.width * dpr);
    el.stage.height = Math.round(r.height * dpr);
    const pad = Math.min(24, r.width * 0.06);
    let fh = r.height - pad * 2;
    let fw = (fh * C.FW) / C.FH;
    if (fw > r.width - pad * 2) { fw = r.width - pad * 2; fh = (fw * C.FH) / C.FW; }
    state.frame = { fx: (r.width - fw) / 2, fy: (r.height - fh) / 2, fw, fh, cssW: r.width, cssH: r.height, dpr };
    requestDraw();
  }

  function drawStage() {
    const { fx, fy, fw, fh, cssW, cssH, dpr } = state.frame;
    const ctx = el.stage.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, cssW, cssH);
    if (!state.src || !state.view) return;

    const g = C.geometry(state.view, state.iw, state.ih);
    const kk = fw / C.FW;
    const scale = g.s * kk; // css px per source px
    const imgX = fx - g.sx * scale, imgY = fy - g.sy * scale;
    const imgW = state.iw * scale, imgH = state.ih * scale;

    const covers = imgX <= fx + 0.5 && imgY <= fy + 0.5 && imgX + imgW >= fx + fw - 0.5 && imgY + imgH >= fy + fh - 0.5;
    if (!covers) C.drawAmbient(ctx, state.ambient, fx, fy, fw, fh);

    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'medium';
    const usePreview = imgW * dpr <= state.preview.width * 1.4;
    if (usePreview) {
      ctx.drawImage(state.preview, imgX, imgY, imgW, imgH);
    } else {
      // Zoomed in: draw only the visible slice from the full-resolution source.
      const x0 = Math.max(0, -imgX / scale), y0 = Math.max(0, -imgY / scale);
      const x1 = Math.min(state.iw, (cssW - imgX) / scale), y1 = Math.min(state.ih, (cssH - imgY) / scale);
      if (x1 > x0 && y1 > y0) ctx.drawImage(state.src, x0, y0, x1 - x0, y1 - y0, imgX + x0 * scale, imgY + y0 * scale, (x1 - x0) * scale, (y1 - y0) * scale);
    }

    // dim everything outside the crop frame
    ctx.fillStyle = 'rgba(248, 243, 228, 0.80)';
    ctx.beginPath();
    ctx.rect(0, 0, cssW, cssH);
    ctx.rect(fx, fy, fw, fh);
    ctx.fill('evenodd');

    // print safe area: printers trim about 1/8 in, so keep faces and text inside the dashed line
    if (el.safeToggle.checked) {
      const m = Math.max(4, fw * (state.size.inW ? 0.125 / state.size.inW : 0.04));
      ctx.save();
      ctx.setLineDash([6, 5]);
      ctx.strokeStyle = 'rgba(232, 150, 0, 0.98)';
      ctx.lineWidth = 1.5;
      ctx.strokeRect(fx + m, fy + m, fw - m * 2, fh - m * 2);
      ctx.restore();
    }

    // frame + rule-of-thirds guides
    ctx.strokeStyle = '#2f7d4f';
    ctx.lineWidth = 2.5;
    ctx.strokeRect(fx, fy, fw, fh);
    ctx.strokeStyle = 'rgba(255,255,255,0.55)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let i = 1; i < 3; i++) {
      ctx.moveTo(fx + (fw * i) / 3, fy); ctx.lineTo(fx + (fw * i) / 3, fy + fh);
      ctx.moveTo(fx, fy + (fh * i) / 3); ctx.lineTo(fx + fw, fy + (fh * i) / 3);
    }
    ctx.stroke();
  }

  // ---------- pointer / wheel / keyboard ----------
  const pointers = new Map();
  let lastPinch = 0;

  // On mobile (touch), detect scroll intent: if the first few pixels of a single-finger
  // drag are more vertical than horizontal, release pointer capture and let the page scroll.
  const SCROLL_THRESHOLD = 8; // px before we decide direction
  const pendingPointers = new Map(); // pointerId -> {x, y, decided}

  el.stage.addEventListener('pointerdown', (e) => {
    if (!state.src) return;
    // For touch events, defer capture until we know the direction
    if (e.pointerType === 'touch') {
      pendingPointers.set(e.pointerId, { x: e.clientX, y: e.clientY, decided: false });
      pointers.set(e.pointerId, { x: e.offsetX, y: e.offsetY });
      if (pointers.size === 2) {
        // Pinch: capture both immediately
        pendingPointers.forEach((_, id) => {
          try { el.stage.setPointerCapture(id); } catch (_) {}
          const pp = pendingPointers.get(id);
          if (pp) pp.decided = true;
        });
        lastPinch = pinchDistance();
      }
    } else {
      el.stage.setPointerCapture(e.pointerId);
      pointers.set(e.pointerId, { x: e.offsetX, y: e.offsetY });
      if (pointers.size === 2) lastPinch = pinchDistance();
    }
    el.stage.classList.add('dragging');
    el.stage.focus({ preventScroll: true });
  });

  el.stage.addEventListener('pointermove', (e) => {
    const p = pointers.get(e.pointerId);
    if (!p || !state.src) return;

    // Touch direction detection for single-finger drags
    if (e.pointerType === 'touch' && pointers.size === 1) {
      const pp = pendingPointers.get(e.pointerId);
      if (pp && !pp.decided) {
        const dx = Math.abs(e.clientX - pp.x);
        const dy = Math.abs(e.clientY - pp.y);
        if (dx < SCROLL_THRESHOLD && dy < SCROLL_THRESHOLD) return; // not enough movement yet
        if (dy > dx) {
          // Vertical swipe — let the page scroll, don't capture
          pointers.delete(e.pointerId);
          pendingPointers.delete(e.pointerId);
          el.stage.classList.remove('dragging');
          return;
        }
        // Horizontal swipe — capture and pan
        try { el.stage.setPointerCapture(e.pointerId); } catch (_) {}
        pp.decided = true;
      }
    }

    const nx = e.offsetX, ny = e.offsetY;
    if (pointers.size === 1) {
      panBy(nx - p.x, ny - p.y);
    } else if (pointers.size === 2) {
      const before = midpoint();
      p.x = nx; p.y = ny;
      const d = pinchDistance();
      const after = midpoint();
      if (lastPinch > 0 && d > 0) zoomAt(state.view.zoom * (d / lastPinch), after.x, after.y);
      panBy(after.x - before.x, after.y - before.y);
      lastPinch = d;
      return;
    }
    p.x = nx; p.y = ny;
  });

  function endPointer(e) {
    pointers.delete(e.pointerId);
    pendingPointers.delete(e.pointerId);
    if (!pointers.size) el.stage.classList.remove('dragging');
    lastPinch = pointers.size === 2 ? pinchDistance() : 0;
  }
  el.stage.addEventListener('pointerup', endPointer);
  el.stage.addEventListener('pointercancel', endPointer);

  function pinchDistance() {
    const [a, b] = Array.from(pointers.values());
    return a && b ? Math.hypot(a.x - b.x, a.y - b.y) : 0;
  }
  function midpoint() {
    const [a, b] = Array.from(pointers.values());
    return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
  }

  el.stage.addEventListener('wheel', (e) => {
    if (!state.src) return;
    e.preventDefault();
    const dy = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY;
    const factor = Math.exp(-dy * (e.ctrlKey ? 0.01 : 0.0018));
    zoomAt(state.view.zoom * factor, e.offsetX, e.offsetY);
  }, { passive: false });

  el.stage.addEventListener('dblclick', (e) => {
    if (!state.src) return;
    zoomAt(state.view.zoom > 1.05 ? 1 : 2.2, e.offsetX, e.offsetY);
  });

  el.stage.addEventListener('keydown', (e) => {
    if (!state.src || e.ctrlKey || e.metaKey || e.altKey) return;
    const step = 18;
    const map = { ArrowLeft: [step, 0], ArrowRight: [-step, 0], ArrowUp: [0, step], ArrowDown: [0, -step] };
    if (map[e.key]) { e.preventDefault(); panBy(map[e.key][0], map[e.key][1]); }
    else if (e.key === '+' || e.key === '=') { e.preventDefault(); zoomAt(state.view.zoom * 1.12); }
    else if (e.key === '-' || e.key === '_') { e.preventDefault(); zoomAt(state.view.zoom / 1.12); }
    else if (e.key === '0') { e.preventDefault(); resetView(); }
  });

  el.zoom.addEventListener('input', () => { if (state.src) zoomAt(parseFloat(el.zoom.value)); });

  if ('ResizeObserver' in window) new ResizeObserver(resizeStage).observe(el.stageWrap);
  window.addEventListener('resize', resizeStage);

  // ---------- encoding ----------
  function scheduleEncode(delay) {
    state.gen++;
    clearTimeout(state.encodeTimer);
    el.downloadBtn.disabled = true;
    el.shareBtn.disabled = true;
    el.compareBtn.disabled = true;
    setBadge('working', 'Optimizing…');
    el.skeleton.hidden = false;
    state.encodeTimer = setTimeout(runEncode, delay);
  }

  async function runEncode() {
    const myGen = state.gen;
    const { src, iw, ih } = state;
    const view = state.view;
    const native = Math.floor(C.nativeWidth(view, iw, ih));
    const best = el.preset.value === 'best';
    const sz = state.size;
    // "best": largest size that still fits at >= 80% JPEG quality, capped at ~14 megapixels so mobile canvases cope
    const areaCap = Math.floor(Math.sqrt((14e6 * sz.w) / sz.h));
    const requested = best ? Math.min(3000, areaCap) : Math.min(areaCap, Math.round(sz.std * PRESET_MULT[el.preset.value]));
    const startW = Math.max(2, Math.min(requested, native));
    try {
      const res = await C.encodeUnderLimit((W, H) => C.renderCrop(src, iw, ih, view, W, H), startW, {
        isCancelled: () => myGen !== state.gen,
        minQuality: best ? 0.8 : undefined,
      });
      if (myGen !== state.gen) return;
      res.requestedW = requested;
      res.view = view;
      res.size = sz;
      res.nativeW = native;
      res.keptFraction = Math.min(1, (C.geometry(view, iw, ih).sw * C.geometry(view, iw, ih).sh) / (iw * ih));
      applyResult(res, view);
    } catch (e) {
      if (e === C.CANCELLED) return;
      console.error(e);
      if (myGen !== state.gen) return;
      setBadge('err', 'Failed');
      el.skeleton.hidden = true;
      renderNotes([{ kind: 'warn', text: 'Could not export this image: ' + (e && e.message ? e.message : 'unknown error') + ' Try a smaller output size.' }]);
    }
  }

  function applyResult(res, view) {
    if (state.resultUrl) URL.revokeObjectURL(state.resultUrl);
    state.result = res;
    state.resultUrl = URL.createObjectURL(res.blob);
    el.resultImg.src = state.resultUrl;
    el.resultImg.hidden = false;
    el.skeleton.hidden = true;

    const sz = res.size;
    const isPrint = sz.inW > 0;
    const dpi = isPrint ? Math.round(res.W / sz.inW) : 0;
    el.statSize.textContent = C.formatBytes(res.blob.size);
    el.statDims.textContent = res.W + ' × ' + res.H + ' px';
    if (isPrint) el.statDpi.textContent = dpi + ' dpi' + (dpi >= 300 ? ' · sharp' : dpi >= 200 ? ' · good' : ' · soft');
    else el.statDpi.textContent = res.W >= 1080 ? 'Screen · sharp' : res.W >= 720 ? 'Screen · good' : 'Screen · soft';
    el.statQ.textContent = Math.round(res.quality * 100) + '%';
    const pct = Math.min(100, (res.blob.size / 2000000) * 100);
    el.sizeFill.style.width = pct.toFixed(1) + '%';
    el.sizeCap.textContent = pct.toFixed(0) + '%';

    const o = state.origInfo;
    el.compare.hidden = false;
    el.origInfo.textContent = '';
    el.newInfo.textContent = '';
    const oName = document.createElement('span');
    oName.textContent = o.label + ' · ' + C.formatBytes(o.size) + ' · ' + o.w + '×' + o.h;
    el.origInfo.append(oName);
    const delta = Math.round((1 - res.blob.size / o.size) * 100);
    el.newInfo.append('JPEG · ' + C.formatBytes(res.blob.size) + ' ');
    const b = document.createElement('b');
    b.textContent = delta >= 0 ? '(−' + delta + '%)' : '(+' + Math.abs(delta) + '%)';
    el.newInfo.append(b);

    setBadge('ok', 'Under 2 MB ✓');
    el.downloadBtn.disabled = false;
    el.shareBtn.disabled = false;
    el.compareBtn.disabled = false;

    // notes
    const notes = [];
    notes.push({ kind: 'ok', text: state.smartNote });
    if (state.mode === 'fill' && res.keptFraction < 0.45) {
      notes.push({ kind: 'warn', text: 'This crop keeps only ' + Math.round(res.keptFraction * 100) + '% of your photo.', action: ['Keep the whole photo', () => setMode('fit')] });
    }
    if (isPrint && dpi < 200) notes.push({ kind: 'warn', text: 'Low resolution: at this print size it is ' + dpi + ' dpi, so a print may look soft. A larger original will look better.' });
    else if (isPrint && dpi < 300 && res.W < res.requestedW) notes.push({ kind: 'warn', text: 'The photo has ' + Math.floor(res.nativeW) + ' px across this crop, so it was not enlarged (' + dpi + ' dpi).' });
    else if (!isPrint && res.W < 720) notes.push({ kind: 'warn', text: 'Low resolution: only ' + res.W + ' px wide, so it may look soft on screens.' });
    if (res.shrunk) notes.push({ kind: 'ok', text: 'Resolution was reduced to ' + res.W + '×' + res.H + ' to stay under 2 MB. Very detailed photos need this.' });
    renderNotes(notes);

    const log = state.baseLog.slice();
    log.push(state.smartNote);
    log.push('Cropped to exactly ' + sz.w + ':' + sz.h + ' → ' + res.W + ' × ' + res.H + ' px');
    log.push('Compressed to JPEG at ' + Math.round(res.quality * 100) + '% quality in ' + res.attempts + ' tries → ' + C.formatBytes(res.blob.size));
    log.push('Removed all metadata (camera, location, timestamps) and flattened transparency to white');
    el.logList.replaceChildren(...log.map((t) => { const li = document.createElement('li'); li.textContent = t; return li; }));
  }

  function renderNotes(items) {
    el.notes.replaceChildren(...items.map((n) => {
      const li = document.createElement('li');
      li.dataset.kind = n.kind;
      const t = document.createElement('span');
      t.textContent = (n.kind === 'ok' ? '✓ ' : '⚠ ') + n.text + ' ';
      li.append(t);
      if (n.action) {
        const b = document.createElement('button');
        b.type = 'button';
        b.textContent = n.action[0];
        b.addEventListener('click', n.action[1]);
        li.append(b);
      }
      return li;
    }));
  }

  // ---------- download / share ----------
  function outName() {
    return C.safeBaseName(state.file && state.file.name) + '_' + state.size.file + '.jpg';
  }

  el.downloadBtn.addEventListener('click', () => {
    if (!state.result) return;
    const a = document.createElement('a');
    a.href = state.resultUrl;
    a.download = outName();
    document.body.appendChild(a);
    a.click();
    a.remove();
    toast('Saved ' + outName() + ' (' + C.formatBytes(state.result.blob.size) + ')');
  });

  if (navigator.canShare && navigator.canShare({ files: [new File([new Blob(['x'])], 'x.jpg', { type: 'image/jpeg' })] })) {
    el.shareBtn.hidden = false;
    el.shareBtn.addEventListener('click', async () => {
      if (!state.result) return;
      try {
        await navigator.share({ files: [new File([state.result.blob], outName(), { type: 'image/jpeg' })] });
      } catch (e) { /* user cancelled */ }
    });
  }

  // ---------- wiring ----------
  el.browseBtn.addEventListener('click', (e) => { e.stopPropagation(); el.fileInput.click(); });
  el.cameraBtn.addEventListener('click', (e) => { e.stopPropagation(); el.cameraInput.click(); });
  if (matchMedia('(pointer: coarse)').matches) el.cameraBtn.hidden = false;
  el.dropzone.addEventListener('click', () => el.fileInput.click());
  el.dropzone.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); el.fileInput.click(); } });
  [el.fileInput, el.cameraInput].forEach((inp) => inp.addEventListener('change', () => { handleFiles(inp.files); inp.value = ''; }));
  el.againBtn.addEventListener('click', () => el.fileInput.click());

  el.autoBtn.addEventListener('click', () => autoCrop(false));
  el.rotLeftBtn.addEventListener('click', () => rotate(-1));
  el.rotRightBtn.addEventListener('click', () => rotate(1));
  el.resetBtn.addEventListener('click', resetView);
  el.modeFill.addEventListener('click', () => setMode('fill'));
  el.modeFit.addEventListener('click', () => setMode('fit'));
  el.preset.addEventListener('change', () => { if (state.src) scheduleEncode(0); });

  // drag & drop anywhere on the page
  let dragDepth = 0;
  const hasFiles = (e) => e.dataTransfer && Array.from(e.dataTransfer.types || []).includes('Files');
  window.addEventListener('dragenter', (e) => { if (!hasFiles(e)) return; e.preventDefault(); dragDepth++; el.dropOverlay.hidden = false; });
  window.addEventListener('dragleave', (e) => { if (!hasFiles(e)) return; dragDepth = Math.max(0, dragDepth - 1); if (!dragDepth) el.dropOverlay.hidden = true; });
  window.addEventListener('dragover', (e) => { if (hasFiles(e)) e.preventDefault(); });
  window.addEventListener('drop', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    dragDepth = 0; el.dropOverlay.hidden = true;
    handleFiles(e.dataTransfer.files);
  });

  // paste an image from the clipboard
  window.addEventListener('paste', (e) => {
    const files = e.clipboardData && e.clipboardData.files;
    if (files && files.length) { e.preventDefault(); handleFiles(files); }
  });

  // ---------- print size picker ----------
  function applySize(key) {
    const sz = SIZES[key] || SIZES['4x6'];
    state.size = sz;
    C.setAspect(sz.w, sz.h);
    resizeStage(); // the on-screen crop frame must match the new aspect
    el.resultTitle.textContent = 'Your ' + sz.name + ' photo';
    const d = (mult) => { const x = C.dimsForWidth(Math.round(sz.std * mult)); return x.W + '×' + x.H; };
    const dpiTxt = (mult) => (sz.inW ? ' (' + Math.round((sz.std * mult) / sz.inW) + ' dpi)' : '');
    el.preset.querySelector('option[value="std"]').textContent = 'Standard: ' + d(1) + dpiTxt(1);
    el.preset.querySelector('option[value="high"]').textContent = 'High: ' + d(1.5) + dpiTxt(1.5);
    el.preset.querySelector('option[value="max"]').textContent = 'Maximum: ' + d(2) + dpiTxt(2);
  }
  el.sizeSel.addEventListener('change', () => {
    applySize(el.sizeSel.value);
    if (state.src) autoCrop(false);
  });
  el.safeToggle.addEventListener('change', requestDraw);
  applySize('4x6');

  // ---------- before / after comparison ----------
  function layoutCompare() {
    const r = state.result;
    if (!r) return;
    const full = el.cmpZoom.checked;
    const avail = Math.min(window.innerWidth * 0.94, 760) - 34;
    const w = full ? r.W : Math.max(120, Math.min(avail, window.innerHeight * 0.66 * (r.W / r.H)));
    el.cmpWrap.style.width = Math.round(w) + 'px';
    updateCompareLine();
  }
  function updateCompareLine() {
    const p = parseFloat(el.cmpRange.value);
    el.cmpBefore.style.clipPath = 'inset(0 ' + (100 - p) + '% 0 0)';
    el.cmpLine.style.left = 'calc(' + p + '% - 1px)';
  }
  el.compareBtn.addEventListener('click', () => {
    const r = state.result;
    if (!r) return;
    // "Before" = the exact same crop rendered at the same pixel size, before JPEG compression.
    const before = C.renderCrop(state.src, state.iw, state.ih, r.view, r.W, r.H);
    el.cmpBefore.width = before.width; el.cmpBefore.height = before.height;
    el.cmpBefore.getContext('2d').drawImage(before, 0, 0);
    el.cmpAfter.src = state.resultUrl;
    el.cmpAfterCap.textContent = 'After: JPEG ' + Math.round(r.quality * 100) + '%, ' + C.formatBytes(r.blob.size) + ' ▶';
    el.cmpRange.value = '50';
    el.cmpZoom.checked = false;
    if (el.cmpDlg.showModal) el.cmpDlg.showModal(); else el.cmpDlg.setAttribute('open', '');
    layoutCompare();
  });
  el.cmpRange.addEventListener('input', updateCompareLine);
  el.cmpZoom.addEventListener('change', layoutCompare);
  el.cmpClose.addEventListener('click', () => (el.cmpDlg.close ? el.cmpDlg.close() : el.cmpDlg.removeAttribute('open')));
  el.cmpDlg.addEventListener('click', (e) => { if (e.target === el.cmpDlg && el.cmpDlg.close) el.cmpDlg.close(); });

  // ---------- help dialog ----------
  const helpDlg = $('helpDlg');
  $('helpBtn').addEventListener('click', () => (helpDlg.showModal ? helpDlg.showModal() : helpDlg.setAttribute('open', '')));
  $('helpClose').addEventListener('click', () => (helpDlg.close ? helpDlg.close() : helpDlg.removeAttribute('open')));
  helpDlg.addEventListener('click', (e) => { if (e.target === helpDlg && helpDlg.close) helpDlg.close(); });

  // ---------- offline / installable ----------
  if ('serviceWorker' in navigator && /^https?:$/.test(location.protocol)) {
    navigator.serviceWorker.register('sw.js').then(() => navigator.serviceWorker.ready).then(() => { el.offlineNote.hidden = false; }).catch(() => {});
  }

  // ---------- sample image (so anyone can try it in one click) ----------
  function makeSampleFile() {
    const W = 3200, H = 2133;
    const c = C.makeCanvas(W, H);
    const g = c.getContext('2d');
    const sky = g.createLinearGradient(0, 0, 0, H * 0.7);
    sky.addColorStop(0, '#1d2b6b'); sky.addColorStop(0.55, '#e0669a'); sky.addColorStop(1, '#ffb35c');
    g.fillStyle = sky; g.fillRect(0, 0, W, H);
    g.fillStyle = '#fff3c4'; g.beginPath(); g.arc(W * 0.28, H * 0.55, 190, 0, Math.PI * 2); g.fill();
    g.fillStyle = '#3a2457'; g.beginPath(); g.moveTo(0, H); g.lineTo(0, H * 0.72);
    for (let x = 0; x <= W; x += 160) g.lineTo(x, H * 0.72 - 120 * Math.abs(Math.sin(x * 0.0031 + 1)));
    g.lineTo(W, H); g.fill();
    g.fillStyle = '#1b1233'; g.fillRect(0, H * 0.84, W, H * 0.16);
    // the "subject": a lighthouse on the right, to show the smart crop finding it
    const lx = W * 0.72;
    g.fillStyle = '#f4f1ea'; g.beginPath(); g.moveTo(lx - 90, H * 0.86); g.lineTo(lx - 50, H * 0.38); g.lineTo(lx + 50, H * 0.38); g.lineTo(lx + 90, H * 0.86); g.fill();
    g.fillStyle = '#d6404f';
    for (let i = 0; i < 4; i++) { const y = H * 0.42 + i * 150; g.fillRect(lx - 80 + i * 6, y, 160 - i * 12, 55); }
    g.fillStyle = '#2d2d3a'; g.fillRect(lx - 70, H * 0.3, 140, 90);
    g.fillStyle = '#ffe27a'; g.fillRect(lx - 48, H * 0.315, 96, 60);
    g.beginPath(); g.moveTo(lx - 80, H * 0.3); g.lineTo(lx, H * 0.22); g.lineTo(lx + 80, H * 0.3); g.fillStyle = '#d6404f'; g.fill();
    for (let i = 0; i < 160; i++) { g.fillStyle = 'rgba(255,255,255,' + (0.2 + Math.random() * 0.7) + ')'; g.fillRect(Math.random() * W, Math.random() * H * 0.3, 3, 3); }
    return new Promise((resolve) => c.toBlob((b) => resolve(new File([b], 'sample-landscape.jpg', { type: 'image/jpeg' })), 'image/jpeg', 0.92));
  }
  el.sampleBtn.addEventListener('click', async (e) => { e.stopPropagation(); loadFile(await makeSampleFile()); });

  // exposed for automated checks and debugging
  window.__app = { state, loadFile };
})();
