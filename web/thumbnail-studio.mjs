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
  const nativeFillText = CanvasRenderingContext2D.prototype.fillText;
  const nativeStrokeText = CanvasRenderingContext2D.prototype.strokeText;
  const nativeOffFill = typeof OffscreenCanvasRenderingContext2D !== 'undefined'
    ? OffscreenCanvasRenderingContext2D.prototype.fillText : null;
  const nativeOffStroke = typeof OffscreenCanvasRenderingContext2D !== 'undefined'
    ? OffscreenCanvasRenderingContext2D.prototype.strokeText : null;

  let blockAllText = false;
  let blockCaptions = false;

  CanvasRenderingContext2D.prototype.fillText = function (...args) {
    if (blockAllText) return;
    return nativeFillText.apply(this, args);
  };
  CanvasRenderingContext2D.prototype.strokeText = function (...args) {
    if (blockAllText) return;
    return nativeStrokeText.apply(this, args);
  };
  if (nativeOffFill) {
    OffscreenCanvasRenderingContext2D.prototype.fillText = function (...args) {
      if (blockAllText) return;
      return nativeOffFill.apply(this, args);
    };
  }
  if (nativeOffStroke) {
    OffscreenCanvasRenderingContext2D.prototype.strokeText = function (...args) {
      if (blockAllText) return;
      return nativeOffStroke.apply(this, args);
    };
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
        '.caption,.captions,.subtitle,.subtitles,.srt,.sub-box,' +
        '[class*="caption" i],[id*="caption" i],[class*="subtitle" i],[id*="subtitle" i],' +
        '[data-caption],[data-subtitle]{display:none!important;opacity:0!important;visibility:hidden!important;}'
      );
    }
    if (blockAllText) {
      rules.push(
        'body,body *,svg text,svg tspan{color:transparent!important;-webkit-text-fill-color:transparent!important;' +
        'text-shadow:none!important;}svg text,svg tspan{fill:transparent!important;stroke:transparent!important;opacity:0!important;}'
      );
    }
    styleEl.textContent = rules.join('\n');
  }

  const origDrawHooks = {};
  function applyCaptionHooks() {
    try {
      if (typeof state === 'object' && state && 'captionsEnabled' in state) {
        if (origDrawHooks.stateVal === undefined) origDrawHooks.stateVal = state.captionsEnabled;
        state.captionsEnabled = blockCaptions ? false : origDrawHooks.stateVal;
      }
    } catch {}
    try {
      if (typeof appState === 'object' && appState && 'captionsEnabled' in appState) {
        if (origDrawHooks.appStateVal === undefined) origDrawHooks.appStateVal = appState.captionsEnabled;
        appState.captionsEnabled = blockCaptions ? false : origDrawHooks.appStateVal;
      }
    } catch {}
    for (const fnName of ['drawCaptions', 'drawSynchronizedCaptions', 'renderCaptions', 'drawSubtitle', 'drawSubtitles', 'renderSubtitles']) {
      try {
        if (typeof window[fnName] === 'function' && !origDrawHooks[fnName]) {
          origDrawHooks[fnName] = window[fnName];
        }
        if (origDrawHooks[fnName]) {
          window[fnName] = blockCaptions ? () => {} : origDrawHooks[fnName];
        }
      } catch {}
    }
    try {
      if (typeof drawCaptions === 'function') {
        if (!origDrawHooks._lexDrawCaptions) origDrawHooks._lexDrawCaptions = drawCaptions;
        drawCaptions = blockCaptions ? () => {} : origDrawHooks._lexDrawCaptions;
      }
    } catch {}
    try {
      if (typeof drawSynchronizedCaptions === 'function') {
        if (!origDrawHooks._lexDrawSync) origDrawHooks._lexDrawSync = drawSynchronizedCaptions;
        drawSynchronizedCaptions = blockCaptions ? () => {} : origDrawHooks._lexDrawSync;
      }
    } catch {}
    try {
      if (typeof renderCaptions === 'function') {
        if (!origDrawHooks._lexRenderCaptions) origDrawHooks._lexRenderCaptions = renderCaptions;
        renderCaptions = blockCaptions ? () => {} : origDrawHooks._lexRenderCaptions;
      }
    } catch {}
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
            if (info.renderFn) await info.renderFn(msg.time);
            else clock(msg.time);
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
    const times = frameTimes(effectiveDuration, intervalSec, maxFrames);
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

// Interactive zoom & pan image lightbox (pinch, wheel, double-tap, drag, +/- buttons).
export function createImageLightbox(dialogEl) {
  const img = dialogEl.querySelector('#yt-lightbox-img');
  const stage = dialogEl.querySelector('#yt-lightbox-stage');
  const titleEl = dialogEl.querySelector('#yt-lightbox-title');
  const zoomLabel = dialogEl.querySelector('#yt-lightbox-zoom');
  const useBtn = dialogEl.querySelector('#yt-lightbox-use');
  const closeBtn = dialogEl.querySelector('#yt-lightbox-close');
  const inBtn = dialogEl.querySelector('#yt-zoom-in');
  const outBtn = dialogEl.querySelector('#yt-zoom-out');
  const resetBtn = dialogEl.querySelector('#yt-zoom-reset');

  let scale = 1;
  let tx = 0;
  let ty = 0;
  let onUseCallback = null;
  let dragging = false;
  let lastX = 0;
  let lastY = 0;
  let pinchDist = 0;
  let lastTapAt = 0;

  function apply() {
    scale = Math.min(5, Math.max(1, scale));
    if (scale === 1) { tx = 0; ty = 0; }
    img.style.transform = 'translate(' + tx + 'px,' + ty + 'px) scale(' + scale + ')';
    zoomLabel.textContent = Math.round(scale * 100) + '%';
    stage.style.cursor = scale > 1 ? (dragging ? 'grabbing' : 'grab') : 'zoom-in';
  }

  function reset() { scale = 1; tx = 0; ty = 0; apply(); }
  inBtn.onclick = () => { scale += 0.5; apply(); };
  outBtn.onclick = () => { scale -= 0.5; apply(); };
  resetBtn.onclick = reset;
  closeBtn.onclick = () => dialogEl.close();
  useBtn.onclick = () => {
    if (onUseCallback) onUseCallback();
    dialogEl.close();
  };
  dialogEl.addEventListener('click', e => {
    if (e.target === dialogEl) dialogEl.close();
  });

  stage.addEventListener('wheel', e => {
    e.preventDefault();
    scale += e.deltaY < 0 ? 0.35 : -0.35;
    apply();
  }, { passive: false });

  stage.addEventListener('dblclick', () => {
    if (scale > 1.2) reset();
    else { scale = 2.5; apply(); }
  });

  stage.addEventListener('pointerdown', e => {
    if (e.pointerType === 'touch') return; // handled by touch events for pinch
    if (scale <= 1) return;
    dragging = true;
    lastX = e.clientX;
    lastY = e.clientY;
    stage.setPointerCapture(e.pointerId);
    apply();
  });
  stage.addEventListener('pointermove', e => {
    if (!dragging) return;
    tx += e.clientX - lastX;
    ty += e.clientY - lastY;
    lastX = e.clientX;
    lastY = e.clientY;
    apply();
  });
  const endDrag = () => { dragging = false; apply(); };
  stage.addEventListener('pointerup', endDrag);
  stage.addEventListener('pointercancel', endDrag);

  stage.addEventListener('touchstart', e => {
    if (e.touches.length === 2) {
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
      dragging = scale > 1;
      lastX = e.touches[0].clientX;
      lastY = e.touches[0].clientY;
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
    }
  }, { passive: false });
  stage.addEventListener('touchend', () => { dragging = false; pinchDist = 0; }, { passive: true });

  return {
    open({ src, title = 'Thumbnail preview', onUse = null }) {
      img.src = src;
      titleEl.textContent = title;
      onUseCallback = onUse;
      useBtn.hidden = !onUse;
      reset();
      dialogEl.showModal();
    }
  };
}
