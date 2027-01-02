// Self-contained Canvas 2D + DOM caption & text filter injected into sandboxed iframes
// by both Thumbnail Studio (thumbnail-studio.mjs) and MP4 rendering (export.mjs).
export function installFrameFilter() {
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
  let captureLayers = false;
  let filterCanvas = null;
  let filterActive = false;
  let inInternalCall = false;
  let pathBBox = null;
  let pathCmds = [];
  let savedRegions = [];
  let deferredTextDraws = [];
  let regionSeq = 0;
  let captionCanvas = null;
  let captionCtx = null;
  let otherTextCanvas = null;
  let otherTextCtx = null;
  let captionDirtyBox = null;
  let otherTextDirtyBox = null;
  let hasCaptionContent = false;
  let hasOtherTextContent = false;

  const CAPTION_STACK_RE = /\b(draw|render|paint|show)?(caption|captions|subtitle|subtitles|subbox|lyric|lyrics|karaoke|srt)/i;
  const TEXT_UI_STACK_RE = /\b(draw|render|paint|show)?(caption|captions|subtitle|subtitles|badge|pill|label|watermark|titlebar|headertext|bannertext|chapterpill|kicker)/i;

  function ensureLayerCanvas(kind, cw, ch) {
    if (kind === 'caption') {
      if (!captionCanvas || captionCanvas.width !== cw || captionCanvas.height !== ch) {
        captionCanvas = document.createElement('canvas');
        captionCanvas.width = cw;
        captionCanvas.height = ch;
        captionCtx = captionCanvas.getContext('2d');
      }
      return captionCtx;
    }
    if (!otherTextCanvas || otherTextCanvas.width !== cw || otherTextCanvas.height !== ch) {
      otherTextCanvas = document.createElement('canvas');
      otherTextCanvas.width = cw;
      otherTextCanvas.height = ch;
      otherTextCtx = otherTextCanvas.getContext('2d');
    }
    return otherTextCtx;
  }

  function snapshotStyle(ctx, includeText) {
    const snap = {
      fillStyle: ctx.fillStyle,
      strokeStyle: ctx.strokeStyle,
      globalAlpha: ctx.globalAlpha,
      globalCompositeOperation: ctx.globalCompositeOperation,
      lineWidth: ctx.lineWidth,
      lineCap: ctx.lineCap,
      lineJoin: ctx.lineJoin,
      miterLimit: ctx.miterLimit,
      lineDashOffset: ctx.lineDashOffset,
      lineDash: (() => { try { return ctx.getLineDash(); } catch { return []; } })(),
      shadowBlur: ctx.shadowBlur,
      shadowColor: ctx.shadowColor,
      shadowOffsetX: ctx.shadowOffsetX,
      shadowOffsetY: ctx.shadowOffsetY,
      filter: ctx.filter || 'none'
    };
    if (includeText) {
      snap.font = ctx.font;
      snap.textAlign = ctx.textAlign;
      snap.textBaseline = ctx.textBaseline;
      snap.direction = ctx.direction;
    }
    try { snap.transform = ctx.getTransform(); } catch {}
    return snap;
  }

  function applyStyle(targetCtx, snap, includeText) {
    targetCtx.save();
    if (snap.transform) targetCtx.setTransform(snap.transform);
    targetCtx.fillStyle = snap.fillStyle;
    targetCtx.strokeStyle = snap.strokeStyle;
    targetCtx.globalAlpha = snap.globalAlpha;
    targetCtx.globalCompositeOperation = snap.globalCompositeOperation;
    targetCtx.lineWidth = snap.lineWidth;
    targetCtx.lineCap = snap.lineCap;
    targetCtx.lineJoin = snap.lineJoin;
    targetCtx.miterLimit = snap.miterLimit;
    targetCtx.lineDashOffset = snap.lineDashOffset;
    try { targetCtx.setLineDash(snap.lineDash || []); } catch {}
    targetCtx.shadowBlur = snap.shadowBlur;
    targetCtx.shadowColor = snap.shadowColor;
    targetCtx.shadowOffsetX = snap.shadowOffsetX;
    targetCtx.shadowOffsetY = snap.shadowOffsetY;
    if (snap.filter && snap.filter !== 'none') {
      try { targetCtx.filter = snap.filter; } catch {}
    }
    if (includeText) {
      targetCtx.font = snap.font;
      targetCtx.textAlign = snap.textAlign;
      targetCtx.textBaseline = snap.textBaseline;
      targetCtx.direction = snap.direction;
    }
  }

  function mergeBox(a, b) {
    if (!b) return a;
    if (!a) return { x0: b.x0, y0: b.y0, x1: b.x1, y1: b.y1 };
    return {
      x0: Math.min(a.x0, b.x0),
      y0: Math.min(a.y0, b.y0),
      x1: Math.max(a.x1, b.x1),
      y1: Math.max(a.y1, b.y1)
    };
  }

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

  function pushPathCmd(cmd) {
    if (captureLayers && pathCmds.length < 256) pathCmds.push(cmd);
  }

  function replayShapeDraw(targetCtx, d) {
    applyStyle(targetCtx, d.style, false);
    try {
      if (d.kind === 'fillRect') {
        nativeFillRect.apply(targetCtx, d.args);
      } else if (d.kind === 'strokeRect') {
        nativeStrokeRect.apply(targetCtx, d.args);
      } else if (d.kind === 'fill' || d.kind === 'stroke') {
        nativeBeginPath.call(targetCtx);
        for (const cmd of d.pathCmds || []) {
          const [name, ...args] = cmd;
          if (name === 'moveTo') nativeMoveTo.apply(targetCtx, args);
          else if (name === 'lineTo') nativeLineTo.apply(targetCtx, args);
          else if (name === 'quadraticCurveTo') nativeQuad.apply(targetCtx, args);
          else if (name === 'bezierCurveTo') nativeBezier.apply(targetCtx, args);
          else if (name === 'arc') nativeArc.apply(targetCtx, args);
          else if (name === 'arcTo') nativeArcTo.apply(targetCtx, args);
          else if (name === 'ellipse') nativeEllipse.apply(targetCtx, args);
          else if (name === 'rect') nativeRect.apply(targetCtx, args);
          else if (name === 'roundRect' && nativeRoundRect) nativeRoundRect.apply(targetCtx, args);
          else if (name === 'closePath') targetCtx.closePath();
        }
        if (d.kind === 'fill') nativeFill.apply(targetCtx, d.args);
        else nativeStroke.apply(targetCtx, d.args);
      }
    } catch {}
    finally { targetCtx.restore(); }
  }

  function recordShapeBeforeDraw(ctx, rawBox, isStroke, drawInfo) {
    if (!filterActive || inInternalCall || !rawBox || ctx.canvas !== filterCanvas) return;
    if (!blockAllText && !blockCaptions && !captureLayers) return;
    const cw = filterCanvas.width;
    const ch = filterCanvas.height;
    if (!(cw > 0 && ch > 0)) return;
    const rawW = rawBox.x1 - rawBox.x0;
    const rawH = rawBox.y1 - rawBox.y0;
    const rawArea = rawW * rawH;
    if (!isStroke && rawW >= cw * 0.75 && rawH >= ch * 0.75) {
      savedRegions = [];
      return;
    }
    if (rawW < 24 || rawH < 14 || rawArea > cw * ch * 0.45) return;
    const drawDesc = captureLayers && drawInfo
      ? { kind: drawInfo.kind, args: drawInfo.args, pathCmds: drawInfo.pathCmds, style: snapshotStyle(ctx, false) }
      : null;
    const existing = savedRegions.findLast(r => boxIoU(r.rawBox, rawBox) >= 0.72);
    if (existing) {
      if (isStroke) {
        const extraPad = padForStyle(ctx, true);
        if (extraPad > existing.pad) existing.pad = extraPad;
      }
      if (drawDesc) existing.draws.push(drawDesc);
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
    const fromCaptionFn = (blockCaptions || captureLayers) && CAPTION_STACK_RE.test(stack);
    const fromTextUiFn = (blockAllText || captureLayers) && TEXT_UI_STACK_RE.test(stack);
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
      draws: drawDesc ? [drawDesc] : [],
      layer: fromCaptionFn ? 'caption' : (fromTextUiFn ? 'otherText' : null),
      remove: Boolean(((blockCaptions || captureLayers) && fromCaptionFn) || ((blockAllText || captureLayers) && fromTextUiFn))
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

  function handleTextCall(nativeFn, fnName, ctx, args) {
    if (!filterActive || inInternalCall || ctx.canvas !== filterCanvas) {
      if (blockAllText) return;
      return nativeFn.apply(ctx, args);
    }
    if (!blockAllText && !blockCaptions && !captureLayers) {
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

    if (captureLayers && str) {
      const layer = isCaption ? 'caption' : 'otherText';
      for (const r of matchingBoxes) {
        r.remove = true;
        r.layer = r.layer === 'caption' || isCaption ? 'caption' : 'otherText';
      }
      const pad = padForStyle(ctx, fnName === 'strokeText');
      const paddedBox = tBox
        ? { x0: tBox.x0 - pad, y0: tBox.y0 - pad, x1: tBox.x1 + pad, y1: tBox.y1 + pad }
        : null;
      deferredTextDraws.push({
        layer,
        fnName,
        args: [...args],
        style: snapshotStyle(ctx, true),
        box: paddedBox
      });
      return;
    }

    if (blockAllText || (blockCaptions && isCaption)) {
      for (const r of matchingBoxes) r.remove = true;
      return;
    }
    return nativeFn.apply(ctx, args);
  }

  proto.beginPath = function () {
    if (filterActive && !inInternalCall && this.canvas === filterCanvas) {
      pathBBox = null;
      if (captureLayers) pathCmds = [];
    }
    return nativeBeginPath.call(this);
  };
  proto.moveTo = function (x, y) {
    if (filterActive && !inInternalCall && this.canvas === filterCanvas) {
      addLocalPt(this, x, y);
      pushPathCmd(['moveTo', x, y]);
    }
    return nativeMoveTo.call(this, x, y);
  };
  proto.lineTo = function (x, y) {
    if (filterActive && !inInternalCall && this.canvas === filterCanvas) {
      addLocalPt(this, x, y);
      pushPathCmd(['lineTo', x, y]);
    }
    return nativeLineTo.call(this, x, y);
  };
  proto.quadraticCurveTo = function (cpx, cpy, x, y) {
    if (filterActive && !inInternalCall && this.canvas === filterCanvas) {
      addLocalPt(this, cpx, cpy);
      addLocalPt(this, x, y);
      pushPathCmd(['quadraticCurveTo', cpx, cpy, x, y]);
    }
    return nativeQuad.call(this, cpx, cpy, x, y);
  };
  proto.bezierCurveTo = function (cp1x, cp1y, cp2x, cp2y, x, y) {
    if (filterActive && !inInternalCall && this.canvas === filterCanvas) {
      addLocalPt(this, cp1x, cp1y);
      addLocalPt(this, cp2x, cp2y);
      addLocalPt(this, x, y);
      pushPathCmd(['bezierCurveTo', cp1x, cp1y, cp2x, cp2y, x, y]);
    }
    return nativeBezier.call(this, cp1x, cp1y, cp2x, cp2y, x, y);
  };
  proto.arc = function (x, y, r, ...rest) {
    if (filterActive && !inInternalCall && this.canvas === filterCanvas && r > 0) {
      const b = rectBBox(this, x - r, y - r, r * 2, r * 2);
      pathBBox = pathBBox ? expandBBox(expandBBox(pathBBox, b.x0, b.y0), b.x1, b.y1) : b;
      pushPathCmd(['arc', x, y, r, ...rest]);
    }
    return nativeArc.call(this, x, y, r, ...rest);
  };
  proto.arcTo = function (x1, y1, x2, y2, r) {
    if (filterActive && !inInternalCall && this.canvas === filterCanvas) {
      addLocalPt(this, x1, y1);
      addLocalPt(this, x2, y2);
      pushPathCmd(['arcTo', x1, y1, x2, y2, r]);
    }
    return nativeArcTo.call(this, x1, y1, x2, y2, r);
  };
  proto.ellipse = function (x, y, rx, ry, ...rest) {
    if (filterActive && !inInternalCall && this.canvas === filterCanvas) {
      const rad = Math.max(Math.abs(rx || 0), Math.abs(ry || 0));
      const b = rectBBox(this, x - rad, y - rad, rad * 2, rad * 2);
      pathBBox = pathBBox ? expandBBox(expandBBox(pathBBox, b.x0, b.y0), b.x1, b.y1) : b;
      pushPathCmd(['ellipse', x, y, rx, ry, ...rest]);
    }
    return nativeEllipse.call(this, x, y, rx, ry, ...rest);
  };
  proto.rect = function (x, y, w, h) {
    if (filterActive && !inInternalCall && this.canvas === filterCanvas) {
      const b = rectBBox(this, x, y, w, h);
      pathBBox = pathBBox ? expandBBox(expandBBox(pathBBox, b.x0, b.y0), b.x1, b.y1) : b;
      pushPathCmd(['rect', x, y, w, h]);
    }
    return nativeRect.call(this, x, y, w, h);
  };
  if (nativeRoundRect) {
    proto.roundRect = function (x, y, w, h, radii) {
      if (filterActive && !inInternalCall && this.canvas === filterCanvas) {
        const b = rectBBox(this, x, y, w, h);
        pathBBox = pathBBox ? expandBBox(expandBBox(pathBBox, b.x0, b.y0), b.x1, b.y1) : b;
        pushPathCmd(['roundRect', x, y, w, h, radii]);
      }
      return nativeRoundRect.call(this, x, y, w, h, radii);
    };
  }
  const nativeClosePath = proto.closePath;
  proto.closePath = function () {
    if (filterActive && !inInternalCall && this.canvas === filterCanvas) pushPathCmd(['closePath']);
    return nativeClosePath.call(this);
  };
  proto.fillRect = function (x, y, w, h) {
    if (filterActive && !inInternalCall && this.canvas === filterCanvas) {
      recordShapeBeforeDraw(this, rectBBox(this, x, y, w, h), false, { kind: 'fillRect', args: [x, y, w, h] });
    }
    return nativeFillRect.call(this, x, y, w, h);
  };
  proto.strokeRect = function (x, y, w, h) {
    if (filterActive && !inInternalCall && this.canvas === filterCanvas) {
      recordShapeBeforeDraw(this, rectBBox(this, x, y, w, h), true, { kind: 'strokeRect', args: [x, y, w, h] });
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
      recordShapeBeforeDraw(this, pathBBox, false, { kind: 'fill', args: [...args], pathCmds: captureLayers ? pathCmds.slice() : null });
    }
    return nativeFill.apply(this, args);
  };
  proto.stroke = function (...args) {
    if (filterActive && !inInternalCall && this.canvas === filterCanvas && !(typeof Path2D !== 'undefined' && args[0] instanceof Path2D)) {
      recordShapeBeforeDraw(this, pathBBox, true, { kind: 'stroke', args: [...args], pathCmds: captureLayers ? pathCmds.slice() : null });
    }
    return nativeStroke.apply(this, args);
  };
  proto.fillText = function (...args) { return handleTextCall(nativeFillText, 'fillText', this, args); };
  proto.strokeText = function (...args) { return handleTextCall(nativeStrokeText, 'strokeText', this, args); };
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

  function beginFrame(stage) {
    if (!blockCaptions && !blockAllText && !captureLayers) { filterActive = false; return; }
    filterCanvas = stage;
    filterActive = true;
    pathBBox = null;
    pathCmds = [];
    savedRegions = [];
    deferredTextDraws = [];
    regionSeq = 0;
    captionDirtyBox = null;
    otherTextDirtyBox = null;
    hasCaptionContent = false;
    hasOtherTextContent = false;
    if (captureLayers && stage) {
      const cw = stage.width;
      const ch = stage.height;
      const cCtx = ensureLayerCanvas('caption', cw, ch);
      const tCtx = ensureLayerCanvas('otherText', cw, ch);
      inInternalCall = true;
      try {
        nativeClearRect.call(cCtx, 0, 0, cw, ch);
        nativeClearRect.call(tCtx, 0, 0, cw, ch);
      } finally { inInternalCall = false; }
    }
  }

  function endFrame(stage) {
    if (!filterActive) return;
    filterActive = false;
    if (!stage) return;
    const cw = stage.width;
    const ch = stage.height;
    const toRestore = savedRegions.filter(r => r.remove).sort((a, b) => a.seq - b.seq);
    inInternalCall = true;
    try {
      if (captureLayers) {
        const cCtx = ensureLayerCanvas('caption', cw, ch);
        const tCtx = ensureLayerCanvas('otherText', cw, ch);
        for (const r of toRestore) {
          const isCap = r.layer === 'caption';
          const targetCtx = isCap ? cCtx : tCtx;
          for (const d of r.draws) replayShapeDraw(targetCtx, d);
          const rBox = { x0: r.px0, y0: r.py0, x1: r.px0 + r.pw, y1: r.py0 + r.ph };
          if (isCap) { hasCaptionContent = true; captionDirtyBox = mergeBox(captionDirtyBox, rBox); }
          else { hasOtherTextContent = true; otherTextDirtyBox = mergeBox(otherTextDirtyBox, rBox); }
        }
        for (const td of deferredTextDraws) {
          const isCap = td.layer === 'caption';
          const targetCtx = isCap ? cCtx : tCtx;
          applyStyle(targetCtx, td.style, true);
          try {
            if (td.fnName === 'strokeText') nativeStrokeText.apply(targetCtx, td.args);
            else nativeFillText.apply(targetCtx, td.args);
          } catch {}
          finally { targetCtx.restore(); }
          if (isCap) { hasCaptionContent = true; captionDirtyBox = mergeBox(captionDirtyBox, td.box); }
          else { hasOtherTextContent = true; otherTextDirtyBox = mergeBox(otherTextDirtyBox, td.box); }
        }
      }
      if (toRestore.length) {
        const ctx = stage.getContext('2d');
        if (ctx) {
          const applied = [];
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
        }
      }
    } catch {}
    finally { inInternalCall = false; }
    savedRegions = [];
    deferredTextDraws = [];
  }

  function applyDomStyles() {
    let styleEl = document.getElementById('__html_to_mp4_filter__');
    if (!styleEl) {
      styleEl = document.createElement('style');
      styleEl.id = '__html_to_mp4_filter__';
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
          obj[flag] = captureLayers ? true : (blockCaptions ? false : origDrawHooks[hk]);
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
    for (const el of document.querySelectorAll('input[type="checkbox"][id*="caption" i], input[type="checkbox"][id*="subtitle" i], input[type="checkbox"][name*="caption" i], input[type="checkbox"][name*="subtitle" i]')) {
      try {
        const key = '__cb_' + (el.id || el.name);
        if (origDrawHooks[key] === undefined) origDrawHooks[key] = el.checked;
        const desired = captureLayers ? true : (blockCaptions ? false : origDrawHooks[key]);
        if (el.checked !== desired) {
          el.checked = desired;
          el.dispatchEvent(new Event('change', { bubbles: true }));
        }
      } catch {}
    }
    const disableCaptionFns = !captureLayers && blockCaptions;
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
          window[fnName] = disableCaptionFns ? () => {} : origDrawHooks[fnName];
        }
      } catch {}
    }
    for (const lex of [
      () => {
        if (typeof drawCaptions === 'function') {
          if (!origDrawHooks._lexDrawCaptions) origDrawHooks._lexDrawCaptions = drawCaptions;
          drawCaptions = disableCaptionFns ? () => {} : origDrawHooks._lexDrawCaptions;
        }
      },
      () => {
        if (typeof drawCaption === 'function') {
          if (!origDrawHooks._lexDrawCaption) origDrawHooks._lexDrawCaption = drawCaption;
          drawCaption = disableCaptionFns ? () => {} : origDrawHooks._lexDrawCaption;
        }
      },
      () => {
        if (typeof drawSynchronizedCaptions === 'function') {
          if (!origDrawHooks._lexDrawSync) origDrawHooks._lexDrawSync = drawSynchronizedCaptions;
          drawSynchronizedCaptions = disableCaptionFns ? () => {} : origDrawHooks._lexDrawSync;
        }
      },
      () => {
        if (typeof renderCaptions === 'function') {
          if (!origDrawHooks._lexRenderCaptions) origDrawHooks._lexRenderCaptions = renderCaptions;
          renderCaptions = disableCaptionFns ? () => {} : origDrawHooks._lexRenderCaptions;
        }
      },
      () => {
        if (typeof drawSubtitles === 'function') {
          if (!origDrawHooks._lexDrawSubtitles) origDrawHooks._lexDrawSubtitles = drawSubtitles;
          drawSubtitles = disableCaptionFns ? () => {} : origDrawHooks._lexDrawSubtitles;
        }
      }
    ]) {
      try { lex(); } catch {}
    }
  }

  function applyDomCloneCleanup(live, copy, width, height) {
    if (!blockAllText) return;
    const hasDirectText = Array.from(live.childNodes).some(n => n.nodeType === 3 && n.textContent.trim().length > 0);
    if (!hasDirectText) return;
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

  let patchCanvas = null;
  let patchCtx = null;

  function packLayer(canvas, ctx, box, hasContent, prevHash) {
    if (!hasContent || !box || !canvas || !ctx) return null;
    const cw = canvas.width;
    const ch = canvas.height;
    const x = Math.max(0, Math.floor(box.x0 - 2));
    const y = Math.max(0, Math.floor(box.y0 - 2));
    const x1 = Math.min(cw, Math.ceil(box.x1 + 2));
    const y1 = Math.min(ch, Math.ceil(box.y1 + 2));
    const w = x1 - x;
    const h = y1 - y;
    if (w < 1 || h < 1) return null;
    let imgData;
    inInternalCall = true;
    try {
      imgData = nativeGetImageData.call(ctx, x, y, w, h);
    } catch { return null; }
    finally { inInternalCall = false; }
    const u32 = new Uint32Array(imgData.data.buffer);
    const len = u32.length;
    const stride = len <= 150000 ? 1 : Math.max(1, Math.floor(len / 50000));
    let hash = 2166136261 >>> 0;
    hash = Math.imul(hash ^ x, 16777619) >>> 0;
    hash = Math.imul(hash ^ y, 16777619) >>> 0;
    hash = Math.imul(hash ^ w, 16777619) >>> 0;
    hash = Math.imul(hash ^ h, 16777619) >>> 0;
    let hasOpaque = false;
    for (let i = 0; i < len; i += stride) {
      const px = u32[i];
      if ((px & 0xff000000) !== 0) hasOpaque = true;
      hash = Math.imul(hash ^ px, 16777619) >>> 0;
    }
    if (!hasOpaque) {
      // Double-check if any non-strided pixel is non-transparent.
      if (stride > 1) {
        for (let i = 0; i < len; i++) {
          if ((u32[i] & 0xff000000) !== 0) { hasOpaque = true; break; }
        }
      }
      if (!hasOpaque) return null;
    }
    const hashStr = hash.toString(36) + ':' + x + ',' + y + ',' + w + 'x' + h;
    if (prevHash && hashStr === prevHash) return { same: true, hash: hashStr };
    if (!patchCanvas) {
      patchCanvas = document.createElement('canvas');
      patchCtx = patchCanvas.getContext('2d');
    }
    if (patchCanvas.width !== w || patchCanvas.height !== h) {
      patchCanvas.width = w;
      patchCanvas.height = h;
    }
    inInternalCall = true;
    try {
      nativePutImageData.call(patchCtx, imgData, 0, 0);
    } finally { inInternalCall = false; }
    let dataUrl = '';
    try {
      dataUrl = patchCanvas.toDataURL('image/webp', 0.88);
      if (!dataUrl.startsWith('data:image/webp')) dataUrl = patchCanvas.toDataURL('image/png');
    } catch {
      dataUrl = patchCanvas.toDataURL('image/png');
    }
    return { x, y, w, h, hash: hashStr, dataUrl };
  }

  function extractLayerPatches(prevHashes = {}) {
    if (!captureLayers) return { caption: null, otherText: null };
    return {
      caption: packLayer(captionCanvas, captionCtx, captionDirtyBox, hasCaptionContent, prevHashes.caption),
      otherText: packLayer(otherTextCanvas, otherTextCtx, otherTextDirtyBox, hasOtherTextContent, prevHashes.otherText)
    };
  }

  return {
    setOptions({ captionsOff = false, otherTextOff = false, captureLayers: enableLayers = false } = {}) {
      captureLayers = Boolean(enableLayers);
      blockCaptions = captureLayers ? false : Boolean(captionsOff);
      blockAllText = captureLayers ? false : Boolean(otherTextOff);
      applyDomStyles();
      applyCaptionHooks();
    },
    applyDomStyles,
    applyCaptionHooks,
    beginFrame,
    endFrame,
    extractLayerPatches,
    applyDomCloneCleanup
  };
}
