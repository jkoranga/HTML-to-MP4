export function formatTimestamp(seconds) {
  const s = Math.max(0, Math.floor(Number(seconds) || 0));
  const hrs = Math.floor(s / 3600);
  const mins = Math.floor((s % 3600) / 60);
  const secs = s % 60;
  return hrs > 0
    ? hrs + ':' + String(mins).padStart(2, '0') + ':' + String(secs).padStart(2, '0')
    : mins + ':' + String(secs).padStart(2, '0');
}

export function frameTimes(duration, intervalSec = 10, maxFrames = 60) {
  const d = Number(duration);
  if (!Number.isFinite(d) || d <= 0) return [0];
  if (String(intervalSec).toLowerCase() === 'random') {
    const target = Math.min(maxFrames, Math.max(3, Math.min(12, Math.round(d / 4) || 6)));
    const safeEnd = Math.max(0.1, d - 0.1);
    const bucket = safeEnd / target;
    const seen = new Set();
    const times = [];
    for (let i = 0; i < target; i++) {
      const raw = i * bucket + Math.random() * bucket;
      const t = Math.round(Math.min(safeEnd, Math.max(0, raw)) * 100) / 100;
      const key = Math.floor(t * 10);
      if (!seen.has(key)) {
        seen.add(key);
        times.push(t);
      }
    }
    return times.length ? times.sort((a, b) => a - b) : [0];
  }
  const step = Math.max(1, Number(intervalSec) || 10);
  const times = [];
  for (let t = 0; t < d && times.length < maxFrames; t += step) {
    times.push(Math.round(t * 100) / 100);
  }
  if (times.length === 1 && d > 1) {
    times.push(Math.round(Math.min(d - 0.1, d / 2) * 10) / 10);
  }
  return times;
}

// Runs inside a strictly sandboxed iframe (allow-scripts only, no network access).
function thumbnailBridge() {
  const proto = CanvasRenderingContext2D.prototype;
  const nativeFillText = proto.fillText;
  const nativeStrokeText = proto.strokeText;
  const nativeFill = proto.fill;
  const nativeStroke = proto.stroke;
  const nativeFillRect = proto.fillRect;
  const nativeStrokeRect = proto.strokeRect;
  const nativeClearRect = proto.clearRect;
  const nativeDrawImage = proto.drawImage;
  const nativeBeginPath = proto.beginPath;
  const nativeMoveTo = proto.moveTo;
  const nativeLineTo = proto.lineTo;
  const nativeQuad = proto.quadraticCurveTo;
  const nativeBezier = proto.bezierCurveTo;
  const nativeArc = proto.arc;
  const nativeArcTo = proto.arcTo;
  const nativeEllipse = proto.ellipse;
  const nativeRect = proto.rect;
  const nativeRoundRect = proto.roundRect;
  const nativeGetImageData = proto.getImageData;
  const nativePutImageData = proto.putImageData;
  const nativeMeasureText = proto.measureText;
  const nativeGetTransform = proto.getTransform;

  const nativeOffFill = typeof OffscreenCanvasRenderingContext2D !== 'undefined'
    ? OffscreenCanvasRenderingContext2D.prototype.fillText : null;
  const nativeOffStroke = typeof OffscreenCanvasRenderingContext2D !== 'undefined'
    ? OffscreenCanvasRenderingContext2D.prototype.strokeText : null;

  let blockAllText = false;
  let blockCaptions = false;
  let filterCanvas = null;
  let filterActive = false;
  let inInternalCall = false;
  let pathBBox = null;
  let savedRegions = [];
  let regionSeq = 0;

  const CAPTION_STACK_RE = /\b(draw|render|paint|show)?(caption|captions|subtitle|subtitles|subbox|lyric|lyrics|karaoke|srt)/i;
  const TEXT_UI_STACK_RE = /\b(draw|render|paint|show)?(caption|captions|subtitle|subtitles|badge|pill|label|watermark|titlebar|headertext|bannertext|chapterpill|kicker)/i;

  function expandBBox(box, x, y) {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return box;
    if (!box) return { x0: x, y0: y, x1: x, y1: y };
    if (x < box.x0) box.x0 = x;
    if (y < box.y0) box.y0 = y;
    if (x > box.x1) box.x1 = x;
    if (y > box.y1) box.y1 = y;
    return box;
  }

  function transformPt(ctx, x, y) {
    try {
      const m = nativeGetTransform.call(ctx);
      return [m.a * x + m.c * y + m.e, m.b * x + m.d * y + m.f];
    } catch { return [x, y]; }
  }

  function addLocalPt(ctx, x, y) {
    const [tx, ty] = transformPt(ctx, x, y);
    pathBBox = expandBBox(pathBBox, tx, ty);
  }

  function rectBBox(ctx, x, y, w, h) {
    let b = null;
    for (const [px, py] of [[x, y], [x + w, y], [x, y + h], [x + w, y + h]]) {
      const [tx, ty] = transformPt(ctx, px, py);
      b = expandBBox(b, tx, ty);
    }
    return b;
  }

  function boxOverlapRatio(inner, outer) {
    const ix0 = Math.max(inner.x0, outer.x0);
    const iy0 = Math.max(inner.y0, outer.y0);
    const ix1 = Math.min(inner.x1, outer.x1);
    const iy1 = Math.min(inner.y1, outer.y1);
    if (ix1 <= ix0 || iy1 <= iy0) return 0;
    const inter = (ix1 - ix0) * (iy1 - iy0);
    const innerArea = Math.max(1, (inner.x1 - inner.x0) * (inner.y1 - inner.y0));
    return inter / innerArea;
  }

  function boxIoU(a, b) {
    const ix0 = Math.max(a.x0, b.x0);
    const iy0 = Math.max(a.y0, b.y0);
    const ix1 = Math.min(a.x1, b.x1);
    const iy1 = Math.min(a.y1, b.y1);
    if (ix1 <= ix0 || iy1 <= iy0) return 0;
    const inter = (ix1 - ix0) * (iy1 - iy0);
    const areaA = Math.max(1, (a.x1 - a.x0) * (a.y1 - a.y0));
    const areaB = Math.max(1, (b.x1 - b.x0) * (b.y1 - b.y0));
    return inter / (areaA + areaB - inter);
  }

  function callStack() {
    try { return new Error().stack || ''; } catch { return ''; }
  }

  function padForStyle(ctx, isStroke) {
    const shadow = (Number(ctx.shadowBlur) || 0) * 1.6 +
      Math.max(Math.abs(Number(ctx.shadowOffsetX) || 0), Math.abs(Number(ctx.shadowOffsetY) || 0));
    const lw = isStroke ? (Number(ctx.lineWidth) || 1) : 0;
    return Math.ceil(shadow + lw * 0.75 + 8);
  }

  function isTextInsideBox(tBox, box) {
    if (!tBox || !box) return false;
    if (boxOverlapRatio(tBox, box) >= 0.35) return true;
    const cx = (tBox.x0 + tBox.x1) / 2;
    const cy = (tBox.y0 + tBox.y1) / 2;
    return cx >= box.x0 - 4 && cx <= box.x1 + 4 && cy >= box.y0 - 4 && cy <= box.y1 + 4;
  }

  function isCaptionGeometry(box, cw, ch, isBoxed) {
    const w = box.x1 - box.x0;
    const h = box.y1 - box.y0;
    const cx = (box.x0 + box.x1) / 2;
    const cy = (box.y0 + box.y1) / 2;
    if (isBoxed) {
      return cy >= ch * 0.60 && w >= cw * 0.28 && h <= ch * 0.38 && Math.abs(cx - cw * 0.5) <= cw * 0.28;
    }
    return cy >= ch * 0.64 && Math.abs(cx - cw * 0.5) <= cw * 0.32;
  }

  function recordShapeBeforeDraw(ctx, rawBox, isStroke) {
    if (!filterActive || inInternalCall || !rawBox || ctx.canvas !== filterCanvas) return;
    if (!blockAllText && !blockCaptions) return;
    const cw = filterCanvas.width;
    const ch = filterCanvas.height;
    if (!(cw > 0 && ch > 0)) return;
    const rawW = rawBox.x1 - rawBox.x0;
    const rawH = rawBox.y1 - rawBox.y0;
    const rawArea = rawW * rawH;
    // Full-frame background fill/clear resets tracked overlay shapes.
    if (!isStroke && rawW >= cw * 0.75 && rawH >= ch * 0.75) {
      savedRegions = [];
      return;
    }
    if (rawW < 24 || rawH < 14 || rawArea > cw * ch * 0.45) return;
    // If an almost-identical region was just saved (e.g. fill() followed by stroke() on the same pill), reuse it.
    const existing = savedRegions.findLast(r => boxIoU(r.rawBox, rawBox) >= 0.72);
    if (existing) {
      if (isStroke) {
        const extraPad = padForStyle(ctx, true);
        if (extraPad > existing.pad) existing.pad = extraPad;
      }
      return;
    }
    if (savedRegions.length >= 64) savedRegions.shift();
    const pad = padForStyle(ctx, isStroke);
    const px0 = Math.max(0, Math.floor(rawBox.x0 - pad));
    const py0 = Math.max(0, Math.floor(rawBox.y0 - pad));
    const px1 = Math.min(cw, Math.ceil(rawBox.x1 + pad));
    const py1 = Math.min(ch, Math.ceil(rawBox.y1 + pad));
    const pw = px1 - px0;
    const ph = py1 - py0;
    if (pw < 1 || ph < 1) return;
    const stack = callStack();
    const fromCaptionFn = blockCaptions && CAPTION_STACK_RE.test(stack);
    const fromTextUiFn = blockAllText && TEXT_UI_STACK_RE.test(stack);
    let savedPixels = null;
    inInternalCall = true;
    try { savedPixels = nativeGetImageData.call(ctx, px0, py0, pw, ph); } catch {}
    finally { inInternalCall = false; }
    if (!savedPixels) return;
    savedRegions.push({
      seq: ++regionSeq,
      rawBox: { ...rawBox },
      px0, py0, pw, ph, pad,
      area: rawArea,
      savedPixels,
      remove: Boolean(fromCaptionFn || fromTextUiFn)
    });
  }

  function computeTextBBox(ctx, text, x, y, maxWidth) {
    const str = String(text ?? '');
    let metrics = null;
    inInternalCall = true;
    try { metrics = nativeMeasureText.call(ctx, str); } catch {}
    finally { inInternalCall = false; }
    const fontMatch = /([\d.]+)\s*px/i.exec(ctx.font || '');
    const fontSize = fontMatch ? Number(fontMatch[1]) : 24;
    const rawW = metrics ? Math.max(metrics.width || 0, (metrics.actualBoundingBoxLeft || 0) + (metrics.actualBoundingBoxRight || 0)) : str.length * fontSize * 0.55;
    const w = maxWidth && maxWidth > 0 ? Math.min(rawW, maxWidth) : rawW;
    const ascent = metrics?.actualBoundingBoxAscent > 0 ? metrics.actualBoundingBoxAscent : fontSize * 0.85;
    const descent = metrics?.actualBoundingBoxDescent > 0 ? metrics.actualBoundingBoxDescent : fontSize * 0.25;
    let x0 = x;
    if (ctx.textAlign === 'center') x0 = x - w / 2;
    else if (ctx.textAlign === 'right' || ctx.textAlign === 'end') x0 = x - w;
    let y0 = y - ascent;
    let y1 = y + descent;
    if (ctx.textBaseline === 'top' || ctx.textBaseline === 'hanging') { y0 = y; y1 = y + fontSize; }
    else if (ctx.textBaseline === 'middle') { y0 = y - fontSize * 0.55; y1 = y + fontSize * 0.55; }
    else if (ctx.textBaseline === 'bottom' || ctx.textBaseline === 'ideographic') { y0 = y - fontSize; y1 = y; }
    return rectBBox(ctx, x0, y0, Math.max(8, w), Math.max(8, y1 - y0));
  }

  function handleTextCall(nativeFn, ctx, args) {
    if (!filterActive || inInternalCall || ctx.canvas !== filterCanvas) {
      if (blockAllText) return;
      return nativeFn.apply(ctx, args);
    }
    if (!blockAllText && !blockCaptions) {
      return nativeFn.apply(ctx, args);
    }
    const [text, x, y, maxWidth] = args;
    const str = String(text ?? '').trim();
    const cw = filterCanvas.width;
    const ch = filterCanvas.height;
    const tBox = computeTextBBox(ctx, str, x, y, maxWidth);
    const matchingBoxes = tBox
      ? savedRegions.filter(r => isTextInsideBox(tBox, r.rawBox) && r.area <= cw * ch * 0.45)
      : [];
    const stackIsCaption = CAPTION_STACK_RE.test(callStack());
    const insideCaptionBox = matchingBoxes.some(r => isCaptionGeometry(r.rawBox, cw, ch, true));
    const unboxedCaption = tBox ? isCaptionGeometry(tBox, cw, ch, false) : false;
    const isCaption = stackIsCaption || insideCaptionBox || unboxedCaption;

    if (blockAllText || (blockCaptions && isCaption)) {
      for (const r of matchingBoxes) r.remove = true;
      return;
    }
    return nativeFn.apply(ctx, args);
  }

  proto.beginPath = function () {
    if (filterActive && !inInternalCall && this.canvas === filterCanvas) pathBBox = null;
    return nativeBeginPath.call(this);
  };
  proto.moveTo = function (x, y) {
    if (filterActive && !inInternalCall && this.canvas === filterCanvas) addLocalPt(this, x, y);
    return nativeMoveTo.call(this, x, y);
  };
  proto.lineTo = function (x, y) {
    if (filterActive && !inInternalCall && this.canvas === filterCanvas) addLocalPt(this, x, y);
    return nativeLineTo.call(this, x, y);
  };
  proto.quadraticCurveTo = function (cpx, cpy, x, y) {
    if (filterActive && !inInternalCall && this.canvas === filterCanvas) { addLocalPt(this, cpx, cpy); addLocalPt(this, x, y); }
    return nativeQuad.call(this, cpx, cpy, x, y);
  };
  proto.bezierCurveTo = function (cp1x, cp1y, cp2x, cp2y, x, y) {
    if (filterActive && !inInternalCall && this.canvas === filterCanvas) { addLocalPt(this, cp1x, cp1y); addLocalPt(this, cp2x, cp2y); addLocalPt(this, x, y); }
    return nativeBezier.call(this, cp1x, cp1y, cp2x, cp2y, x, y);
  };
  proto.arc = function (x, y, r, ...rest) {
    if (filterActive && !inInternalCall && this.canvas === filterCanvas && r > 0) {
      const b = rectBBox(this, x - r, y - r, r * 2, r * 2);
      pathBBox = pathBBox ? expandBBox(expandBBox(pathBBox, b.x0, b.y0), b.x1, b.y1) : b;
    }
    return nativeArc.call(this, x, y, r, ...rest);
  };
  proto.arcTo = function (x1, y1, x2, y2, r) {
    if (filterActive && !inInternalCall && this.canvas === filterCanvas) { addLocalPt(this, x1, y1); addLocalPt(this, x2, y2); }
    return nativeArcTo.call(this, x1, y1, x2, y2, r);
  };
  proto.ellipse = function (x, y, rx, ry, ...rest) {
    if (filterActive && !inInternalCall && this.canvas === filterCanvas) {
      const rad = Math.max(Math.abs(rx || 0), Math.abs(ry || 0));
      const b = rectBBox(this, x - rad, y - rad, rad * 2, rad * 2);
      pathBBox = pathBBox ? expandBBox(expandBBox(pathBBox, b.x0, b.y0), b.x1, b.y1) : b;
    }
    return nativeEllipse.call(this, x, y, rx, ry, ...rest);
  };
  proto.rect = function (x, y, w, h) {
    if (filterActive && !inInternalCall && this.canvas === filterCanvas) {
      const b = rectBBox(this, x, y, w, h);
      pathBBox = pathBBox ? expandBBox(expandBBox(pathBBox, b.x0, b.y0), b.x1, b.y1) : b;
    }
    return nativeRect.call(this, x, y, w, h);
  };
  if (nativeRoundRect) {
    proto.roundRect = function (x, y, w, h, radii) {
      if (filterActive && !inInternalCall && this.canvas === filterCanvas) {
        const b = rectBBox(this, x, y, w, h);
        pathBBox = pathBBox ? expandBBox(expandBBox(pathBBox, b.x0, b.y0), b.x1, b.y1) : b;
      }
      return nativeRoundRect.call(this, x, y, w, h, radii);
    };
  }
  proto.fillRect = function (x, y, w, h) {
    if (filterActive && !inInternalCall && this.canvas === filterCanvas) {
      recordShapeBeforeDraw(this, rectBBox(this, x, y, w, h), false);
    }
    return nativeFillRect.call(this, x, y, w, h);
  };
  proto.strokeRect = function (x, y, w, h) {
    if (filterActive && !inInternalCall && this.canvas === filterCanvas) {
      recordShapeBeforeDraw(this, rectBBox(this, x, y, w, h), true);
    }
    return nativeStrokeRect.call(this, x, y, w, h);
  };
  proto.clearRect = function (x, y, w, h) {
    if (filterActive && !inInternalCall && this.canvas === filterCanvas) {
      const b = rectBBox(this, x, y, w, h);
      if (b && (b.x1 - b.x0) >= filterCanvas.width * 0.75 && (b.y1 - b.y0) >= filterCanvas.height * 0.75) {
        savedRegions = [];
      }
    }
    return nativeClearRect.call(this, x, y, w, h);
  };
  proto.drawImage = function (...args) {
    if (filterActive && !inInternalCall && this.canvas === filterCanvas) {
      let dx = args[1], dy = args[2], dw = args[3], dh = args[4];
      if (args.length >= 9) { dx = args[5]; dy = args[6]; dw = args[7]; dh = args[8]; }
      if (dw === undefined) { dw = args[0]?.width || 0; dh = args[0]?.height || 0; }
      const b = rectBBox(this, dx || 0, dy || 0, dw || 0, dh || 0);
      if (b && (b.x1 - b.x0) >= filterCanvas.width * 0.75 && (b.y1 - b.y0) >= filterCanvas.height * 0.75) {
        savedRegions = [];
      }
    }
    return nativeDrawImage.apply(this, args);
  };
  proto.fill = function (...args) {
    if (filterActive && !inInternalCall && this.canvas === filterCanvas && !(typeof Path2D !== 'undefined' && args[0] instanceof Path2D)) {
      recordShapeBeforeDraw(this, pathBBox, false);
    }
    return nativeFill.apply(this, args);
  };
  proto.stroke = function (...args) {
    if (filterActive && !inInternalCall && this.canvas === filterCanvas && !(typeof Path2D !== 'undefined' && args[0] instanceof Path2D)) {
      recordShapeBeforeDraw(this, pathBBox, true);
    }
    return nativeStroke.apply(this, args);
  };
  proto.fillText = function (...args) { return handleTextCall(nativeFillText, this, args); };
  proto.strokeText = function (...args) { return handleTextCall(nativeStrokeText, this, args); };
  if (nativeOffFill) {
    OffscreenCanvasRenderingContext2D.prototype.fillText = function (...args) {
      if (blockAllText || (blockCaptions && CAPTION_STACK_RE.test(callStack()))) return;
      return nativeOffFill.apply(this, args);
    };
  }
  if (nativeOffStroke) {
    OffscreenCanvasRenderingContext2D.prototype.strokeText = function (...args) {
      if (blockAllText || (blockCaptions && CAPTION_STACK_RE.test(callStack()))) return;
      return nativeOffStroke.apply(this, args);
    };
  }

  function beginFrameFilter(stage) {
    filterCanvas = stage;
    filterActive = true;
    pathBBox = null;
    savedRegions = [];
    regionSeq = 0;
  }

  function endFrameFilter(stage) {
    filterActive = false;
    if (!stage) return;
    const toRestore = savedRegions.filter(r => r.remove).sort((a, b) => a.seq - b.seq);
    if (!toRestore.length) return;
    const ctx = stage.getContext('2d');
    if (!ctx) return;
    const applied = [];
    inInternalCall = true;
    try {
      for (const r of toRestore) {
        const covered = applied.some(prev =>
          r.px0 >= prev.px0 && r.py0 >= prev.py0 &&
          r.px0 + r.pw <= prev.px0 + prev.pw &&
          r.py0 + r.ph <= prev.py0 + prev.ph
        );
        if (covered) continue;
        nativePutImageData.call(ctx, r.savedPixels, r.px0, r.py0);
        applied.push(r);
      }
    } catch {}
    finally { inInternalCall = false; }
    savedRegions = [];
  }

  const requestFrame = window.requestAnimationFrame.bind(window);
  const cancelFrame = window.cancelAnimationFrame.bind(window);
  const nativeSetTimeout = window.setTimeout.bind(window);
  const nativeClearTimeout = window.clearTimeout.bind(window);
  const pendingFrames = new Map();
  const pendingTimers = new Map();
  let nextFrameId = 1;
  let nextTimerId = 100000;
  let stepped = false;
  let virtualMs = 0;

  window.requestAnimationFrame = cb => {
    const id = nextFrameId++;
    const nativeId = stepped ? undefined : requestFrame(ts => { pendingFrames.delete(id); cb(ts); });
    pendingFrames.set(id, { cb, nativeId });
    return id;
  };
  window.cancelAnimationFrame = id => {
    const f = pendingFrames.get(id);
    if (f?.nativeId !== undefined) cancelFrame(f.nativeId);
    pendingFrames.delete(id);
  };
  window.setTimeout = (cb, delay = 0, ...args) => {
    if (!stepped) return nativeSetTimeout(cb, delay, ...args);
    if (typeof cb !== 'function') return 0;
    const id = nextTimerId++;
    pendingTimers.set(id, { cb, args, nextAt: virtualMs + Math.max(0, Number(delay) || 0) });
    return id;
  };
  window.clearTimeout = id => {
    if (pendingTimers.delete(id)) return;
    nativeClearTimeout(id);
  };

  function makeClock(fps = 30) {
    stepped = true;
    for (const { nativeId } of pendingFrames.values()) if (nativeId !== undefined) cancelFrame(nativeId);
    const clock = performance.now.bind(performance);
    const wall = Date.now;
    const begin = clock();
    const wallBegin = wall();
    let next = 0;
    virtualMs = 0;
    return time => {
      const end = Math.round(time * fps);
      try {
        while (next <= end && (pendingFrames.size || pendingTimers.size)) {
          const offset = next++ * 1000 / fps;
          virtualMs = offset;
          performance.now = () => begin + offset;
          Date.now = () => wallBegin + Math.round(offset);
          for (const [id, t] of [...pendingTimers.entries()]) {
            if (!pendingTimers.has(id) || t.nextAt > offset) continue;
            pendingTimers.delete(id);
            try { t.cb(...t.args); } catch {}
          }
          for (const id of [...pendingFrames.keys()]) {
            const p = pendingFrames.get(id);
            if (!p) continue;
            pendingFrames.delete(id);
            p.cb(begin + offset);
          }
          if (!pendingFrames.size && pendingTimers.size) {
            const earliest = Math.min(...Array.from(pendingTimers.values(), t => t.nextAt));
            if (earliest > time * 1000) break;
          }
        }
      } finally {
        performance.now = clock;
        Date.now = wall;
      }
    };
  }

  function applyVisibilityStyles() {
    let styleEl = document.getElementById('__thumb_studio_filter__');
    if (!styleEl) {
      styleEl = document.createElement('style');
      styleEl.id = '__thumb_studio_filter__';
      document.head.append(styleEl);
    }
    const rules = [];
    if (blockCaptions) {
      rules.push(
        '.caption,.captions,.subtitle,.subtitles,.srt,.sub-box,.subbox,.sub,.subs,.cap,.caps,.lyric,.lyrics,.karaoke,' +
        '[class*="caption" i],[id*="caption" i],[class*="subtitle" i],[id*="subtitle" i],' +
        '[class*="sub-box" i],[class*="subbox" i],[class*="karaoke" i],[class*="lyric" i],' +
        '[data-caption],[data-subtitle]{display:none!important;opacity:0!important;visibility:hidden!important;}'
      );
    }
    if (blockAllText) {
      rules.push(
        'body,body *,svg text,svg tspan{color:transparent!important;-webkit-text-fill-color:transparent!important;' +
        'text-shadow:none!important;}svg text,svg tspan{fill:transparent!important;stroke:transparent!important;opacity:0!important;}' +
        '.badge,.pill,.label,.tag,.chip,.watermark,.credit,.kicker,.title-box,.caption,.subtitle,.sub-box,.hud-text,' +
        '[class*="badge" i],[class*="pill" i],[class*="caption" i],[class*="subtitle" i],[class*="watermark" i],' +
        '[class*="label" i],[class*="chip" i],[class*="kicker" i]{display:none!important;opacity:0!important;visibility:hidden!important;}'
      );
    }
    styleEl.textContent = rules.join('\n');
  }

  const origDrawHooks = {};
  const CAPTION_FLAGS = ['captionsEnabled', 'showCaptions', 'captions', 'enableCaptions', 'subtitlesEnabled', 'showSubtitles', 'burnCaptions'];
  function applyFlagObject(key, obj) {
    try {
      if (!obj || typeof obj !== 'object') return;
      for (const flag of CAPTION_FLAGS) {
        if (flag in obj && typeof obj[flag] === 'boolean') {
          const hk = key + '.' + flag;
          if (origDrawHooks[hk] === undefined) origDrawHooks[hk] = obj[flag];
          obj[flag] = blockCaptions ? false : origDrawHooks[hk];
        }
      }
    } catch {}
  }

  function applyCaptionHooks() {
    applyFlagObject('window', window);
    try { if (typeof state === 'object') applyFlagObject('state', state); } catch {}
    try { if (typeof appState === 'object') applyFlagObject('appState', appState); } catch {}
    try { if (typeof config === 'object') applyFlagObject('config', config); } catch {}
    try { if (typeof settings === 'object') applyFlagObject('settings', settings); } catch {}
    try { if (typeof options === 'object') applyFlagObject('options', options); } catch {}
    try {
      if (typeof modeStores === 'object' && modeStores) {
        applyFlagObject('modeStores.long', modeStores.long);
        applyFlagObject('modeStores.shorts', modeStores.shorts);
      }
    } catch {}
    // Toggle any DOM caption/subtitle checkboxes if the HTML reads them directly.
    for (const el of document.querySelectorAll('input[type="checkbox"][id*="caption" i], input[type="checkbox"][id*="subtitle" i], input[type="checkbox"][name*="caption" i], input[type="checkbox"][name*="subtitle" i]')) {
      try {
        const key = '__cb_' + (el.id || el.name);
        if (origDrawHooks[key] === undefined) origDrawHooks[key] = el.checked;
        const desired = blockCaptions ? false : origDrawHooks[key];
        if (el.checked !== desired) {
          el.checked = desired;
          el.dispatchEvent(new Event('change', { bubbles: true }));
        }
      } catch {}
    }
    const fnNames = [
      'drawCaptions', 'drawCaption', 'drawCaptionBar', 'drawCaptionBox',
      'drawSynchronizedCaptions', 'renderCaptions', 'renderCaption',
      'drawSubtitle', 'drawSubtitles', 'renderSubtitle', 'renderSubtitles',
      'drawKaraoke', 'drawLyrics', 'drawLyric'
    ];
    for (const fnName of fnNames) {
      try {
        if (typeof window[fnName] === 'function' && !origDrawHooks[fnName]) {
          origDrawHooks[fnName] = window[fnName];
        }
        if (origDrawHooks[fnName]) {
          window[fnName] = blockCaptions ? () => {} : origDrawHooks[fnName];
        }
      } catch {}
    }
    for (const lex of [
      () => {
        if (typeof drawCaptions === 'function') {
          if (!origDrawHooks._lexDrawCaptions) origDrawHooks._lexDrawCaptions = drawCaptions;
          drawCaptions = blockCaptions ? () => {} : origDrawHooks._lexDrawCaptions;
        }
      },
      () => {
        if (typeof drawCaption === 'function') {
          if (!origDrawHooks._lexDrawCaption) origDrawHooks._lexDrawCaption = drawCaption;
          drawCaption = blockCaptions ? () => {} : origDrawHooks._lexDrawCaption;
        }
      },
      () => {
        if (typeof drawSynchronizedCaptions === 'function') {
          if (!origDrawHooks._lexDrawSync) origDrawHooks._lexDrawSync = drawSynchronizedCaptions;
          drawSynchronizedCaptions = blockCaptions ? () => {} : origDrawHooks._lexDrawSync;
        }
      },
      () => {
        if (typeof renderCaptions === 'function') {
          if (!origDrawHooks._lexRenderCaptions) origDrawHooks._lexRenderCaptions = renderCaptions;
          renderCaptions = blockCaptions ? () => {} : origDrawHooks._lexRenderCaptions;
        }
      },
      () => {
        if (typeof drawSubtitles === 'function') {
          if (!origDrawHooks._lexDrawSubtitles) origDrawHooks._lexDrawSubtitles = drawSubtitles;
          drawSubtitles = blockCaptions ? () => {} : origDrawHooks._lexDrawSubtitles;
        }
      }
    ]) {
      try { lex(); } catch {}
    }
  }

  function getCanvasContextInfo() {
    const canvases = Array.from(document.querySelectorAll('canvas'));
    const stage = canvases.find(c => c.matches('#docCanvas, #stage, [data-export-video]')) || canvases[0];
    if (!stage || !(stage.width > 0 && stage.height > 0)) return null;
    const exports = window.videoExport;
    const contracts = Array.isArray(exports) ? exports : [exports];
    const target = contracts.find(c => c && (
      c.canvas === stage ||
      (stage.id && typeof c.canvas === 'string' && c.canvas.replace(/^#/, '') === stage.id) ||
      (contracts.length === 1 && canvases.length === 1 && !c.canvas)
    ));
    let selectedStore = null;
    if (stage.id === 'docCanvas' && typeof modeStores !== 'undefined' && modeStores) {
      selectedStore = modeStores.long?.scenes?.length ? modeStores.long : (modeStores.shorts?.scenes?.length ? modeStores.shorts : null);
      if (selectedStore && typeof switchTab === 'function') {
        try { switchTab(selectedStore === modeStores.long ? 'long' : 'shorts'); } catch {}
      }
    }
    const studioState = typeof state === 'undefined' ? undefined : state;
    const duration = Number(selectedStore?.totalDuration) ||
      Number(stage.dataset?.duration) ||
      Number(stage.dataset?.durationMs) / 1000 ||
      Number(target?.duration ?? target?.durationSeconds) ||
      Number(target?.durationMs) / 1000 ||
      Number(studioState?.totalDuration) ||
      (typeof TOTAL_DURATION === 'undefined' ? 0 : Number(TOTAL_DURATION)) ||
      (typeof DURATION_SECONDS === 'undefined' ? 0 : Number(DURATION_SECONDS)) ||
      (typeof DURATION === 'undefined' ? 0 : Number(DURATION)) ||
      (typeof totalDuration === 'undefined' ? 0 : Number(totalDuration)) ||
      (typeof durationSeconds === 'undefined' ? 0 : Number(durationSeconds)) ||
      (typeof duration === 'undefined' || typeof duration !== 'number' ? 0 : duration);
    const declared = stage.dataset?.drawFrame;
    const globalDraw = [
      typeof drawFrame === 'undefined' ? undefined : drawFrame,
      typeof renderFrame === 'undefined' ? undefined : renderFrame,
      typeof renderAt === 'undefined' ? undefined : renderAt,
      typeof seekTo === 'undefined' ? undefined : seekTo
    ].find(fn => typeof fn === 'function');
    const draw = declared ? window[declared] : (target?.renderFrame || target?.drawFrame || target?.renderAt || target?.seek || globalDraw);
    const unit = stage.dataset?.timeUnit ?? target?.timeUnit;
    const renderFn = typeof draw === 'function'
      ? time => draw.call(target ?? window, unit === 'ms' ? time * 1000 : unit === 'frames' ? Math.round(time * (target?.fps || 30)) : time)
      : null;
    if (!renderFn && !pendingFrames.size) return null;
    return { stage, renderFn, duration: Number.isFinite(duration) && duration > 0 ? duration : 0 };
  }

  function detectDomDuration() {
    const declared = Number(document.body?.dataset?.duration) ||
      Number(document.documentElement?.dataset?.duration) ||
      Number(document.body?.dataset?.durationMs) / 1000 ||
      (typeof TOTAL_DURATION === 'undefined' ? 0 : Number(TOTAL_DURATION)) ||
      (typeof DURATION_SECONDS === 'undefined' ? 0 : Number(DURATION_SECONDS)) ||
      (typeof DURATION === 'undefined' ? 0 : Number(DURATION)) ||
      (typeof totalDuration === 'undefined' ? 0 : Number(totalDuration)) ||
      (typeof durationSeconds === 'undefined' ? 0 : Number(durationSeconds)) ||
      (typeof duration === 'undefined' || typeof duration !== 'number' ? 0 : duration);
    if (Number.isFinite(declared) && declared > 0 && declared <= 3600) return declared;
    try {
      let maxMs = 0;
      for (const anim of document.getAnimations?.({ subtree: true }) || []) {
        const end = anim.effect?.getComputedTiming?.().endTime;
        if (Number.isFinite(end) && end > maxMs) maxMs = end;
      }
      if (maxMs >= 100 && maxMs <= 3600000) return Math.round(maxMs / 100) / 10;
    } catch {}
    return 0;
  }

  const animatedProps = [
    'transform', 'transform-origin', 'opacity', 'filter', 'clip-path', 'background-color', 'background-image',
    'color', 'border-color', 'border-radius', 'box-shadow', 'text-shadow', 'width', 'height', 'left', 'top',
    'right', 'bottom', 'rotate', 'scale', 'translate', 'visibility', 'stroke-dashoffset', 'fill', 'stroke'
  ];

  async function rasterizeDom(time, width, height, clock) {
    clock(time);
    const ms = time * 1000;
    const animatedNodes = new Set();
    try {
      for (const anim of document.getAnimations({ subtree: true })) {
        try {
          anim.pause();
          anim.currentTime = ms;
          if (anim.effect?.target instanceof Element) animatedNodes.add(anim.effect.target);
        } catch {}
      }
    } catch {}
    for (const svg of document.querySelectorAll('svg')) {
      try { svg.pauseAnimations?.(); svg.setCurrentTime?.(time); } catch {}
    }
    const clone = document.body.cloneNode(true);
    const liveList = Array.from(document.body.querySelectorAll('*'));
    const copyList = Array.from(clone.querySelectorAll('*'));
    const limit = Math.min(liveList.length, copyList.length);
    for (let i = 0; i < limit; i++) {
      const live = liveList[i];
      const copy = copyList[i];
      if (copy.tagName === 'SCRIPT' || copy.tagName === 'IFRAME' || copy.tagName === 'NOSCRIPT') {
        copy.remove();
        continue;
      }
      if (live instanceof HTMLCanvasElement) {
        try {
          const img = document.createElement('img');
          img.src = live.toDataURL('image/png');
          img.style.width = (live.clientWidth || live.width) + 'px';
          img.style.height = (live.clientHeight || live.height) + 'px';
          copy.replaceWith(img);
        } catch {}
        continue;
      }
      if (animatedNodes.has(live)) {
        const comp = getComputedStyle(live);
        for (const prop of animatedProps) {
          const v = comp.getPropertyValue(prop);
          if (v) copy.style.setProperty(prop, v);
        }
        copy.style.setProperty('animation', 'none');
        copy.style.setProperty('transition', 'none');
      }
      if (blockAllText) {
        const hasDirectText = Array.from(live.childNodes).some(n => n.nodeType === 3 && n.textContent.trim().length > 0);
        if (hasDirectText) {
          const rect = live.getBoundingClientRect();
          const area = rect.width * rect.height;
          if (area > 0 && area < width * height * 0.48) {
            copy.style.setProperty('background', 'transparent', 'important');
            copy.style.setProperty('background-color', 'transparent', 'important');
            copy.style.setProperty('background-image', 'none', 'important');
            copy.style.setProperty('border-color', 'transparent', 'important');
            copy.style.setProperty('box-shadow', 'none', 'important');
            copy.style.setProperty('backdrop-filter', 'none', 'important');
          }
        }
      }
    }
    const css = [];
    for (const sheet of document.styleSheets) {
      try {
        for (const rule of sheet.cssRules) css.push(rule.cssText);
      } catch {}
    }
    clone.setAttribute('xmlns', 'http://www.w3.org/1999/xhtml');
    clone.style.margin = '0';
    clone.style.width = width + 'px';
    clone.style.height = height + 'px';
    clone.style.overflow = 'hidden';
    const bodyBg = getComputedStyle(document.body).backgroundColor;
    const htmlBg = getComputedStyle(document.documentElement).backgroundColor;
    if (bodyBg && bodyBg !== 'rgba(0, 0, 0, 0)') clone.style.backgroundColor = bodyBg;
    else if (htmlBg && htmlBg !== 'rgba(0, 0, 0, 0)') clone.style.backgroundColor = htmlBg;
    const serializer = new XMLSerializer();
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="' + width + '" height="' + height + '">' +
      '<style><![CDATA[' + css.join('\n').replace(/\]\]>/g, ']]]]><![CDATA[>') + ']]></style>' +
      '<foreignObject x="0" y="0" width="100%" height="100%">' + serializer.serializeToString(clone) + '</foreignObject></svg>';
    const img = new Image();
    await new Promise((resolve, reject) => {
      img.onload = resolve;
      img.onerror = () => reject(new Error('Could not rasterize HTML frame.'));
      img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
    });
    const out = document.createElement('canvas');
    out.width = width;
    out.height = height;
    const ctx = out.getContext('2d', { alpha: false });
    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, width, height);
    ctx.drawImage(img, 0, 0, width, height);
    return out.toDataURL('image/jpeg', 0.9);
  }

  function connect({ source, data, ports }) {
    if (source !== parent || data !== 'thumb-studio' || !ports[0]) return;
    window.removeEventListener('message', connect);
    const port = ports[0];
    let info = null;
    let clock = null;
    let captureCanvas = null;

    port.onmessage = async ({ data: msg }) => {
      try {
        if (msg.type === 'init') {
          await document.fonts.ready;
          info = getCanvasContextInfo();
          const duration = info?.duration || detectDomDuration() || 0;
          const width = info ? info.stage.width : 1280;
          const height = info ? info.stage.height : 720;
          clock = makeClock(30);
          port.postMessage({ mode: info ? 'canvas' : 'dom', duration, width, height });
        } else if (msg.type === 'frame') {
          blockCaptions = Boolean(msg.captionsOff);
          blockAllText = Boolean(msg.otherTextOff);
          applyVisibilityStyles();
          applyCaptionHooks();
          if (info) {
            beginFrameFilter(info.stage);
            try {
              if (info.renderFn) await info.renderFn(msg.time);
              else clock(msg.time);
            } finally {
              endFrameFilter(info.stage);
            }
            const scale = Math.min(1, 1280 / Math.max(info.stage.width, info.stage.height));
            const outW = Math.max(1, Math.round(info.stage.width * scale));
            const outH = Math.max(1, Math.round(info.stage.height * scale));
            if (!captureCanvas || captureCanvas.width !== outW || captureCanvas.height !== outH) {
              captureCanvas = document.createElement('canvas');
              captureCanvas.width = outW;
              captureCanvas.height = outH;
            }
            const ctx = captureCanvas.getContext('2d', { alpha: false });
            ctx.fillStyle = '#000';
            ctx.fillRect(0, 0, outW, outH);
            ctx.drawImage(info.stage, 0, 0, outW, outH);
            port.postMessage({ image: captureCanvas.toDataURL('image/jpeg', 0.9), width: outW, height: outH });
          } else {
            const w = msg.width || 1280;
            const h = msg.height || 720;
            const image = await rasterizeDom(msg.time, w, h, clock);
            port.postMessage({ image, width: w, height: h });
          }
        }
      } catch (error) {
        port.postMessage({ error: error.message || String(error) });
      }
    };
    port.postMessage({ ready: true });
  }
  window.addEventListener('message', connect);
}

function dataUrlToBlob(dataUrl) {
  const [header, b64] = dataUrl.split(',');
  const mime = /data:([^;]+)/.exec(header)?.[1] || 'image/jpeg';
  const raw = atob(b64);
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
  return new Blob([bytes], { type: mime });
}

export async function extractHtmlThumbnails(html, {
  intervalSec = 10,
  maxFrames = 60,
  times: customTimes,
  captionsOff = true,
  otherTextOff = false,
  onMeta = () => {},
  onFrame = () => {},
  signal
} = {}) {
  const iframe = document.createElement('iframe');
  iframe.setAttribute('aria-hidden', 'true');
  iframe.tabIndex = -1;
  iframe.style.cssText = 'position:fixed;top:0;left:0;width:1280px;height:720px;transform:scale(.002);transform-origin:top left;opacity:.01;pointer-events:none;border:0';
  iframe.sandbox = 'allow-scripts';
  const policy = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; media-src data: blob:; connect-src blob:; font-src data:; form-action 'none'; base-uri 'none'";
  const bridge = '<script>(' + thumbnailBridge.toString() + ')();</script>';
  iframe.srcdoc = '<!doctype html><meta http-equiv="Content-Security-Policy" content="' + policy + '">' +
    bridge + html.replace(/^[\uFEFF\s]*<!doctype html[^>]*>/i, '');

  const channel = new MessageChannel();
  const send = (payload, timeoutMs = 15000) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Thumbnail frame extraction timed out.')), timeoutMs);
    channel.port1.onmessage = ({ data }) => {
      clearTimeout(timer);
      if (data?.error) reject(new Error(data.error));
      else resolve(data);
    };
    channel.port1.onmessageerror = () => {
      clearTimeout(timer);
      reject(new Error('Unreadable thumbnail frame message.'));
    };
    if (payload) channel.port1.postMessage(payload);
  });

  try {
    const readyPromise = send(null, 20000);
    await new Promise(resolve => {
      iframe.addEventListener('load', () => {
        iframe.contentWindow.postMessage('thumb-studio', '*', [channel.port2]);
        resolve();
      }, { once: true });
      document.body.append(iframe);
    });
    await readyPromise;
    signal?.throwIfAborted();
    const meta = await send({ type: 'init' }, 20000);
    const effectiveDuration = meta.duration > 0 ? meta.duration : 30;
    const times = Array.isArray(customTimes) && customTimes.length
      ? customTimes
      : frameTimes(effectiveDuration, intervalSec, maxFrames);
    onMeta({ mode: meta.mode, duration: meta.duration, effectiveDuration, count: times.length, width: meta.width, height: meta.height });

    const out = [];
    for (let i = 0; i < times.length; i++) {
      signal?.throwIfAborted();
      const res = await send({
        type: 'frame',
        time: times[i],
        captionsOff,
        otherTextOff,
        width: meta.width,
        height: meta.height
      }, 20000);
      const blob = dataUrlToBlob(res.image);
      const url = URL.createObjectURL(blob);
      const frame = { time: times[i], label: formatTimestamp(times[i]), blob, url, width: res.width, height: res.height, index: i, total: times.length };
      out.push(frame);
      onFrame(frame);
    }
    return out;
  } finally {
    try { channel.port1.close(); } catch {}
    iframe.remove();
  }
}

export async function extractVideoThumbnails(mp4Blob, {
  intervalSec = 10,
  maxFrames = 60,
  onMeta = () => {},
  onFrame = () => {},
  signal
} = {}) {
  const objectUrl = URL.createObjectURL(mp4Blob);
  const video = document.createElement('video');
  video.muted = true;
  video.playsInline = true;
  video.preload = 'auto';
  try {
    await new Promise((resolve, reject) => {
      video.onloadedmetadata = resolve;
      video.onerror = () => reject(new Error('Could not decode MP4 frames.'));
      video.src = objectUrl;
    });
    const duration = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : 1;
    const times = frameTimes(duration, intervalSec, maxFrames);
    const scale = Math.min(1, 1280 / Math.max(video.videoWidth || 1280, video.videoHeight || 720));
    const width = Math.max(1, Math.round((video.videoWidth || 1280) * scale));
    const height = Math.max(1, Math.round((video.videoHeight || 720) * scale));
    onMeta({ mode: 'video', duration, effectiveDuration: duration, count: times.length, width, height });

    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d', { alpha: false });
    const out = [];
    for (let i = 0; i < times.length; i++) {
      signal?.throwIfAborted();
      const targetTime = Math.min(times[i], Math.max(0, duration - 0.05));
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Video seek timed out at ' + formatTimestamp(targetTime))), 10000);
        const onSeek = () => { clearTimeout(timer); resolve(); };
        const onErr = () => { clearTimeout(timer); reject(new Error('Video seek error.')); };
        video.addEventListener('seeked', onSeek, { once: true });
        video.addEventListener('error', onErr, { once: true });
        video.currentTime = targetTime;
      });
      ctx.drawImage(video, 0, 0, width, height);
      const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', 0.9));
      if (!blob) continue;
      const url = URL.createObjectURL(blob);
      const frame = { time: times[i], label: formatTimestamp(times[i]), blob, url, width, height, index: i, total: times.length };
      out.push(frame);
      onFrame(frame);
    }
    return out;
  } finally {
    video.removeAttribute('src');
    video.load();
    URL.revokeObjectURL(objectUrl);
  }
}

// Converts any thumbnail image blob to a crisp YouTube-ready JPG (<= 2 MiB).
export async function toYoutubeJpeg(blob, maxBytes = 2 * 1024 * 1024) {
  if (blob.type === 'image/jpeg' && blob.size <= maxBytes) return blob;
  const url = URL.createObjectURL(blob);
  const img = new Image();
  try {
    await new Promise((resolve, reject) => {
      img.onload = resolve;
      img.onerror = () => reject(new Error('Could not encode thumbnail image.'));
      img.src = url;
    });
    const canvas = document.createElement('canvas');
    canvas.width = img.naturalWidth || 1280;
    canvas.height = img.naturalHeight || 720;
    canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
    for (const q of [0.9, 0.82, 0.72, 0.62]) {
      const out = await new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', q));
      if (out && out.size <= maxBytes) return out;
    }
    return await new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', 0.55));
  } finally { URL.revokeObjectURL(url); }
}

// Interactive zoom, pan, swipe-nav & live text/caption toggle image lightbox.
export function createImageLightbox(dialogEl) {
  const img = dialogEl.querySelector('#yt-lightbox-img');
  const stage = dialogEl.querySelector('#yt-lightbox-stage');
  const titleEl = dialogEl.querySelector('#yt-lightbox-title');
  const counterEl = dialogEl.querySelector('#yt-lightbox-counter');
  const zoomLabel = dialogEl.querySelector('#yt-lightbox-zoom');
  const useBtn = dialogEl.querySelector('#yt-lightbox-use');
  const dlBtn = dialogEl.querySelector('#yt-lightbox-download');
  const closeBtn = dialogEl.querySelector('#yt-lightbox-close');
  const inBtn = dialogEl.querySelector('#yt-zoom-in');
  const outBtn = dialogEl.querySelector('#yt-zoom-out');
  const resetBtn = dialogEl.querySelector('#yt-zoom-reset');
  const prevBtn = dialogEl.querySelector('#yt-lightbox-prev');
  const nextBtn = dialogEl.querySelector('#yt-lightbox-next');
  const capBtn = dialogEl.querySelector('#yt-lightbox-toggle-captions');
  const textBtn = dialogEl.querySelector('#yt-lightbox-toggle-text');
  const loadingEl = dialogEl.querySelector('#yt-lightbox-loading');

  let scale = 1;
  let tx = 0;
  let ty = 0;
  let onUseCallback = null;
  let onDownloadCallback = null;
  let onPrevCallback = null;
  let onNextCallback = null;
  let onToggleCaptionsCallback = null;
  let onToggleTextCallback = null;
  let dragging = false;
  let swiping = false;
  let swipeLocked = false;
  let swipeStartX = 0;
  let swipeStartY = 0;
  let swipeDx = 0;
  let lastX = 0;
  let lastY = 0;
  let pinchDist = 0;
  let lastTapAt = 0;

  function apply() {
    scale = Math.min(5, Math.max(1, scale));
    if (scale === 1) { tx = 0; ty = 0; }
    img.classList.toggle('dragging', dragging || swipeLocked);
    img.style.transform = 'translate(' + tx + 'px,' + ty + 'px) scale(' + scale + ')';
    zoomLabel.textContent = Math.round(scale * 100) + '%';
    stage.style.cursor = scale > 1 ? (dragging ? 'grabbing' : 'grab') : 'zoom-in';
  }

  function reset() {
    scale = 1;
    tx = 0;
    ty = 0;
    swiping = false;
    swipeLocked = false;
    swipeDx = 0;
    dragging = false;
    apply();
  }

  function setToggleButtons(filterState) {
    if (!capBtn || !textBtn) return;
    if (!filterState) {
      capBtn.hidden = true;
      textBtn.hidden = true;
      return;
    }
    const captionsVisible = !filterState.captionsOff;
    const textVisible = !filterState.otherTextOff;
    capBtn.hidden = false;
    textBtn.hidden = false;
    capBtn.setAttribute('aria-pressed', String(captionsVisible));
    capBtn.textContent = captionsVisible ? 'Captions: On' : 'Captions: Off';
    textBtn.setAttribute('aria-pressed', String(textVisible));
    textBtn.textContent = textVisible ? 'Text: On' : 'Text: Off';
  }

  function applyContent(opts, isUpdate = false) {
    if (opts.src !== undefined) img.src = opts.src;
    if (opts.title !== undefined) titleEl.textContent = opts.title;
    if (counterEl) {
      if (opts.counter) { counterEl.textContent = opts.counter; counterEl.hidden = false; }
      else if (!isUpdate || opts.counter === null) counterEl.hidden = true;
    }
    if ('onUse' in opts || !isUpdate) onUseCallback = opts.onUse || null;
    if ('onDownload' in opts || !isUpdate) onDownloadCallback = opts.onDownload || null;
    if ('onPrev' in opts || !isUpdate) onPrevCallback = opts.onPrev || null;
    if ('onNext' in opts || !isUpdate) onNextCallback = opts.onNext || null;
    if ('onToggleCaptions' in opts || !isUpdate) onToggleCaptionsCallback = opts.onToggleCaptions || null;
    if ('onToggleText' in opts || !isUpdate) onToggleTextCallback = opts.onToggleText || null;

    useBtn.hidden = !onUseCallback;
    if (dlBtn) dlBtn.hidden = !onDownloadCallback;

    if ('hasPrev' in opts || !isUpdate) {
      if (prevBtn) prevBtn.disabled = !opts.hasPrev;
    }
    if ('hasNext' in opts || !isUpdate) {
      if (nextBtn) nextBtn.disabled = !opts.hasNext;
    }
    if ('hasPrev' in opts || 'hasNext' in opts || 'onPrev' in opts || 'onNext' in opts || !isUpdate) {
      const showNav = Boolean(
        (prevBtn && !prevBtn.disabled) || (nextBtn && !nextBtn.disabled) || onPrevCallback || onNextCallback
      );
      if (prevBtn) prevBtn.hidden = !showNav;
      if (nextBtn) nextBtn.hidden = !showNav;
    }
    if ('filterState' in opts || !isUpdate) setToggleButtons(opts.filterState || null);
    if (!isUpdate || opts.resetZoom) reset();
  }

  function finishSwipe() {
    if (!swiping && !swipeLocked) return;
    const dx = swipeDx;
    const locked = swipeLocked;
    swiping = false;
    swipeLocked = false;
    swipeDx = 0;
    img.classList.remove('dragging');
    if (locked && dx <= -50 && onNextCallback && nextBtn && !nextBtn.disabled) {
      onNextCallback();
      return;
    }
    if (locked && dx >= 50 && onPrevCallback && prevBtn && !prevBtn.disabled) {
      onPrevCallback();
      return;
    }
    img.style.transform = 'translate(' + tx + 'px,' + ty + 'px) scale(' + scale + ')';
  }

  inBtn.onclick = () => { scale += 0.5; apply(); };
  outBtn.onclick = () => { scale -= 0.5; apply(); };
  resetBtn.onclick = reset;
  closeBtn.onclick = () => dialogEl.close();
  if (prevBtn) prevBtn.onclick = e => { e.stopPropagation(); if (onPrevCallback && !prevBtn.disabled) onPrevCallback(); };
  if (nextBtn) nextBtn.onclick = e => { e.stopPropagation(); if (onNextCallback && !nextBtn.disabled) onNextCallback(); };
  if (capBtn) capBtn.onclick = () => { if (onToggleCaptionsCallback) onToggleCaptionsCallback(); };
  if (textBtn) textBtn.onclick = () => { if (onToggleTextCallback) onToggleTextCallback(); };
  useBtn.onclick = () => {
    if (onUseCallback) onUseCallback();
    dialogEl.close();
  };
  if (dlBtn) {
    dlBtn.onclick = () => {
      if (onDownloadCallback) onDownloadCallback();
    };
  }
  dialogEl.addEventListener('click', e => {
    if (e.target === dialogEl) dialogEl.close();
  });
  dialogEl.addEventListener('keydown', e => {
    if (e.key === 'ArrowLeft' && prevBtn && !prevBtn.hidden && !prevBtn.disabled && onPrevCallback) {
      e.preventDefault();
      onPrevCallback();
    } else if (e.key === 'ArrowRight' && nextBtn && !nextBtn.hidden && !nextBtn.disabled && onNextCallback) {
      e.preventDefault();
      onNextCallback();
    }
  });

  stage.addEventListener('wheel', e => {
    e.preventDefault();
    scale += e.deltaY < 0 ? 0.35 : -0.35;
    apply();
  }, { passive: false });

  stage.addEventListener('dblclick', e => {
    if (e.target.closest?.('button')) return;
    if (scale > 1.2) reset();
    else { scale = 2.5; apply(); }
  });

  stage.addEventListener('pointerdown', e => {
    if (e.pointerType === 'touch' || e.target.closest?.('button')) return;
    if (scale > 1) {
      dragging = true;
      lastX = e.clientX;
      lastY = e.clientY;
      stage.setPointerCapture(e.pointerId);
      apply();
    } else if (onPrevCallback || onNextCallback) {
      swiping = true;
      swipeLocked = false;
      swipeStartX = e.clientX;
      swipeStartY = e.clientY;
      swipeDx = 0;
      stage.setPointerCapture(e.pointerId);
    }
  });
  stage.addEventListener('pointermove', e => {
    if (dragging) {
      tx += e.clientX - lastX;
      ty += e.clientY - lastY;
      lastX = e.clientX;
      lastY = e.clientY;
      apply();
      return;
    }
    if (swiping && scale === 1) {
      const dx = e.clientX - swipeStartX;
      const dy = e.clientY - swipeStartY;
      if (!swipeLocked && Math.abs(dx) > 10 && Math.abs(dx) > Math.abs(dy) * 1.25) {
        swipeLocked = true;
        img.classList.add('dragging');
      }
      if (swipeLocked) {
        swipeDx = dx;
        img.style.transform = 'translate(' + Math.round(dx * 0.45) + 'px, 0px) scale(1)';
      }
    }
  });
  const endPointer = () => {
    if (dragging) { dragging = false; apply(); }
    finishSwipe();
  };
  stage.addEventListener('pointerup', endPointer);
  stage.addEventListener('pointercancel', endPointer);

  stage.addEventListener('touchstart', e => {
    if (e.target.closest?.('button')) return;
    if (e.touches.length === 2) {
      swiping = false;
      swipeLocked = false;
      const dx = e.touches[0].clientX - e.touches[1].clientX;
      const dy = e.touches[0].clientY - e.touches[1].clientY;
      pinchDist = Math.hypot(dx, dy);
    } else if (e.touches.length === 1) {
      const now = Date.now();
      if (now - lastTapAt < 280) {
        if (scale > 1.2) reset();
        else { scale = 2.5; apply(); }
        lastTapAt = 0;
        return;
      }
      lastTapAt = now;
      lastX = e.touches[0].clientX;
      lastY = e.touches[0].clientY;
      if (scale > 1) {
        dragging = true;
        swiping = false;
      } else if (onPrevCallback || onNextCallback) {
        dragging = false;
        swiping = true;
        swipeLocked = false;
        swipeStartX = e.touches[0].clientX;
        swipeStartY = e.touches[0].clientY;
        swipeDx = 0;
      }
    }
  }, { passive: true });
  stage.addEventListener('touchmove', e => {
    if (e.touches.length === 2 && pinchDist > 0) {
      e.preventDefault();
      const dx = e.touches[0].clientX - e.touches[1].clientX;
      const dy = e.touches[0].clientY - e.touches[1].clientY;
      const next = Math.hypot(dx, dy);
      scale *= next / pinchDist;
      pinchDist = next;
      apply();
    } else if (e.touches.length === 1 && dragging) {
      e.preventDefault();
      tx += e.touches[0].clientX - lastX;
      ty += e.touches[0].clientY - lastY;
      lastX = e.touches[0].clientX;
      lastY = e.touches[0].clientY;
      apply();
    } else if (e.touches.length === 1 && swiping && scale === 1) {
      const dx = e.touches[0].clientX - swipeStartX;
      const dy = e.touches[0].clientY - swipeStartY;
      if (!swipeLocked && Math.abs(dx) > 10 && Math.abs(dx) > Math.abs(dy) * 1.25) {
        swipeLocked = true;
        img.classList.add('dragging');
      }
      if (swipeLocked) {
        e.preventDefault();
        swipeDx = dx;
        img.style.transform = 'translate(' + Math.round(dx * 0.45) + 'px, 0px) scale(1)';
      }
    }
  }, { passive: false });
  stage.addEventListener('touchend', () => {
    dragging = false;
    pinchDist = 0;
    finishSwipe();
  }, { passive: true });
  stage.addEventListener('touchcancel', () => {
    dragging = false;
    pinchDist = 0;
    swiping = false;
    swipeLocked = false;
    swipeDx = 0;
    apply();
  }, { passive: true });

  return {
    open(opts) {
      if (loadingEl) loadingEl.hidden = true;
      applyContent({ title: 'Thumbnail preview', ...opts }, false);
      dialogEl.showModal();
    },
    update(opts) {
      applyContent(opts, true);
    },
    setLoading(flag) {
      if (loadingEl) loadingEl.hidden = !flag;
    },
    isOpen() {
      return dialogEl.open;
    }
  };
}
