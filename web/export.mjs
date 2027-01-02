import { prepareSpeech, recognizeSpeech } from './speech.mjs';
import { Muxer, ArrayBufferTarget } from './mp4-muxer.mjs';
import { estimateCaptions, matchCaptions, scriptSrt, transcriptSrt } from './caption-sync.mjs';

import { importLegacyRender, loadBatch, loadJob, loadLatestJob, removeCompletedJob, resetJob, saveBatch, saveJob } from './render-storage.mjs';
import { createRenderPreview } from './render-preview.mjs';
import { installFrameFilter } from './frame-filter.mjs';
import { bakeLayeredMp4 } from './bake-mp4.mjs';

const checkpointSeconds = 8;
const sampleRate = 48000;
const resolutions = new Map([
  ['480', { width: 854, height: 480, bitrate: 2_000_000, avc: 'avc1.42001e', vp9: 'vp09.00.31.08', avc60: 'avc1.42001f', vp960: 'vp09.00.31.08' }],
  ['720', { width: 1280, height: 720, bitrate: 4_000_000, avc: 'avc1.42001f', vp9: 'vp09.00.31.08', avc60: 'avc1.420020', vp960: 'vp09.00.40.08' }],
  ['1080', { width: 1920, height: 1080, bitrate: 10_000_000, avc: 'avc1.420028', vp9: 'vp09.00.40.08', avc60: 'avc1.42002a', vp960: 'vp09.00.41.08' }]
]);

const form = document.querySelector('#converter');
const status = document.querySelector('#status');
const settings = document.querySelector('#settings');
const progressArea = document.querySelector('#progress-area');
const progress = document.querySelector('#progress');
const stopRender = document.querySelector('#stop-render');
let renderController;

stopRender.addEventListener('click', () => {
  stopRender.disabled = true;
  renderController?.abort(new Error('Rendering stopped.'));
  report('Stopping render…');
});
const percent = document.querySelector('#percent');
const saved = document.querySelector('#saved');
const savedSources = document.querySelector('#saved-sources');
const activity = document.querySelector('#activity');
const recovery = document.querySelector('#recovery');
const resume = document.querySelector('#resume');
const restart = document.querySelector('#restart');
const detection = document.querySelector('#detection');
const videoList = document.querySelector('#video-list');
const videoCount = document.querySelector('#video-count');
const exportList = document.querySelector('#exports');
const submit = form.querySelector('[type="submit"]');
const durationSetting = document.querySelector('#duration-setting');
const durationInput = form.elements.durationSeconds;
const renameDialog = document.querySelector('#rename-dialog');
const pasteDialog = document.querySelector('#paste-dialog');
const htmlCode = document.querySelector('#html-code');
const pastedSource = document.querySelector('#pasted-source');
const downloadName = document.querySelector('#download-name');
let pendingDownload;
const autoRatio = document.querySelector('#auto-ratio');
const subtitleDownload = document.querySelector('#subtitle-download');
const subtitlePreview = document.querySelector('#subtitle-preview');
const subtitleTiming = document.querySelector('#subtitle-timing');
const subtitleText = document.querySelector('#subtitle-text');
const subtitleError = document.querySelector('#subtitle-error');
const { html: sourceInput, sourceVideo, aspectRatio } = form.elements;
let shownProgress = 0;
let busy = false;
let sourceFile;
let detectedVideos = [];
let scanNumber = 0;
let recoveryJob;
let retrySelectedFile = false;
let lastStartedJob;
const downloads = new Set();
const tabJobKey = 'html-mp4-tab-render';
const previousJobKey = 'html-mp4-previous-render';
const restoreProject = document.querySelector('#restore-project');
let currentJobId;
let previousJobId;
const renderLock = (id) => 'documentary-mp4-render:' + id;

function rememberJob(id) {
  currentJobId = id === 'new' ? undefined : id;
  try { sessionStorage.setItem(tabJobKey, id); } catch { /* The profile-wide recovery remains available. */ }
}

async function recoverTabJob() {
  let id;
  try { id = sessionStorage.getItem(tabJobKey); } catch { /* Try the most recent saved job instead. */ }
  if (id === 'new') return undefined;
  const ownJob = id ? await loadJob(id) : undefined;
  if (ownJob) return ownJob;
  const recent = await loadLatestJob();
  if (recent) {
    const locks = await navigator.locks?.query();
    if (!recent.output && locks?.held.some(({ name }) => name === renderLock(recent.id))) return undefined;
    return recent;
  }
  if (navigator.locks) {
    return navigator.locks.request('documentary-mp4-render', { ifAvailable: true }, (lock) =>
      lock ? importLegacyRender() : undefined);
  }
}

function outputSize(resolution, ratio) {
  const output = resolutions.get(resolution);
  return ratio === '9:16' ? { ...output, width: output.height, height: output.width } : output;
}

function report(message, value = shownProgress, isError = false) {
  progressArea.hidden = false;
  const next = Number.isFinite(value) ? Math.min(100, Math.max(shownProgress, Math.floor(value * 10) / 10)) : shownProgress;
  const label = next.toFixed(1).replace(/\.0$/, '') + '%';
  if (next !== shownProgress || percent.textContent !== label) {
    shownProgress = next;
    progress.value = next;
    percent.textContent = label;
  }
  if (status.textContent !== message) status.textContent = message;
  if (isError) status.dataset.severity = 'error';
  else delete status.dataset.severity;
}

function reportFrame(frame, total, fps) {
  report('Rendering video', videoProgress(frame, total));
  activity.hidden = false;
  activity.textContent = frame.toLocaleString() + ' / ' + total.toLocaleString() +
    ' frames · ' + (frame / fps).toFixed(1) + ' s of video';
}

function savedPoint(job) {
  savedSources.textContent = 'Saved HTML: ' + (job.html.name || 'Studio HTML') +
    (job.voice ? ' · Saved voice-over: ' + (job.voice.name || 'Voice-over') : '');
  savedSources.hidden = false;
  const seconds = (job.nextFrame / job.fps).toFixed(1);
  saved.textContent = job.nextFrame ? 'Saved through ' + seconds + ' s · ' +
    job.nextFrame.toLocaleString() + ' frames' : 'Source files saved on this device.';
}

class RenderTimeout extends Error {}
class FrameCaptureError extends Error {}
class VideoEncodingError extends Error {}
class RenderBusyError extends Error {}

function deadline(promise, seconds, message) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new RenderTimeout(message)), seconds * 1000);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function videoProgress(frame, total) {
  return 95 * frame / total;
}
const download = document.querySelector('#download');

function studioBridge() {
  const requestFrame = window.requestAnimationFrame.bind(window);
  const cancelFrame = window.cancelAnimationFrame.bind(window);
  const nativeSetTimeout = window.setTimeout.bind(window);
  const nativeClearTimeout = window.clearTimeout.bind(window);
  const nativeSetInterval = window.setInterval.bind(window);
  const nativeClearInterval = window.clearInterval.bind(window);
  const pendingFrames = new Map();
  const pendingTimers = new Map();
  let nextFrameId = 1;
  let nextTimerId = 100000;
  let steppedFrames = false;
  let virtualTimeMs = 0;

  window.requestAnimationFrame = (callback) => {
    const id = nextFrameId++;
    const nativeId = steppedFrames ? undefined : requestFrame((timestamp) => {
      pendingFrames.delete(id);
      callback(timestamp);
    });
    pendingFrames.set(id, { callback, nativeId });
    return id;
  };
  window.cancelAnimationFrame = (id) => {
    const frame = pendingFrames.get(id);
    if (frame?.nativeId !== undefined) cancelFrame(frame.nativeId);
    pendingFrames.delete(id);
  };
  window.setTimeout = (callback, delay = 0, ...args) => {
    if (!steppedFrames) return nativeSetTimeout(callback, delay, ...args);
    if (typeof callback !== 'function') return 0;
    const id = nextTimerId++;
    const ms = Math.max(0, Number(delay) || 0);
    pendingTimers.set(id, { callback, args, nextAt: virtualTimeMs + ms, interval: 0 });
    return id;
  };
  window.clearTimeout = (id) => {
    if (pendingTimers.delete(id)) return;
    nativeClearTimeout(id);
  };
  window.setInterval = (callback, delay = 0, ...args) => {
    if (!steppedFrames) return nativeSetInterval(callback, delay, ...args);
    if (typeof callback !== 'function') return 0;
    const id = nextTimerId++;
    const ms = Math.max(1, Number(delay) || 1);
    pendingTimers.set(id, { callback, args, nextAt: virtualTimeMs + ms, interval: ms });
    return id;
  };
  window.clearInterval = (id) => {
    if (pendingTimers.delete(id)) return;
    nativeClearInterval(id);
  };

  function stepAnimation(fps) {
    steppedFrames = true;
    for (const { nativeId } of pendingFrames.values()) {
      if (nativeId !== undefined) cancelFrame(nativeId);
    }
    const clock = performance.now.bind(performance);
    const wallClock = Date.now;
    const begin = clock();
    const wallBegin = wallClock();
    let next = 0;
    virtualTimeMs = 0;
    return (time) => {
      const end = Math.round(time * fps);
      try {
        while (next <= end && (pendingFrames.size || pendingTimers.size)) {
          const offset = next++ * 1000 / fps;
          virtualTimeMs = offset;
          performance.now = () => begin + offset;
          Date.now = () => wallBegin + Math.round(offset);
          for (const [id, timer] of [...pendingTimers.entries()]) {
            if (!pendingTimers.has(id) || timer.nextAt > offset) continue;
            if (timer.interval) timer.nextAt = offset + timer.interval;
            else pendingTimers.delete(id);
            try { timer.callback(...timer.args); } catch { /* ignore user timer errors */ }
          }
          for (const id of [...pendingFrames.keys()]) {
            const pending = pendingFrames.get(id);
            if (!pending) continue;
            pendingFrames.delete(id);
            pending.callback(begin + offset);
          }
          if (!pendingFrames.size && pendingTimers.size) {
            const earliest = Math.min(...Array.from(pendingTimers.values(), (t) => t.nextAt));
            if (earliest > time * 1000) break;
          }
        }
      } finally {
        performance.now = clock;
        Date.now = wallClock;
      }
    };
  }

  function legacySources() {
    return Array.from(document.querySelectorAll('video, canvas#docCanvas, canvas#stage, canvas[data-export-video]'))
      .filter((element) => element instanceof HTMLVideoElement ||
        (typeof window[element.dataset.drawFrame || 'drawFrame'] === 'function' &&
          (Number(element.dataset.duration) > 0 || (typeof state !== 'undefined' && state.totalDuration > 0))));
  }

  function elementFor(data) {
    if (Number.isInteger(data.sourceKey)) return document.querySelectorAll('video, canvas')[data.sourceKey];
    return data.sourceIndex === undefined ? document.querySelector('canvas#docCanvas, canvas#stage')
      : legacySources()[data.sourceIndex];
  }

  function motionVariants(canvas) {
    if (canvas.id !== 'stage' || typeof VIDEO_DATA === 'undefined' || !VIDEO_DATA ||
        typeof switchVideo !== 'function' || typeof renderFrame !== 'function' ||
        typeof export1080pMP4 !== 'function') return [];
    return Object.entries(VIDEO_DATA).filter(([id, video]) => /^\d+$/.test(id) &&
      typeof video?.name === 'string' && Array.isArray(video.shots) && video.shots.length)
      .map(([id, video]) => ({
        id: Number(id),
        title: document.getElementById('btnVid' + id)?.textContent
          .replace(/^.*?\d+\.\s*/, '').replace(/\s*\(\d+ Shots\)\s*$/i, '').trim() || video.name
      }));
  }

  function documentaryVariants(canvas) {
    if (canvas.id !== 'docCanvas' || typeof modeStores === 'undefined' || !modeStores ||
        typeof appState === 'undefined' || !appState || typeof switchTab !== 'function' ||
        typeof drawFrame !== 'function' || typeof analyseVoice !== 'function' ||
        typeof alignScenes !== 'function') return [];
    return [['shorts', 'Shorts'], ['long', 'Long Video']].flatMap(([id, title]) => {
      const store = modeStores[id];
      return store && Array.isArray(store.scenes) && store.scenes.length ? [{ id, title, store }] : [];
    });
  }

  function canvasVariants(canvas) {
    return [...motionVariants(canvas), ...documentaryVariants(canvas)];
  }

  function selectVariant(variant) {
    if (variant.store) switchTab(variant.id);
    else switchVideo(variant.id);
  }

  function prepareDocumentaryCanvas(stage, store, width, height) {
    const scale = Math.min(1, width / store.width, height / store.height);
    if (scale < 1) {
      stage.width = Math.round(store.width * scale);
      stage.height = Math.round(store.height * scale);
      stage.getContext('2d').setTransform(stage.width / store.width, 0, 0, stage.height / store.height, 0, 0);
    }
    if (typeof drawBoardCard === 'function') {
      const original = drawBoardCard;
      drawBoardCard = (context, scene, index, time, active, alpha, shorts) => {
        if (!active) {
          const { a, b, c, d, e, f } = context.getTransform();
          const { x, y } = scene.boardPos;
          const screenX = a * x + c * y + e;
          const screenY = b * x + d * y + f;
          // Include card rotation, pin, and shadow beyond the paper's edges.
          const halfWidth = shorts ? 500 : 430;
          const halfHeight = shorts ? 760 : 330;
          const padX = Math.abs(a) * halfWidth + Math.abs(c) * halfHeight + 64;
          const padY = Math.abs(b) * halfWidth + Math.abs(d) * halfHeight + 64;
          if (screenX + padX < 0 || screenX - padX > stage.width ||
              screenY + padY < 0 || screenY - padY > stage.height) return;
        }
        original(context, scene, index, time, active, alpha, shorts);
      };
    }
  }

  function canvasTimeline(canvas, singleCanvas, store, durationOverride, fps) {
    const exports = window.videoExport;
    const contracts = Array.isArray(exports) ? exports : [exports];
    const target = contracts.find((contract) => contract &&
      (contract.canvas === canvas ||
       (canvas.id && typeof contract.canvas === 'string' && contract.canvas.replace(/^#/, '') === canvas.id) ||
       (contracts.length === 1 && singleCanvas && !contract.canvas)));
    const studioState = typeof state === 'undefined' ? undefined : state;
    const declared = canvas.dataset.drawFrame;
    const seconds = Number(store?.totalDuration) || Number(canvas.dataset.duration) || Number(canvas.dataset.durationMs) / 1000 ||
      Number(target?.duration ?? target?.durationSeconds) || Number(target?.durationMs) / 1000 ||
      Number(studioState?.totalDuration) ||
      (typeof TOTAL_DURATION === 'undefined' ? 0 : Number(TOTAL_DURATION)) ||
      (typeof DURATION_SECONDS === 'undefined' ? 0 : Number(DURATION_SECONDS)) ||
      (typeof DURATION === 'undefined' ? 0 : Number(DURATION)) ||
      (typeof totalDuration === 'undefined' ? 0 : Number(totalDuration)) ||
      (typeof durationSeconds === 'undefined' ? 0 : Number(durationSeconds)) ||
      (typeof duration === 'undefined' || typeof duration !== 'number' ? 0 : duration);
    const isStudio = (canvas.id === 'docCanvas' || canvas.id === 'stage') && Boolean(store || studioState?.totalDuration) &&
      typeof analyseVoice === 'function' && typeof alignScenes === 'function';
    const globalDraw = [typeof drawFrame === 'undefined' ? undefined : drawFrame,
      typeof renderFrame === 'undefined' ? undefined : renderFrame,
      typeof renderAt === 'undefined' ? undefined : renderAt,
      typeof seekTo === 'undefined' ? undefined : seekTo].find((renderer) => typeof renderer === 'function');
    const draw = declared ? window[declared] : (target?.renderFrame || target?.drawFrame || target?.renderAt || target?.seek ||
      (canvas.matches('#docCanvas, #stage') || singleCanvas ? globalDraw : undefined));
    const canStep = !draw && !declared && (singleCanvas || canvas.hasAttribute('data-export-video')) && pendingFrames.size > 0;
    const context = canvasContexts.get(canvas);
    const renderable = context !== 'webgpu' && (typeof draw === 'function' || canStep) && canvas.width > 0 && canvas.height > 0;
    const needsDuration = renderable && !seconds && !isStudio;
    const total = needsDuration ? Number(durationOverride) : seconds;
    const supported = renderable && Number.isFinite(total) && total > 0 && total <= 600;
    const unit = canvas.dataset.timeUnit ?? target?.timeUnit;
    const render = typeof draw === 'function' ? (time) => draw.call(target ?? window,
      unit === 'ms' ? time * 1000 : unit === 'frames' ? Math.round(time * (target?.fps || fps || 30)) : time) : undefined;
    return { seconds: total, supported, needsDuration, draw: render, isStudio };
  }

  async function videoFiles(video) {
    const declared = [video.getAttribute('src'), ...Array.from(video.querySelectorAll('source[src]'),
      (source) => source.getAttribute('src'))].filter(Boolean);
    const urls = [...new Set(declared.length ? declared : [video.currentSrc].filter(Boolean))];
    const files = video.srcObject instanceof Blob ? [video.srcObject] : [];
    for (const url of urls) {
      if (!url.startsWith('blob:')) files.push(url);
      else {
        try { files.push(await (await fetch(url)).blob()); } catch { /* This blob URL is unavailable. */ }
      }
    }
    return files;
  }

  async function canvasIssue(canvas, timeline) {
    const context = canvasContexts.get(canvas);
    if (context === 'webgpu') return 'This canvas uses WebGPU, which the converter cannot capture.';
    if (unavailableContexts.has(canvas) && !context) return 'Your browser could not start this canvas graphics context.';
    if (!timeline.supported && !timeline.needsDuration) return 'This canvas needs a playable animation timeline and a duration of up to 10 minutes.';
    try {
      if (timeline.draw) await timeline.draw(0);
      const probe = new OffscreenCanvas(1, 1).getContext('2d');
      probe.drawImage(canvas, 0, 0, 1, 1);
      probe.getImageData(0, 0, 1, 1);
    } catch {
      return 'The converter could not draw or read this canvas. Check that its scripts and assets are embedded in the HTML.';
    }
  }

  const canvasContexts = new WeakMap();
  const unavailableContexts = new WeakSet();
  const getContext = HTMLCanvasElement.prototype.getContext;
  HTMLCanvasElement.prototype.getContext = function (kind, options) {
    let context;
    if (kind === 'webgl' || kind === 'webgl2' || kind === 'experimental-webgl') {
      context = getContext.call(this, kind, { ...options, preserveDrawingBuffer: true });
    } else {
      context = getContext.call(this, kind, options);
    }
    if (context) canvasContexts.set(this, kind);
    else if (kind.startsWith('webgl') || kind === 'experimental-webgl' || kind === 'webgpu') unavailableContexts.add(this);
    return context;
  };

  function detectPageDuration() {
    const exports = window.videoExport;
    const contract = Array.isArray(exports) ? exports[0] : exports;
    const declared = Number(contract?.duration ?? contract?.durationSeconds) ||
      Number(contract?.durationMs) / 1000 ||
      Number(document.body?.dataset?.duration) ||
      Number(document.documentElement?.dataset?.duration) ||
      Number(document.body?.dataset?.durationMs) / 1000 ||
      (typeof TOTAL_DURATION === 'undefined' ? 0 : Number(TOTAL_DURATION)) ||
      (typeof DURATION_SECONDS === 'undefined' ? 0 : Number(DURATION_SECONDS)) ||
      (typeof DURATION === 'undefined' ? 0 : Number(DURATION)) ||
      (typeof totalDuration === 'undefined' ? 0 : Number(totalDuration)) ||
      (typeof durationSeconds === 'undefined' ? 0 : Number(durationSeconds)) ||
      (typeof duration === 'undefined' || typeof duration !== 'number' ? 0 : duration);
    if (Number.isFinite(declared) && declared > 0 && declared <= 600) return declared;
    try {
      const anims = document.getAnimations?.({ subtree: true }) || [];
      let maxMs = 0;
      for (const anim of anims) {
        const end = anim.effect?.getComputedTiming?.().endTime;
        if (Number.isFinite(end) && end > maxMs) maxMs = end;
      }
      if (maxMs >= 100 && maxMs <= 600000) return Math.round(maxMs / 100) / 10;
    } catch { /* ignore */ }
    return 0;
  }

  function hasRenderableDom() {
    if (!document.body) return false;
    if (document.body.innerText?.trim()) return true;
    return Boolean(document.body.querySelector('svg, img, div, section, article, main, canvas, h1, h2, h3, p, span'));
  }

  function isStandaloneSvgDoc() {
    const kids = Array.from(document.body?.children || []).filter((el) => !['SCRIPT', 'STYLE', 'META', 'LINK'].includes(el.tagName));
    return kids.length === 1 && kids[0].tagName.toLowerCase() === 'svg' && !document.body.innerText?.trim();
  }

  const animatedCssProps = [
    'transform', 'transform-origin', 'opacity', 'filter', 'clip-path', 'background-color', 'background-image',
    'background-position', 'background-size', 'color', 'border-color', 'border-radius', 'box-shadow', 'text-shadow',
    'width', 'height', 'min-width', 'max-width', 'left', 'top', 'right', 'bottom', 'margin-left', 'margin-top',
    'padding-left', 'padding-top', 'font-size', 'letter-spacing', 'line-height', 'rotate', 'scale', 'translate',
    'stroke-dashoffset', 'stroke-dasharray', 'stroke-opacity', 'fill', 'fill-opacity', 'stroke', 'visibility'
  ];

  function createDomRenderer(targetWidth, targetHeight, fps) {
    document.documentElement.style.margin = '0';
    document.documentElement.style.padding = '0';
    document.body.style.margin = '0';
    document.body.style.overflow = 'hidden';
    document.documentElement.style.width = targetWidth + 'px';
    document.documentElement.style.height = targetHeight + 'px';
    document.body.style.width = targetWidth + 'px';
    document.body.style.height = targetHeight + 'px';
    const stepClock = stepAnimation(fps);
    const svgs = Array.from(document.querySelectorAll('svg'));
    for (const svg of svgs) {
      try { svg.pauseAnimations?.(); } catch { /* not all SVGs support SMIL */ }
    }
    const standalone = isStandaloneSvgDoc() ? svgs[0] : null;
    const serializer = new XMLSerializer();

    function pauseAndSeek(time) {
      stepClock(time);
      const ms = time * 1000;
      const animatedNodes = new Set();
      try {
        for (const anim of document.getAnimations({ subtree: true })) {
          try {
            anim.pause();
            anim.currentTime = ms;
            if (anim.effect?.target instanceof Element) animatedNodes.add(anim.effect.target);
          } catch { /* ignore immutable animation */ }
        }
      } catch { /* ignore */ }
      for (const svg of svgs) {
        try { svg.setCurrentTime?.(time); } catch { /* ignore */ }
      }
      return animatedNodes;
    }

    function snapshotStyles() {
      const css = [];
      for (const sheet of document.styleSheets) {
        try {
          for (const rule of sheet.cssRules) css.push(rule.cssText);
        } catch { /* cross-origin stylesheet */ }
      }
      return css.join('\n');
    }

    function buildClone(animatedNodes) {
      const clone = document.body.cloneNode(true);
      const liveList = Array.from(document.body.querySelectorAll('*'));
      const cloneList = Array.from(clone.querySelectorAll('*'));
      // Inline computed styles on animated elements so frozen WAAPI/CSS keyframe state renders statically.
      const limit = Math.min(liveList.length, cloneList.length);
      for (let i = 0; i < limit; i++) {
        const live = liveList[i];
        const copy = cloneList[i];
        const tag = copy.tagName;
        if (tag === 'SCRIPT' || tag === 'IFRAME' || tag === 'NOSCRIPT') {
          copy.remove();
          continue;
        }
        if (live instanceof HTMLCanvasElement) {
          try {
            const img = document.createElement('img');
            img.src = live.toDataURL('image/png');
            img.className = live.className;
            img.setAttribute('style', live.getAttribute('style') || '');
            img.style.width = (live.clientWidth || live.width) + 'px';
            img.style.height = (live.clientHeight || live.height) + 'px';
            copy.replaceWith(img);
          } catch { /* ignore tainted canvas */ }
          continue;
        }
        if (live instanceof HTMLInputElement || live instanceof HTMLTextAreaElement || live instanceof HTMLSelectElement) {
          if (live instanceof HTMLTextAreaElement) copy.textContent = live.value;
          else if (live instanceof HTMLInputElement) {
            if (live.type === 'checkbox' || live.type === 'radio') {
              if (live.checked) copy.setAttribute('checked', 'checked');
              else copy.removeAttribute('checked');
            } else copy.setAttribute('value', live.value);
          }
        }
        if (animatedNodes.has(live)) {
          const computed = getComputedStyle(live);
          for (const prop of animatedCssProps) {
            const val = computed.getPropertyValue(prop);
            if (val) copy.style.setProperty(prop, val);
          }
          copy.style.setProperty('animation', 'none');
          copy.style.setProperty('transition', 'none');
        }
        window.__htmlToMp4Filter?.applyDomCloneCleanup(live, copy, targetWidth, targetHeight);
      }
      const bodyStyle = getComputedStyle(document.body);
      const htmlStyle = getComputedStyle(document.documentElement);
      const bg = bodyStyle.backgroundColor && bodyStyle.backgroundColor !== 'rgba(0, 0, 0, 0)'
        ? bodyStyle.backgroundColor : htmlStyle.backgroundColor;
      return { clone, bg };
    }

    async function drawDomFrame(time, ctx, width, height) {
      const animatedNodes = pauseAndSeek(time);
      let svgMarkup;
      if (standalone) {
        const clone = standalone.cloneNode(true);
        clone.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
        clone.setAttribute('width', String(width));
        clone.setAttribute('height', String(height));
        svgMarkup = serializer.serializeToString(clone);
      } else {
        const { clone, bg } = buildClone(animatedNodes);
        clone.setAttribute('xmlns', 'http://www.w3.org/1999/xhtml');
        clone.style.margin = '0';
        clone.style.width = targetWidth + 'px';
        clone.style.height = targetHeight + 'px';
        clone.style.overflow = 'hidden';
        if (bg) clone.style.backgroundColor = bg;
        const styles = snapshotStyles().replace(/\]\]>/g, ']]]]><![CDATA[>');
        const bodyXml = serializer.serializeToString(clone);
        svgMarkup = '<svg xmlns="http://www.w3.org/2000/svg" width="' + targetWidth + '" height="' + targetHeight + '">' +
          '<style><![CDATA[' + styles + ']]></style>' +
          '<foreignObject x="0" y="0" width="100%" height="100%">' + bodyXml + '</foreignObject></svg>';
      }
      const url = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svgMarkup);
      const image = new Image();
      image.width = targetWidth;
      image.height = targetHeight;
      await new Promise((resolve, reject) => {
        image.onload = resolve;
        image.onerror = () => reject(new Error('Could not rasterize this HTML frame. Remove external cross-origin assets or bundle them inline.'));
        image.src = url;
      });
      ctx.fillStyle = '#000';
      ctx.fillRect(0, 0, width, height);
      ctx.drawImage(image, 0, 0, width, height);
    }

    return drawDomFrame;
  }

  function connect({ source, data, ports }) {
    if (source !== parent || data !== 'studio-export' || !ports[0]) return;
    window.removeEventListener('message', connect);
    const port = ports[0];
    window.addEventListener('pagehide', () => port.close(), { once: true });
    let stage;
    let capture;
    let captureContext;
    let jpegCanvas;
    let draw;
    let drawDom;
    let duration;
    let selectedStore;
    let captionScenes;
    let layerCaptureEnabled = false;
    let prevLayerHashes = {};
    window.addEventListener('message', async ({ source, data }) => {
      if (source !== parent || data?.kind !== 'studio-request') return;
      try {
        if (data.type === 'inspect') {
          const elements = Array.from(document.querySelectorAll('video, canvas'));
          const legacy = legacySources();
          const singleCanvas = document.querySelectorAll('canvas').length === 1;
          const videos = [];
          for (const [sourceKey, element] of elements.entries()) {
            const native = element instanceof HTMLVideoElement;
            const timeline = native ? undefined : canvasTimeline(element, singleCanvas);
            const rect = element.getBoundingClientRect();
            const base = {
              sourceKey,
              legacyIndex: legacy.indexOf(element),
              type: native ? 'video' : (timeline.isStudio ? 'studio' : 'canvas'),
              title: (element.dataset.exportVideo || element.getAttribute('aria-label') || element.title ||
                (elements.length === 1 ? document.title : '')).trim().slice(0, 100),
              width: Number(element.dataset.width) || element.width || Math.round(rect.width) || 1280,
              height: Number(element.dataset.height) || element.height || Math.round(rect.height) || 720
            };
            if (native) {
              videos.push({ ...base, files: await videoFiles(element) });
              continue;
            }
            const variants = canvasVariants(element);
            if (!variants.length) {
              const issue = await canvasIssue(element, timeline);
              videos.push({ ...base, supported: !issue, needsDuration: timeline.needsDuration, issue });
              continue;
            }
            for (const variant of variants) {
              let issue;
              try {
                selectVariant(variant);
                issue = await canvasIssue(element, canvasTimeline(element, singleCanvas, variant.store));
              } catch {
                issue = 'The converter could not open this animation in the studio.';
              }
              videos.push({ ...base, title: variant.title.slice(0, 100), variantId: variant.id, supported: !issue, issue,
                type: variant.store ? 'studio' : base.type, width: element.width, height: element.height });
            }
          }
          if (hasRenderableDom()) {
            const pageDuration = detectPageDuration();
            const isSvg = isStandaloneSvgDoc();
            const rect = isSvg ? document.body.querySelector('svg').getBoundingClientRect() : null;
            const w = Math.round(rect?.width) || 1280;
            const h = Math.round(rect?.height) || 720;
            videos.push({
              sourceKey: -1,
              legacyIndex: -1,
              type: 'dom',
              title: (document.title || (isSvg ? 'SVG animation' : 'Full HTML page (DOM / CSS)')).trim().slice(0, 100),
              width: w,
              height: h,
              supported: true,
              needsDuration: !pageDuration,
              suggestedDuration: pageDuration || 5
            });
          }
          port.postMessage({ videos });
        } else if (data.type === 'source') {
          const video = elementFor(data);
          if (!(video instanceof HTMLVideoElement)) throw new Error('The selected video is missing from the HTML.');
          port.postMessage({ files: await videoFiles(video) });
        } else if (data.type === 'setup') {
          await document.fonts.ready;
          if (data.sourceType === 'dom') {
            capture = new OffscreenCanvas(data.width, data.height);
            captureContext = capture.getContext('2d', { alpha: false });
            if (data.useJpeg) {
              jpegCanvas = document.createElement('canvas');
              jpegCanvas.width = capture.width;
              jpegCanvas.height = capture.height;
            }
            const detected = detectPageDuration();
            duration = Number(data.durationOverride) || detected || 5;
            if (!Number.isFinite(duration) || duration <= 0 || duration > 600) {
              throw new Error('Choose a duration between 0.1 and 600 seconds.');
            }
            drawDom = createDomRenderer(data.width, data.height, data.fps);
            window.__htmlToMp4Filter?.setOptions({
              captionsOff: data.captionsEnabled === false,
              otherTextOff: data.otherTextEnabled === false
            });
            port.postMessage({ duration, scenes: [], pauses: [], mode: undefined });
            return;
          }
          stage = elementFor(data);
          if (stage instanceof HTMLCanvasElement && data.variantId !== undefined) {
            const variant = canvasVariants(stage).find(({ id }) => id === data.variantId);
            if (!variant) {
              throw new Error('The selected video is missing from this studio.');
            }
            selectVariant(variant);
            selectedStore = variant.store;
            if (!selectedStore && typeof toggleRatio === 'function' && (stage.height > stage.width) !== (data.height > data.width)) toggleRatio();
          }
          const timeline = stage instanceof HTMLCanvasElement &&
            canvasTimeline(stage, document.querySelectorAll('canvas').length === 1, selectedStore, data.durationOverride, data.fps);
          if (!timeline?.supported) {
            throw new Error('The selected canvas needs a frame renderer and a finite duration.');
          }
          draw = timeline.draw ?? stepAnimation(data.fps);
          if (selectedStore) prepareDocumentaryCanvas(stage, selectedStore, data.width, data.height);
          const captionState = selectedStore ? appState : (typeof state === 'undefined' ? undefined : state);
          layerCaptureEnabled = Boolean(data.captureLayers);
          prevLayerHashes = {};
          if (captionState && 'captionsEnabled' in captionState && (layerCaptureEnabled || typeof data.captionsEnabled === 'boolean')) {
            captionState.captionsEnabled = layerCaptureEnabled ? true : data.captionsEnabled;
          }
          window.__htmlToMp4Filter?.setOptions({
            captionsOff: data.captionsEnabled === false,
            otherTextOff: data.otherTextEnabled === false,
            captureLayers: layerCaptureEnabled
          });
          capture = new OffscreenCanvas(data.width, data.height);
          captureContext = capture.getContext('2d', { alpha: false });
          if (data.useJpeg) {
            jpegCanvas = document.createElement('canvas');
            jpegCanvas.width = capture.width;
            jpegCanvas.height = capture.height;
          }
          let pauses = [];
          if (data.voice) {
            if (typeof analyseVoice !== 'function' || typeof alignScenes !== 'function') {
              throw new Error('This studio does not support voice-over alignment.');
            }
            let analysis;
            if (stage.id === 'stage' && document.getElementById('voiceInput')) {
              // This studio decodes the original recording inside its own analyser.
              analysis = await analyseVoice(await data.voiceFile.arrayBuffer());
            } else {
              const channels = data.voice.channels;
              const buffer = new AudioBuffer({
                length: channels[0].length,
                numberOfChannels: channels.length,
                sampleRate: data.voice.sampleRate
              });
              channels.forEach((channel, index) => buffer.copyToChannel(channel, index));
              analysis = await analyseVoice(buffer);
            }
            if (selectedStore) alignScenes(selectedStore, analysis);
            else alignScenes(analysis);
            pauses = analysis.pauses ?? [];
          }
          let mode;
          let scenes = [];
          if (selectedStore) {
            if (typeof drawCaptions === 'function' && typeof countWords === 'function') {
              mode = 'documentary-scenes';
              captionScenes = selectedStore.scenes;
            }
          } else if (timeline.isStudio && typeof SCENES !== 'undefined' && Array.isArray(SCENES)) {
            if (typeof drawCaptions === 'function' && typeof wrapDevanagariWords === 'function' &&
                typeof countWords === 'function') {
              mode = 'scenes';
              captionScenes = SCENES;
            } else if (SCENES.length === 1 && typeof drawSynchronizedCaptions === 'function' &&
                       Array.isArray(state.wordTimings) && state.wordTimings.length) {
              mode = 'word-timings';
              scenes = [{ text: state.wordTimings.map(({ word }) => word).join(' '), startTime: 0, endTime: state.sceneEnd,
                wordStarts: state.wordTimings.map(({ start }) => start) }];
            }
          }
          if (captionScenes) scenes = captionScenes.map(({ text, startTime, endTime }) => ({ text, startTime, endTime }));
          duration = selectedStore ? selectedStore.totalDuration
            : (data.voice && timeline.isStudio && typeof state !== 'undefined' ? state.totalDuration : timeline.seconds);
          port.postMessage({ duration, scenes, pauses, mode });
        } else if (data.type === 'captions') {
          if (data.mode === 'word-timings') {
            if (data.syncScenes) {
              const [starts] = data.times;
              state.wordTimings = state.wordTimings.map(({ word }, i) => ({
                word,
                start: starts[i],
                end: starts[i + 1] ?? state.voiceDuration
              }));
              if (state.wordTimings[2]) state.stampTriggerTime = state.wordTimings[2].end;
            }
            window.__htmlToMp4Filter?.applyCaptionHooks();
            port.postMessage({ ready: true });
            return;
          }
          if (!captionScenes) throw new Error('The studio caption timeline is missing.');
          if (data.syncScenes) {
            for (let i = 1; i < captionScenes.length; i++) {
              const boundary = data.times[i][0];
              if (boundary > captionScenes[i - 1].startTime + 0.1 && boundary < captionScenes[i].endTime - 0.1) {
                captionScenes[i - 1].endTime = boundary;
                captionScenes[i].startTime = boundary;
              }
            }
          }
          const draw = drawCaptions;
          const byScene = new Map(captionScenes.map((scene, index) => [scene, data.times[index]]));
          const reveal = (scene, currentTime) => {
            const starts = byScene.get(scene);
            if (!starts?.length) return undefined;
            const firstUnspoken = starts.findIndex((start) => start > currentTime);
            const count = firstUnspoken === -1 ? starts.length : firstUnspoken;
            return (count - 0.5) / starts.length;
          };
          if (data.mode === 'documentary-scenes') {
            drawCaptions = (ctx, store, scene, time) => {
              const ratio = reveal(scene, time);
              if (ratio === undefined) return draw(ctx, store, scene, time);
              if (ratio > 0) draw(ctx, store, scene, scene.startTime + ratio * Math.max(0.4, scene.endTime - scene.startTime) * 0.94);
            };
          } else drawCaptions = (ctx, scene, time, length) => {
            const ratio = reveal(scene, scene.startTime + time);
            if (ratio === undefined) return draw(ctx, scene, time, length);
            if (ratio > 0) draw(ctx, scene, ratio * Math.max(0.4, length * 0.92), length);
          };
          window.__htmlToMp4Filter?.applyCaptionHooks();
          port.postMessage({ ready: true });
        } else if (data.type === 'frame') {
          let layers = null;
          let layerMeta = null;
          if (drawDom) {
            await drawDom(Math.min(data.time, duration), captureContext, capture.width, capture.height);
          } else {
            const frameFilter = window.__htmlToMp4Filter;
            frameFilter?.applyCaptionHooks();
            frameFilter?.beginFrame(stage);
            try {
              await draw(Math.min(data.time, duration));
            } finally {
              frameFilter?.endFrame(stage);
            }
            const scale = Math.min(capture.width / stage.width, capture.height / stage.height);
            const width = stage.width * scale;
            const height = stage.height * scale;
            const offsetX = (capture.width - width) / 2;
            const offsetY = (capture.height - height) / 2;
            if (layerCaptureEnabled && frameFilter?.extractLayerPatches) {
              layers = frameFilter.extractLayerPatches(prevLayerHashes);
              prevLayerHashes = {
                caption: layers?.caption?.hash || null,
                otherText: layers?.otherText?.hash || null
              };
              layerMeta = { stageW: stage.width, stageH: stage.height, offsetX, offsetY, drawW: width, drawH: height };
            }
            if (offsetX > 0.5 || offsetY > 0.5) captureContext.fillRect(0, 0, capture.width, capture.height);
            captureContext.drawImage(stage, offsetX, offsetY, width, height);
          }
          if (!jpegCanvas) {
            const bitmap = capture.transferToImageBitmap();
            try {
              port.postMessage(layers ? { bitmap, layers, layerMeta } : { bitmap }, [bitmap]);
              return;
            } catch {
              jpegCanvas = document.createElement('canvas');
              jpegCanvas.width = capture.width;
              jpegCanvas.height = capture.height;
              jpegCanvas.getContext('2d').drawImage(bitmap, 0, 0);
              bitmap.close();
            }
          } else {
            jpegCanvas.getContext('2d').drawImage(capture, 0, 0);
          }
          const image = jpegCanvas.toDataURL('image/jpeg', 0.92);
          port.postMessage(layers ? { image, layers, layerMeta } : { image });
        }
      } catch (error) {
        port.postMessage({ error: error.message });
      }
    });
    port.postMessage({ ready: true });
  }
  window.addEventListener('message', connect);
}

function connectStudio(html) {
  const iframe = document.createElement('iframe');
  iframe.setAttribute('aria-hidden', 'true');
  iframe.tabIndex = -1;
  iframe.style.cssText = 'position:fixed;top:0;left:0;width:1280px;height:720px;transform:scale(.002);transform-origin:top left;opacity:.01;pointer-events:none;border:0';
  iframe.sandbox = 'allow-scripts';
  const policy = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; media-src data: blob:; connect-src blob:; font-src data:; form-action 'none'; base-uri 'none'";
  const script = '<script>window.__htmlToMp4Filter=(' + installFrameFilter.toString() + ')();(' + studioBridge.toString() + ')();</script>';
  iframe.srcdoc = '<!doctype html><meta http-equiv="Content-Security-Policy" content="' +
    policy + '">' + script + html.replace(/^[\uFEFF\s]*<!doctype html[^>]*>/i, '');

  const channel = new MessageChannel();
  const exchange = (send, step) => deadline(new Promise((resolve, reject) => {
    channel.port1.onmessage = ({ data }) => {
      if (data.error) reject(new Error(data.error));
      else resolve(data);
    };
    channel.port1.onmessageerror = () => reject(new RenderTimeout('Could not receive ' + step + '.'));
    send();
  }), document.hidden ? 120 : step.startsWith('frame ') ? 12 : 30, 'The studio timed out during ' + step + '.');
  const ready = exchange(() => {
    iframe.addEventListener('load', () => {
      iframe.contentWindow.postMessage('studio-export', '*', [channel.port2]);
    }, { once: true });
    document.body.append(iframe);
  }, 'startup');
  return {
    ready,
    send: (data, transfer = []) => exchange(
      () => iframe.contentWindow.postMessage({ ...data, kind: 'studio-request' }, '*', transfer),
      data.index === undefined ? data.type : 'frame ' + (data.index + 1)
    ),
    close() {
      channel.port1.close();
      iframe.remove();
    }
  };
}

function sourceRatio(video) {
  return video.height > video.width ? '9:16' : '16:9';
}

function updateSourceSelection() {
  const video = detectedVideos[sourceVideo.selectedIndex];
  const supported = Boolean(video?.supported);
  const needsDuration = supported && Boolean(video.needsDuration);
  const allowDurationEdit = needsDuration || (supported && video.type === 'dom');
  durationInput.required = needsDuration;
  durationInput.disabled = !allowDurationEdit;
  durationSetting.hidden = !allowDurationEdit;
  if (allowDurationEdit && !durationInput.value && video.suggestedDuration) {
    durationInput.value = String(video.suggestedDuration);
  }
  submit.hidden = !supported;
  submit.disabled = !supported;
  autoRatio.textContent = supported ? 'Auto · ' + sourceRatio(video) : 'Auto';
  if (retrySelectedFile) recovery.hidden = !supported;
  if (video && !supported) {
    detection.hidden = false;
    detection.dataset.severity = 'error';
    detection.textContent = video.issue || 'This video could not be opened or is longer than 10 minutes.';
  } else if (supported) {
    detection.hidden = true;
  }
}

async function inspectSource(file, restored) {
  const scan = ++scanNumber;
  sourceFile = file;
  detectedVideos = [];
  durationSetting.hidden = true;
  durationInput.required = false;
  durationInput.disabled = true;
  durationInput.value = restored?.durationOverride ?? '';
  videoList.hidden = true;
  submit.hidden = true;
  submit.disabled = true;
  autoRatio.textContent = 'Auto';
  detection.hidden = !file;
  delete detection.dataset.severity;
  if (!file) return;
  detection.textContent = 'Detecting videos…';
  let studio;
  try {
    studio = connectStudio(await file.text());
    await studio.ready;
    const { videos } = await studio.send({ type: 'inspect' });
    studio.close();
    studio = undefined;
    if (scan !== scanNumber) return;
    await Promise.all(videos.map(async (video) => {
      if (video.type !== 'video') return;
      const dimensions = await probeEmbeddedVideo(video.files);
      delete video.files;
      if (dimensions) Object.assign(video, dimensions, { supported: true });
    }));
    if (scan !== scanNumber) return;
    detectedVideos = videos;
    if (!videos.length) {
      detection.dataset.severity = 'error';
      detection.textContent = '0 videos detected. Select HTML with embedded videos, a canvas animation, or renderable HTML/CSS content.';
      return;
    }
    const options = videos.map(({ type, title, supported }, index) => new Option(
      'Video ' + (index + 1) + ' · ' + (title || (type === 'video' ? 'Embedded video' : type === 'dom' ? 'Full HTML page (DOM / CSS)' : 'Canvas animation')) +
        (type === 'dom' ? ' · HTML/CSS' : '') +
        (supported ? '' : ' · Unsupported'), index
    ));
    sourceVideo.replaceChildren(...options);
    const restoredIndex = videos.findIndex((video) => restored?.sourceKey === undefined
      ? video.legacyIndex === restored?.sourceIndex
      : video.sourceKey === restored.sourceKey && video.variantId === restored.variantId && video.type === (restored.sourceType || video.type));
    const firstSupported = videos.findIndex((video) => video.supported);
    sourceVideo.selectedIndex = restoredIndex >= 0 ? restoredIndex : Math.max(0, firstSupported);
    const supportedCount = videos.filter((video) => video.supported).length;
    videoCount.textContent = videos.length + (videos.length === 1 ? ' source detected' : ' sources detected') +
      (supportedCount === videos.length ? '' : ' · ' + supportedCount + ' supported');
    videoList.hidden = false;
    updateSourceSelection();
  } catch (error) {
    if (scan === scanNumber) {
      detection.dataset.severity = 'error';
      detection.textContent = 'Could not detect videos. ' + error.message;
    }
  } finally {
    studio?.close();
  }
}

function mediaEvent(video, name, message) {
  return new Promise((resolve, reject) => {
    const controller = new AbortController();
    const options = { once: true, signal: controller.signal };
    const timer = setTimeout(() => finish(new Error(message)), 15000);
    function finish(error) {
      clearTimeout(timer);
      controller.abort();
      if (error) reject(error);
      else resolve();
    }
    video.addEventListener(name, () => finish(), options);
    video.addEventListener('error', () => finish(new Error(message)), options);
  });
}

function allowedVideoSource(file) {
  return file instanceof Blob || (typeof file === 'string' && /^(data:video\/|https:\/\/)/i.test(file));
}

async function probeEmbeddedVideo(files) {
  const video = document.createElement('video');
  video.crossOrigin = 'anonymous';
  video.preload = 'metadata';
  for (const file of files) {
    if (!allowedVideoSource(file)) continue;
    const objectUrl = file instanceof Blob ? URL.createObjectURL(file) : undefined;
    try {
      const ready = mediaEvent(video, 'loadedmetadata', 'Video metadata could not be read.');
      video.src = objectUrl ?? file;
      await ready;
      if (video.videoWidth > 0 && video.videoHeight > 0 && video.duration > 0 && video.duration <= 600) {
        return { width: video.videoWidth, height: video.videoHeight };
      }
    } catch {
      // Try another source supplied by this video element.
    } finally {
      video.removeAttribute('src');
      video.load();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    }
  }
}

async function loadEmbeddedVideo(job) {
  const studio = connectStudio(await job.html.text());
  let files;
  try {
    await studio.ready;
    ({ files } = await studio.send({ type: 'source', sourceIndex: job.sourceIndex, sourceKey: job.sourceKey }));
  } finally {
    studio.close();
  }
  const media = document.createElement('video');
  media.preload = 'auto';
  media.muted = true;
  for (const file of files) {
    if (!allowedVideoSource(file)) continue;
    let url;
    let opened = false;
    try {
      let blob = file;
      if (typeof file === 'string') {
        const response = await fetch(file, { credentials: 'omit', referrerPolicy: 'no-referrer',
          signal: AbortSignal.timeout(60000) });
        if (!response.ok) continue;
        blob = await response.blob();
      }
      url = URL.createObjectURL(blob);
      const loaded = mediaEvent(media, 'loadeddata', 'The browser could not decode this video.');
      media.src = url;
      await loaded;
      if (!media.videoWidth || !Number.isFinite(media.duration) || media.duration <= 0) continue;
      opened = true;
      return { media, blob, close: () => close(url) };
    } catch (error) {
      console.info('Could not read this video source.', error);
    } finally {
      if (url && !opened) close(url);
    }
  }
  throw new Error('The selected video could not be opened. Use an embedded video or a public HTTPS video link that permits cross-origin access.');

  function close(url) {
    media.removeAttribute('src');
    media.load();
    URL.revokeObjectURL(url);
  }
}

function embeddedRenderer(media, width, height) {
  const canvas = new OffscreenCanvas(width, height);
  const ctx = canvas.getContext('2d', { alpha: false });
  const scale = Math.min(width / media.videoWidth, height / media.videoHeight);
  const scaledWidth = media.videoWidth * scale;
  const scaledHeight = media.videoHeight * scale;
  return {
    async send({ type, time }) {
      if (type === 'setup') return { duration: media.duration, scenes: [] };
      const position = Math.min(time, media.duration);
      if (Math.abs(media.currentTime - position) > 0.000001) {
        const seek = mediaEvent(media, 'seeked', 'The embedded video did not seek to its next frame.');
        media.currentTime = position;
        await seek;
      }
      ctx.fillRect(0, 0, width, height);
      ctx.drawImage(media, (width - scaledWidth) / 2, (height - scaledHeight) / 2, scaledWidth, scaledHeight);
      return { bitmap: canvas.transferToImageBitmap() };
    },
    close() {}
  };
}

async function selectCodec(Encoder, candidates, error) {
  for (const [codec, config] of candidates) {
    try {
      if ((await Encoder.isConfigSupported(config)).supported) return { codec, config };
    } catch {
      // Try the next codec the MP4 container supports.
    }
  }
  throw new Error(error);
}

async function chooseVideo(output, fps, preferSoftware = false, speedPreset = 'balanced') {
  const { width, height, bitrate, avc, avc60, vp9, vp960 } = output;
  const bitrateScale = (fps === 60 ? 1.4 : 1) * (speedPreset === 'fast' ? 0.85 : speedPreset === 'quality' ? 1.25 : 1);
  const config = {
    width, height, framerate: fps, bitrate: Math.round(bitrate * bitrateScale),
    latencyMode: speedPreset === 'fast' ? 'realtime' : 'quality',
    ...(preferSoftware ? { hardwareAcceleration: 'prefer-software' } : {})
  };
  const h264 = ['avc', { ...config, codec: fps === 60 ? avc60 : avc, avc: { format: 'avc' } }];
  const webVideo = ['vp9', { ...config, codec: fps === 60 ? vp960 : vp9 }];
  return selectCodec(VideoEncoder, preferSoftware ? [webVideo, h264] : [h264, webVideo],
    'This browser has no MP4 encoder for the selected resolution and frame rate.');
}

function dataUrlToBlob(dataUrl) {
  const comma = dataUrl.indexOf(',');
  const mime = (dataUrl.slice(5, comma).split(';')[0] || 'image/png').trim();
  const bin = atob(dataUrl.slice(comma + 1));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Blob([bytes], { type: mime });
}

async function captureFrame(studio, index, fps) {
  try {
    const { bitmap, image, layers, layerMeta } = await studio.send({ type: 'frame', time: index / fps, index });
    if (bitmap instanceof ImageBitmap) return { source: bitmap, layers, layerMeta };
    if (typeof image !== 'string' || !image.startsWith('data:image/jpeg;base64,')) {
      throw new Error('The studio returned an invalid frame.');
    }
    const source = new Image();
    source.src = image;
    await deadline(source.decode(), 15, 'The browser did not decode the captured frame.');
    return { source, layers, layerMeta };
  } catch (error) {
    throw new FrameCaptureError('Frame capture stopped at frame ' + (index + 1) + '. ' + error.message);
  }
}

async function encoderStep(step) {
  try {
    return await step();
  } catch (error) {
    throw new VideoEncodingError('Video encoding stopped. ' + error.message);
  }
}

function copyChunk(chunk, metadata) {
  const data = new Uint8Array(chunk.byteLength);
  chunk.copyTo(data);
  return { data, type: chunk.type, timestamp: chunk.timestamp, duration: chunk.duration, metadata };
}

async function renderVideo(job, narration, { width, height }, useJpeg, media) {
  const signal = renderController.signal;
  const fps = job.fps;
  const useLayeredCapture = Boolean(!media && job.sourceType !== 'dom' && globalThis.VideoDecoder && (!job.nextFrame || job.layerCapture));
  if (!job.nextFrame) {
    job.layerCapture = useLayeredCapture;
    job.overlayLayers = null;
  }
  const studio = media ? embeddedRenderer(media, width, height) : connectStudio(await job.html.text());
  let encoder;
  let encoderError;
  try {
    report(media ? 'Reading embedded video…' : 'Loading the studio…');
    await studio.ready;
    signal.throwIfAborted();
    const studioNarration = media || job.sourceType === 'canvas' || job.sourceType === 'dom' ? undefined : narration;
    if (studioNarration) report('Analyzing voice-over timing…');
    const legacyTiming = studioNarration && job.frameCount && !job.analysisRate;
    const needsRecognition = !job.frameCount && !job.speechPending;
    const wantSrt = Boolean(job.voice && narration && job.autoSrt !== false);
    const audioForAnalysis = studioNarration || (needsRecognition && wantSrt ? narration : undefined);
    let speech;
    if (audioForAnalysis && !legacyTiming) {
      try {
        speech = await prepareSpeech(audioForAnalysis);
      } catch (error) {
        if (studioNarration) throw error;
        console.info('Could not prepare the voice-over for subtitle recognition.', error);
      }
    }
    const analysisSamples = legacyTiming
      ? Array.from({ length: narration.numberOfChannels }, (_, i) => narration.getChannelData(i).slice())
      : studioNarration ? [needsRecognition ? speech.samples.slice() : speech.samples] : [];
    const { duration, scenes, pauses, mode } = await studio.send({
      type: 'setup', width, height, fps, useJpeg, sourceIndex: job.sourceIndex, sourceKey: job.sourceKey,
      sourceType: job.sourceType,
      variantId: job.variantId,
      durationOverride: job.durationOverride,
      voiceFile: job.voice,
      captionsEnabled: job.captionsEnabled !== false,
      otherTextEnabled: job.otherTextEnabled !== false,
      captureLayers: useLayeredCapture,
      voice: studioNarration ? {
        sampleRate: speech?.rate ?? narration.sampleRate,
        channels: analysisSamples
      } : undefined
    }, analysisSamples.map((samples) => samples.buffer));
    if (!Number.isFinite(duration) || duration <= 0 || duration > 600) {
      throw new Error('The video duration must be longer than 0 and at most 10 minutes.');
    }
    signal.throwIfAborted();
    const frameCount = Math.ceil(duration * fps);
    if (job.frameCount && job.frameCount !== frameCount) {
      throw new Error('The studio timeline changed. Choose Start over to render it again.');
    }

    if (!job.frameCount) {
      const hasStudioScript = studioNarration && scenes.length && scenes.every((scene) => typeof scene.text === 'string');
      let chunks = [];
      if ((wantSrt || hasStudioScript) && needsRecognition && speech) {
        // Save this before starting the worker so a tab crash can resume with the same files.
        job.speechPending = true;
        await saveJob(job);
        report('Preparing automatic caption sync…');
        try {
          const result = await recognizeSpeech(speech.samples, job.language, report, signal);
          if (Array.isArray(result)) chunks = result;
        } catch (error) {
          if (signal.aborted) {
            delete job.speechPending;
            await saveJob(job);
            throw signal.reason;
          }
          console.info('Could not use speech recognition.', error);
        }
      }
      if (hasStudioScript) {
        const matched = chunks.length ? matchCaptions(scenes, chunks, narration.duration) : null;
        const times = matched ?? (mode === 'word-timings' && scenes[0].wordStarts
          ? [scenes[0].wordStarts] : estimateCaptions(scenes, pauses, narration.duration));
        if (!matched) report('Using pause-based caption timing…');
        job.caption = { mode, syncScenes: Boolean(matched), times };
        if (wantSrt) {
          job.srt = scriptSrt(scenes, times, Math.min(duration, narration.duration), Boolean(matched));
          job.srtMode = matched ? 'Script matched to voice-over' : 'Estimated HTML script timing';
        }
      } else if (wantSrt && chunks.length) {
        job.srt = transcriptSrt(chunks, Math.min(duration, narration.duration));
        job.srtMode = 'Transcribed from voice-over';
      }
      if (wantSrt && !job.srt) job.srtError = 'SRT unavailable. The app could not get usable captions from this voice-over.';
      delete job.speechPending;
      job.frameCount = frameCount;
      if (speech) job.analysisRate = speech.rate;
      await saveJob(job);
    }

    showSubtitles(job);

    if (job.caption) {
      report('Applying caption timings…');
      await studio.send({ type: 'captions', ...job.caption });
    }

    const batchLength = checkpointSeconds * fps;
    const queueLimit = job.speedPreset === 'fast' ? 32 : 24;
    let chunks = [];
    const capTimeline = useLayeredCapture && job.overlayLayers?.caption ? [...job.overlayLayers.caption] : [];
    const textTimeline = useLayeredCapture && job.overlayLayers?.otherText ? [...job.overlayLayers.otherText] : [];
    let layerMeta = useLayeredCapture && job.overlayLayers?.stageW
      ? {
          stageW: job.overlayLayers.stageW,
          stageH: job.overlayLayers.stageH,
          offsetX: job.overlayLayers.offsetX || 0,
          offsetY: job.overlayLayers.offsetY || 0,
          drawW: job.overlayLayers.drawW || width,
          drawH: job.overlayLayers.drawH || height
        }
      : null;
    let prevCap = null;
    let prevText = null;
    const appendSprite = (timeline, prev, patch, t0, t1) => {
      if (!patch) return null;
      if (patch.same && prev) { prev.end = t1; return prev; }
      if (patch.dataUrl) {
        const entry = { start: t0, end: t1, x: patch.x, y: patch.y, w: patch.w, h: patch.h, blob: dataUrlToBlob(patch.dataUrl) };
        timeline.push(entry);
        return entry;
      }
      return prev;
    };

    encoder = new VideoEncoder({
      output: (chunk, metadata) => chunks.push(copyChunk(chunk, metadata)),
      error: (error) => { encoderError = new VideoEncodingError('Video encoding stopped. ' + error.message); }
    });
    await encoderStep(() => encoder.configure(job.video.config));
    reportFrame(job.nextFrame, frameCount, fps);

    for (let start = job.nextFrame; start < frameCount; start += batchLength) {
      const end = Math.min(start + batchLength, frameCount);
      let lastUpdate = 0;
      for (let index = start; index < end; index++) {
        signal.throwIfAborted();
        if (encoderError) throw encoderError;
        const { source, layers, layerMeta: meta } = await captureFrame(studio, index, fps);
        if (useLayeredCapture && layers) {
          if (meta && !layerMeta) layerMeta = meta;
          const t0 = index / fps;
          const t1 = (index + 1) / fps;
          prevCap = appendSprite(capTimeline, prevCap, layers.caption, t0, t1);
          prevText = appendSprite(textTimeline, prevText, layers.otherText, t0, t1);
        }
        const timestamp = Math.round(index * 1e6 / fps);
        let frame;
        try {
          frame = new VideoFrame(source, {
            timestamp, duration: Math.round((index + 1) * 1e6 / fps) - timestamp
          });
          encoder.encode(frame, { keyFrame: index === start });
        } catch (error) {
          throw encoderError ?? new VideoEncodingError('Video encoding stopped at frame ' + (index + 1) + '. ' + error.message);
        } finally {
          frame?.close();
          if (source instanceof ImageBitmap) source.close();
        }
        if (encoder.encodeQueueSize > queueLimit) {
          report('Waiting for the video encoder…');
          await encoderStep(() => deadline(new Promise((resolve) => {
            encoder.addEventListener('dequeue', resolve, { once: true });
          }), 45, 'The encoder did not respond.'));
        }
        if (encoderError) throw encoderError;
        if (performance.now() - lastUpdate >= 200 || index + 1 === end) {
          reportFrame(index + 1, frameCount, fps);
          lastUpdate = performance.now();
        }
      }
      report('Saving rendered frames…');
      await encoderStep(() => deadline(encoder.flush(), 45, 'The encoder did not respond.'));
      if (encoderError) throw encoderError;
      if (chunks.length !== end - start) throw new VideoEncodingError('The encoder returned an incomplete frame batch.');
      if (useLayeredCapture && (capTimeline.length || textTimeline.length) && layerMeta) {
        job.overlayLayers = { ...layerMeta, caption: capTimeline, otherText: textTimeline };
      }
      await saveBatch({ ...job, nextFrame: end }, start, chunks);
      job.nextFrame = end;
      chunks = [];
      savedPoint(job);
    }
    if (useLayeredCapture) {
      job.overlayLayers = (capTimeline.length || textTimeline.length) && layerMeta
        ? { ...layerMeta, caption: capTimeline, otherText: textTimeline }
        : null;
    }
  } finally {
    studio.close();
    if (encoder && encoder.state !== 'closed') encoder.close();
  }
}

async function assemble(job, narration, { width, height }) {
  const signal = renderController.signal;
  signal.throwIfAborted();
  const { fps, frameCount } = job;
  let audio;
  if (narration) {
    const options = { sampleRate, numberOfChannels: 2, bitrate: 160000 };
    audio = await selectCodec(AudioEncoder, [
      ['aac', { ...options, codec: 'mp4a.40.2' }],
      ['opus', { ...options, codec: 'opus' }]
    ], 'This browser has no supported MP4 audio encoder.');
  }
  const muxer = new Muxer({
    target: new ArrayBufferTarget(),
    video: { codec: job.video.codec, width, height, frameRate: fps },
    ...(audio ? { audio: { codec: audio.codec, numberOfChannels: 2, sampleRate } } : {}),
    fastStart: 'in-memory'
  });

  report('Reading saved video frames…', 95);
  let lastBatchReport = 0;
  for (let start = 0; start < frameCount; start += checkpointSeconds * fps) {
    signal.throwIfAborted();
    const batch = await loadBatch(job.id, start);
    if (!batch) throw new Error('A saved video segment is missing. Choose Start over.');
    for (const { data, type, timestamp, duration, metadata } of batch.chunks) {
      muxer.addVideoChunkRaw(data, type, timestamp, duration, metadata);
    }
    if (performance.now() - lastBatchReport >= 150) {
      report('Reading saved video frames…', 95 + 2 * start / frameCount);
      lastBatchReport = performance.now();
    }
  }

  const audioChunks = [];
  if (audio) {
    report('Processing voice-over…', 97);
    const offline = new OfflineAudioContext(2, Math.round(frameCount / fps * sampleRate), sampleRate);
    const source = offline.createBufferSource();
    source.buffer = narration;
    source.connect(offline.destination);
    source.start();
    const sound = await offline.startRendering();
    const left = sound.getChannelData(0);
    const right = sound.getChannelData(1);
    let encoderError;
    const encoder = new AudioEncoder({
      output: (chunk, metadata) => {
        muxer.addAudioChunk(chunk, metadata);
        if (job.overlayLayers) audioChunks.push(copyChunk(chunk, metadata));
      },
      error: (error) => { encoderError = error; }
    });
    const audioBatchFrames = 4800;
    let lastAudioReport = 0;
    try {
      encoder.configure(audio.config);
      for (let offset = 0; offset < sound.length; offset += audioBatchFrames) {
        signal.throwIfAborted();
        const size = Math.min(audioBatchFrames, sound.length - offset);
        const planes = new Float32Array(size * 2);
        planes.set(left.subarray(offset, offset + size));
        planes.set(right.subarray(offset, offset + size), size);
        const data = new AudioData({
          format: 'f32-planar', sampleRate, numberOfFrames: size, numberOfChannels: 2,
          timestamp: Math.round(offset * 1e6 / sampleRate), data: planes
        });
        try { encoder.encode(data); } finally { data.close(); }
        if (encoder.encodeQueueSize > 32) {
          await deadline(new Promise((resolve) => {
            encoder.addEventListener('dequeue', resolve, { once: true });
          }), 45, 'The audio encoder stopped responding.');
        }
        if (encoderError) throw encoderError;
        if (performance.now() - lastAudioReport >= 150 || offset + size >= sound.length) {
          report('Encoding voice-over…', 97 + 2 * offset / sound.length);
          lastAudioReport = performance.now();
        }
      }
      await deadline(encoder.flush(), 45, 'The audio encoder stopped responding.');
      if (encoderError) throw encoderError;
    } finally {
      if (encoder.state !== 'closed') encoder.close();
    }
  }

  report('Finalizing MP4…', 99);
  muxer.finalize();
  return {
    blob: new Blob([muxer.target.buffer], { type: 'video/mp4' }),
    audioChunks: job.overlayLayers ? audioChunks : null,
    audioCodec: audio?.codec || null,
    audioSampleRate: audio ? sampleRate : null
  };
}

function filenameStem(name) {
  return String(name ?? '').trim().replace(/\.(?:html?|mp4|srt)$/i, '')
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/[. ]+$/, '');
}

function exportName(job, extension) {
  return (filenameStem(job.html?.name) || 'documentary') + '.' + extension;
}

const renderPreviewEl = document.querySelector('#render-preview');
const renderPreview = renderPreviewEl ? createRenderPreview(renderPreviewEl) : null;
let lastCompletedJob = null;
let baseOutputUrl = '';
const bakedMp4Cache = new Map();
let activeBakePromise = null;

function hasOverlayLayers(job) {
  return Boolean(job?.overlayLayers && (job.overlayLayers.caption?.length || job.overlayLayers.otherText?.length));
}

function setDownloadBlob(blob, filename) {
  const prevUrl = download.getAttribute('href');
  const nextUrl = URL.createObjectURL(blob);
  download.href = nextUrl;
  if (filename) download.download = filename;
  download.hidden = false;
  if (prevUrl && prevUrl !== baseOutputUrl && !downloads.has(prevUrl)) URL.revokeObjectURL(prevUrl);
  return nextUrl;
}

function openRenameDialogFor(link) {
  pendingDownload = link;
  downloadName.value = link.download;
  renameDialog.showModal();
  downloadName.setSelectionRange(0, link.download.lastIndexOf('.'));
}

async function applyLayeredOutput({ captionsEnabled, otherTextEnabled }) {
  const job = lastCompletedJob;
  if (!job || !hasOverlayLayers(job) || !job.baseOutput) return null;
  if (activeBakePromise) return activeBakePromise;
  const cap = Boolean(captionsEnabled);
  const txt = Boolean(otherTextEnabled);
  if (form.elements.captions) form.elements.captions.value = cap ? 'on' : 'off';
  if (form.elements.otherText) form.elements.otherText.value = txt ? 'on' : 'off';
  const work = (async () => {
    const cacheKey = job.id + '|' + (cap ? 1 : 0) + '|' + (txt ? 1 : 0);
    let bakedBlob = (!cap && !txt) ? job.baseOutput : bakedMp4Cache.get(cacheKey);
    const instant = Boolean(bakedBlob);
    if (!bakedBlob) {
      const output = outputSize(job.resolution, job.aspectRatio);
      progressArea.dataset.state = 'running';
      report('Applying layers to final MP4…', 5);
      bakedBlob = await bakeLayeredMp4({
        jobId: job.id,
        videoConfig: job.video.config,
        videoCodec: job.video.codec,
        width: output.width,
        height: output.height,
        fps: job.fps,
        frameCount: job.frameCount,
        batchLength: checkpointSeconds * job.fps,
        loadBatch,
        audioCodec: job.audioCodec,
        audioSampleRate: job.audioSampleRate,
        audioChunks: job.audioChunks,
        overlayLayers: job.overlayLayers,
        includeCaptions: cap,
        includeOtherText: txt,
        Muxer,
        ArrayBufferTarget,
        onProgress: (pct) => report('Applying layers to final MP4…', pct)
      });
      bakedMp4Cache.set(cacheKey, bakedBlob);
    }
    job.output = bakedBlob;
    job.bakedCaptions = cap;
    job.bakedOtherText = txt;
    job.captionsEnabled = cap;
    job.otherTextEnabled = txt;
    const filename = exportName(job, 'mp4');
    setDownloadBlob(bakedBlob, filename);
    renderPreview?.setBakedState({ captionsEnabled: cap, otherTextEnabled: txt });
    window.dispatchEvent(new CustomEvent('mp4-rendered', {
      detail: {
        id: job.id,
        blob: bakedBlob,
        name: filename,
        html: job.html || null,
        htmlName: job.html?.name || '',
        hasAudio: Boolean(job.hasAudio)
      }
    }));
    progressArea.dataset.state = 'complete';
    const label = [cap ? 'Captions On' : 'Captions Off', txt ? 'Other text On' : 'Other text Off'].join(' · ');
    report((instant ? 'Final MP4 ready immediately (cached). ' : 'Final MP4 updated without re-rendering HTML. ') + label + '.', 100);
    return bakedBlob;
  })();
  activeBakePromise = work;
  try {
    return await work;
  } catch (error) {
    progressArea.dataset.state = 'error';
    report('Could not fast-composite layers: ' + (error?.message || 'Try re-rendering.'), 100);
    throw error;
  } finally {
    if (activeBakePromise === work) activeBakePromise = null;
  }
}

document.addEventListener('click', (event) => {
  const link = event.target.closest('a.download[download][href]');
  if (!link) return;
  event.preventDefault();
  if (link === download && hasOverlayLayers(lastCompletedJob) && renderPreview?.hasPendingLayerChanges?.()) {
    const draft = renderPreview.getDraftTextSettings();
    void applyLayeredOutput(draft).then(() => openRenameDialogFor(link)).catch(() => {});
    return;
  }
  openRenameDialogFor(link);
});

const ytFromRenderLink = document.querySelector('#yt-from-render');
ytFromRenderLink?.addEventListener('click', (event) => {
  if (!hasOverlayLayers(lastCompletedJob) || !renderPreview?.hasPendingLayerChanges?.()) return;
  event.preventDefault();
  const draft = renderPreview.getDraftTextSettings();
  void applyLayeredOutput(draft).then(() => { location.hash = '#youtube'; }).catch(() => {});
});

document.querySelector('#rename-cancel').addEventListener('click', () => renameDialog.close());
renameDialog.addEventListener('close', () => { pendingDownload = undefined; });
document.querySelector('#rename-form').addEventListener('submit', (event) => {
  event.preventDefault();
  const source = pendingDownload;
  if (!source?.hasAttribute('href')) return renameDialog.close();
  const extension = source.download.slice(source.download.lastIndexOf('.'));
  const name = filenameStem(downloadName.value) || source.download.slice(0, -extension.length);
  const link = document.createElement('a');
  link.href = source.href;
  link.download = name + extension;
  renameDialog.close();
  link.click();
});

function rerenderWithTextOptions({ captionsEnabled, otherTextEnabled }) {
  if (form.elements.captions) form.elements.captions.value = captionsEnabled ? 'on' : 'off';
  if (form.elements.otherText) form.elements.otherText.value = otherTextEnabled ? 'on' : 'off';
  const base = lastCompletedJob;
  if (!base?.html || base.sourceType === 'video') {
    report('Settings updated. Choose HTML and click Render MP4 to apply.');
    return;
  }
  const { html, voice, language, resolution, fps, speedPreset, autoSrt, sourceIndex, sourceKey, sourceType,
    variantId, aspectRatio: jobRatio, aspectMode, durationOverride } = base;
  const nextJob = {
    id: crypto.randomUUID(),
    html, voice, language, resolution, fps,
    captionsEnabled: Boolean(captionsEnabled),
    otherTextEnabled: Boolean(otherTextEnabled),
    speedPreset: speedPreset || 'balanced',
    autoSrt: autoSrt !== false,
    sourceIndex, sourceKey, sourceType, variantId,
    aspectRatio: jobRatio, aspectMode, durationOverride,
    nextFrame: 0
  };
  void withRenderLock(nextJob.id, async (accept) => {
    await resetJob(nextJob, true);
    accept(nextJob);
    const previous = lastStartedJob;
    lastStartedJob = nextJob.id;
    if (previous) {
      void navigator.locks.request(renderLock(previous), { ifAvailable: true }, (lock) =>
        lock ? removeCompletedJob(previous) : undefined).catch(() => {});
    }
    await startRender(nextJob);
  }, { selected: true });
}

function clearDownload(link, archive = false) {
  if (link === download) {
    renderPreview?.hide();
    window.__lastRenderedHtml = null;
    lastCompletedJob = null;
    bakedMp4Cache.clear();
  }
  const url = link.getAttribute('href');
  if (url && archive) {
    const item = document.createElement('li');
    const previous = document.createElement('a');
    previous.className = link.className;
    previous.href = url;
    previous.download = link.download;
    previous.textContent = 'Download ' + link.download;
    item.append(previous);
    exportList.prepend(item);
    exportList.hidden = false;
    downloads.add(url);
  } else if (url && !downloads.has(url)) URL.revokeObjectURL(url);
  if (link === download && baseOutputUrl) {
    if (baseOutputUrl !== url && !downloads.has(baseOutputUrl)) URL.revokeObjectURL(baseOutputUrl);
    baseOutputUrl = '';
  }
  link.removeAttribute('href');
  link.hidden = true;
}

function hideSubtitles(archive = false) {
  clearDownload(subtitleDownload, archive);
  subtitlePreview.hidden = true;
  subtitlePreview.open = false;
  subtitleError.hidden = true;
}

function showSubtitles(job) {
  subtitleError.textContent = job.srtError || '';
  subtitleError.hidden = !job.srtError;
  if (!job.srt) return;
  const filename = exportName(job, 'srt');
  if (!subtitleDownload.hidden && subtitleDownload.download === filename && subtitleText.textContent === job.srt) return;
  clearDownload(subtitleDownload);
  subtitleDownload.href = URL.createObjectURL(new Blob([job.srt], { type: 'application/x-subrip;charset=utf-8' }));
  subtitleDownload.download = filename;
  subtitleDownload.hidden = false;
  subtitleTiming.textContent = job.srtMode;
  subtitleText.textContent = job.srt;
  subtitlePreview.hidden = false;
}

function showDownload(job) {
  clearDownload(download);
  lastCompletedJob = job;
  const layered = hasOverlayLayers(job) && Boolean(job.baseOutput);
  const filename = exportName(job, 'mp4');
  let previewSrc;
  if (layered) {
    baseOutputUrl = URL.createObjectURL(job.baseOutput);
    previewSrc = baseOutputUrl;
    if (job.output === job.baseOutput) {
      download.href = baseOutputUrl;
      download.download = filename;
      download.hidden = false;
    } else {
      download.href = URL.createObjectURL(job.output);
      download.download = filename;
      download.hidden = false;
    }
  } else {
    download.href = URL.createObjectURL(job.output);
    download.download = filename;
    download.hidden = false;
    previewSrc = download.href;
  }
  window.__lastRenderedHtml = job.html
    ? { blob: job.html, name: job.html.name || (filenameStem(job.html?.name) || 'rendered') + '.html' }
    : null;
  const hasAudioHint = typeof job.hasAudio === 'boolean' ? job.hasAudio : (job.voice ? true : null);
  const captionsEnabled = job.captionsEnabled !== false;
  const otherTextEnabled = job.otherTextEnabled !== false;
  const bakedCaptions = layered ? Boolean(job.bakedCaptions) : captionsEnabled;
  const bakedOtherText = layered ? Boolean(job.bakedOtherText) : otherTextEnabled;
  renderPreview?.show({
    src: previewSrc,
    name: download.download,
    hasAudioHint,
    captionsEnabled,
    otherTextEnabled,
    bakedCaptions,
    bakedOtherText,
    overlayLayers: layered ? job.overlayLayers : null,
    canRerender: Boolean(job.html && job.sourceType !== 'video'),
    onApplyLayeredOutput: layered ? applyLayeredOutput : null,
    onApplyTextSettings: rerenderWithTextOptions
  });
  saved.textContent = 'MP4 saved on this device.';
  savedSources.hidden = true;
  progressArea.dataset.state = 'complete';
  const flags = [];
  if (layered) {
    flags.push('Instant caption/text toggle ready');
  } else if ((job.sourceType === 'studio' || !job.sourceType || job.sourceType === 'canvas' || job.sourceType === 'dom') && !captionsEnabled) {
    flags.push('Captions off');
  } else if (job.caption) {
    flags.push(job.caption.syncScenes ? 'Speech-matched captions' : 'Pause-based captions');
  }
  if (!layered && !otherTextEnabled) flags.push('Other text off');
  const sync = flags.length ? ' ' + flags.join(' · ') + '.' : '';
  const ratio = job.aspectRatio ?? '16:9';
  report(job.sourceIndex !== undefined ? 'Video ' + (job.sourceIndex + 1) + ' is ready · ' + ratio + ' · ' + job.resolution + 'p.' + sync
    : job.resolution + 'p · ' + job.fps + ' FPS video is ready.' + sync, 100);
  showSubtitles(job);
}

async function runJob(job) {
  const output = outputSize(job.resolution, job.aspectRatio);
  savedPoint(job);
  report('Preparing ' + job.resolution + 'p · ' + job.fps + ' FPS export…');
  if (!globalThis.VideoEncoder) throw new Error('Open the converter in a current version of Chrome or Edge.');
  if (!job.video || (!job.nextFrame && job.speedPreset !== 'fast' && job.video.config.latencyMode !== 'quality')) {
    job.video = await chooseVideo(output, job.fps, job.preferSoftware, job.speedPreset || 'balanced');
    await saveJob(job);
  }
  let narration;
  if (job.voice) {
    report('Decoding voice-over…');
    if (!job.voice.size) throw new Error('The voice-over file is empty.');
    const decoder = new OfflineAudioContext(2, 1, sampleRate);
    try {
      narration = await decoder.decodeAudioData(await job.voice.arrayBuffer());
    } catch (error) {
      throw new Error('Could not read the voice-over. Select a playable MP3 or WAV and render again.', { cause: error });
    }
    if (narration.duration > 600) throw new Error('Voice-over must be at most 600 seconds.');
    if (!globalThis.AudioEncoder) throw new Error('This browser cannot encode the voice-over.');
  }
  let embedded;
  let mp4;
  try {
    if (job.sourceType === 'video') {
      report('Opening video ' + (job.sourceIndex + 1) + '…');
      embedded = await loadEmbeddedVideo(job);
      if (embedded.media.duration > 600) throw new Error('Selected video must be at most 10 minutes.');
      if (!narration) {
        const decoder = new OfflineAudioContext(2, 1, sampleRate);
        try {
          narration = await decoder.decodeAudioData(await embedded.blob.arrayBuffer());
        } catch (error) {
          console.info('The embedded video has no audio the browser can decode.', error);
        }
      }
      if (narration && !globalThis.AudioEncoder) throw new Error('This browser cannot encode the video audio.');
    }
    if (!job.frameCount || job.nextFrame < job.frameCount) {
      await renderVideo(job, narration, output, Boolean(job.useJpeg), embedded?.media);
    }
    const assembled = await assemble(job, narration, output);
    mp4 = assembled.blob;
    if (hasOverlayLayers(job)) {
      job.audioChunks = assembled.audioChunks;
      job.audioCodec = assembled.audioCodec;
      job.audioSampleRate = assembled.audioSampleRate;
    }
  } finally {
    embedded?.close();
  }
  renderController.signal.throwIfAborted();
  const hasAudio = Boolean(narration);
  const layered = hasOverlayLayers(job);
  const completed = layered
    ? {
        ...job,
        output: mp4,
        baseOutput: mp4,
        bakedCaptions: false,
        bakedOtherText: false,
        hasAudio
      }
    : { ...job, output: mp4, hasAudio };
  stopRender.hidden = true;
  window.dispatchEvent(new CustomEvent('mp4-rendered', {
    detail: {
      id: completed.id,
      blob: mp4,
      name: exportName(completed, 'mp4'),
      html: completed.html || null,
      htmlName: completed.html?.name || '',
      hasAudio
    }
  }));
  try {
    // Keep saved base video frame batches for layered jobs so final MP4 baking never re-renders HTML.
    if (layered) await saveJob(completed);
    else await resetJob(completed);
  } catch (error) {
    showDownload(completed);
    saved.textContent = 'MP4 is ready to download. Browser storage could not keep a copy.';
    saved.dataset.severity = 'error';
    console.info('Could not keep the finished MP4 in browser storage.', error);
    return;
  }
  showDownload(completed);
}

function showRecovery(job) {
  recoveryJob = job;
  recovery.hidden = false;
  delete recovery.dataset.single;
  restart.hidden = false;
  savedPoint(job);
  savedSources.textContent += ' · Retry uses these files.';
  if (job.speechPending) savedSources.textContent += ' · Retry uses pause-based caption timing.';
  resume.textContent = job.nextFrame ? 'Retry from saved point' : 'Retry render';
  showSubtitles(job);
}

function clearRecovery() {
  recoveryJob = undefined;
  retrySelectedFile = false;
  recovery.hidden = true;
  savedSources.hidden = true;
  saved.textContent = '';
  delete saved.dataset.severity;
}

async function withRenderLock(jobId, work, { selected = false, expected } = {}) {
  if (busy) return;
  busy = true;
  settings.disabled = true;
  resume.disabled = true;
  restart.disabled = true;
  let activeJob;
  let checkpoint;
  try {
    if (!navigator.locks) throw new Error('Use a current version of Chrome or Edge for saved renders.');
    await navigator.locks.request(renderLock(jobId), { ifAvailable: true }, async (lock) => {
      if (!lock) throw new RenderBusyError('This saved render is already open in another tab. Open that tab for its progress, or render a new file here.');
      try {
        await work((job) => {
          activeJob = job;
          rememberJob(job.id);
        });
      } catch (error) {
        if (activeJob) {
          const persisted = await loadJob(activeJob.id).catch(() => null);
          if (persisted && !persisted.output) checkpoint = persisted;
        }
        throw error;
      }
    });
  } catch (error) {
    const stoppedAt = progressArea.dataset.state === 'running' ? status.textContent : '';
    const message = error.name === 'QuotaExceededError'
      ? 'Browser storage is full. Free some space, then retry.'
      : error.message;
    clearRecovery();
    shownProgress = 0;
    progress.value = 0;
    progressArea.dataset.state = 'stopped';
    report(message || 'The render could not complete.', checkpoint?.frameCount
      ? videoProgress(checkpoint.nextFrame, checkpoint.frameCount) : 0);
    if (checkpoint) {
      showRecovery(checkpoint);
    } else if ((error instanceof RenderBusyError && (selected || expected)) ||
               (selected && error.name === 'QuotaExceededError')) {
      retrySelectedFile = selected;
      recoveryJob = expected;
      recovery.hidden = false;
      recovery.dataset.single = '';
      restart.hidden = true;
      resume.textContent = selected ? 'Retry selected file' : 'Retry saved render';
    }
    activity.hidden = !stoppedAt;
    if (stoppedAt) activity.textContent = 'Stopped during: ' + stoppedAt.replace(/…$/, '');
  } finally {
    busy = false;
    renderController = undefined;
    stopRender.hidden = true;
    settings.disabled = false;
    resume.disabled = false;
    restart.disabled = false;
  }
}

async function startRender(job) {
  renderController = new AbortController();
  stopRender.disabled = false;
  stopRender.hidden = false;
  shownProgress = 0;
  progress.value = 0;
  clearRecovery();
  activity.hidden = true;
  progressArea.dataset.state = 'running';
  hideSubtitles(!download.hidden);
  clearDownload(download, true);
  report('Preparing the render…', job.frameCount ? videoProgress(job.nextFrame, job.frameCount) : 0);
  let retriedCheckpoint = false;
  while (true) {
    try {
      await runJob(job);
      return;
    } catch (error) {
      renderController.signal.throwIfAborted();
      if (!(error instanceof FrameCaptureError || error instanceof VideoEncodingError || error instanceof RenderTimeout)) throw error;
      const checkpoint = await loadJob(job.id);
      if (!checkpoint) throw error;
      if (error instanceof FrameCaptureError && !checkpoint.useJpeg && job.sourceType !== 'video') {
        checkpoint.useJpeg = true;
        report('Frame capture stopped. Retrying in compatibility mode…', shownProgress, true);
      } else if (error instanceof VideoEncodingError && !checkpoint.nextFrame && !checkpoint.preferSoftware) {
        checkpoint.preferSoftware = true;
        delete checkpoint.video;
        report('Video encoding stopped. Retrying with software encoding…', shownProgress, true);
      } else if (!retriedCheckpoint && (error instanceof RenderTimeout ||
          (error instanceof VideoEncodingError && checkpoint.nextFrame))) {
        retriedCheckpoint = true;
        report('Render stalled. Retrying from the last checkpoint…', shownProgress, true);
      } else {
        throw error;
      }
      await saveJob(checkpoint);
      job = checkpoint;
    }
  }
}

function clearProjectDisplay() {
  pastedSource.hidden = true;
  for (const url of downloads) URL.revokeObjectURL(url);
  downloads.clear();
  exportList.replaceChildren();
  exportList.hidden = true;
  clearDownload(download);
  hideSubtitles();
  progressArea.hidden = true;
  clearRecovery();
}

sourceInput.addEventListener('change', () => {
  clearProjectDisplay();
  sourceInput.required = true;
  aspectRatio.value = 'auto';
  void inspectSource(sourceInput.files[0]);
});

document.querySelector('#paste-html').addEventListener('click', () => {
  htmlCode.value = '';
  pasteDialog.showModal();
});
document.querySelector('#paste-cancel').addEventListener('click', () => pasteDialog.close());
document.querySelector('#paste-form').addEventListener('submit', (event) => {
  event.preventDefault();
  const code = htmlCode.value.trim();
  if (!code) {
    htmlCode.value = '';
    htmlCode.reportValidity();
    return;
  }
  clearProjectDisplay();
  sourceInput.value = '';
  sourceInput.required = false;
  aspectRatio.value = 'auto';
  const title = code.match(/<title\b[^>]*>([^<]*)<\/title\s*>/i)?.[1]?.slice(0, 120);
  const file = new File([code], (filenameStem(title) || 'Pasted HTML') + '.html', { type: 'text/html' });
  pastedSource.textContent = 'Pasted HTML: ' + file.name;
  pastedSource.hidden = false;
  pasteDialog.close();
  htmlCode.value = '';
  void inspectSource(file);
});

sourceVideo.addEventListener('change', updateSourceSelection);

form.addEventListener('submit', (event) => {
  event.preventDefault();
  const { audio, language, resolution, fps, captions, otherText, speedPreset, autoSrt } = form.elements;
  const sourceIndex = sourceVideo.selectedIndex;
  const selected = detectedVideos[sourceIndex];
  if (!sourceFile || !selected?.supported) return;
  const allowDuration = selected.needsDuration || selected.type === 'dom';
  if (allowDuration && durationInput.value && !durationInput.reportValidity()) return;
  if (selected.needsDuration && !durationInput.reportValidity()) return;
  const parsedDuration = allowDuration && durationInput.value ? durationInput.valueAsNumber : undefined;
  const job = {
    id: crypto.randomUUID(), html: sourceFile, voice: audio.files[0],
    sourceIndex, sourceKey: selected.sourceKey, sourceType: selected.type,
    variantId: selected.variantId,
    durationOverride: parsedDuration,
    aspectRatio: aspectRatio.value === 'auto' ? sourceRatio(selected) : aspectRatio.value,
    aspectMode: aspectRatio.value,
    language: language.value, resolution: resolution.value, fps: Number(fps.value),
    captionsEnabled: captions.value === 'on',
    otherTextEnabled: otherText ? otherText.value === 'on' : true,
    speedPreset: speedPreset?.value || 'balanced',
    autoSrt: autoSrt ? autoSrt.checked : true,
    nextFrame: 0
  };
  void withRenderLock(job.id, async (accept) => {
    await resetJob(job, true);
    accept(job);
    const previous = lastStartedJob;
    lastStartedJob = job.id;
    if (previous) {
      void navigator.locks.request(renderLock(previous), { ifAvailable: true }, (lock) =>
        lock ? removeCompletedJob(previous) : undefined).catch(() => {});
    }
    void navigator.storage?.persist?.().catch(() => {});
    await startRender(job);
  }, { selected: true });
});

resume.addEventListener('click', () => {
  if (retrySelectedFile) {
    form.requestSubmit();
    return;
  }
  const expected = recoveryJob;
  if (!expected) return;
  void withRenderLock(expected.id, async (accept) => {
    const job = await loadJob(expected.id);
    if (!job) throw new Error('This saved render is no longer available. Select your HTML to start a new render.');
    if (job.output) {
      clearRecovery();
      return showDownload(job);
    }
    accept(job);
    await startRender(job);
  }, { expected });
});

restart.addEventListener('click', () => {
  const expected = recoveryJob;
  if (!expected) return;
  void withRenderLock(expected.id, async (accept) => {
    const current = await loadJob(expected.id);
    if (!current) throw new Error('This saved render is no longer available. Select your HTML to start a new render.');
    const { id, html, voice, language, resolution, fps, captionsEnabled, otherTextEnabled, speedPreset, autoSrt, sourceIndex, sourceKey, sourceType,
      variantId, aspectRatio, aspectMode, durationOverride } = current;
    const job = { id, html, voice, language, resolution, fps, captionsEnabled, otherTextEnabled: otherTextEnabled !== false, speedPreset, autoSrt, sourceIndex, sourceKey, sourceType,
      variantId, aspectRatio, aspectMode, durationOverride, nextFrame: 0 };
    await resetJob(job);
    accept(job);
    await startRender(job);
  }, { expected });
});

async function showSavedProject(job) {
  rememberJob(job.id);
  form.elements.language.value = job.language;
  form.elements.resolution.value = job.resolution;
  form.elements.fps.value = String(job.fps);
  form.elements.captions.value = job.captionsEnabled === false ? 'off' : 'on';
  if (form.elements.otherText) form.elements.otherText.value = job.otherTextEnabled === false ? 'off' : 'on';
  if (form.elements.speedPreset && job.speedPreset) form.elements.speedPreset.value = job.speedPreset;
  if (form.elements.autoSrt) form.elements.autoSrt.checked = job.autoSrt !== false;
  aspectRatio.value = job.aspectMode ?? job.aspectRatio ?? 'auto';
  sourceInput.required = false;
  await inspectSource(job.html, job);
  if (job.output) {
    showDownload(job);
  } else {
    shownProgress = 0;
    progressArea.dataset.state = 'stopped';
    report(job.speechPending ? 'Caption matching was interrupted. Retry to continue.' : 'A saved render is available.',
      job.frameCount ? videoProgress(job.nextFrame, job.frameCount) : 0);
    showRecovery(job);
  }
}

function startNewProject() {
  if (currentJobId) previousJobId = currentJobId;
  if (previousJobId) {
    try { sessionStorage.setItem(previousJobKey, previousJobId); } catch {}
  }
  restoreProject.hidden = !previousJobId;
  lastStartedJob = undefined;
  rememberJob('new');
  form.reset();
  sourceInput.required = true;
  clearProjectDisplay();
  void inspectSource();
  sourceInput.focus();
}

const newProjectDialog = document.querySelector('#new-project-dialog');
const skipNewProjectConfirmation = document.querySelector('#skip-new-project-confirmation');
const newProjectConfirmationKey = 'html-mp4-skip-new-project-confirmation';
let skipNewProjectAlert = false;
try { skipNewProjectAlert = localStorage.getItem(newProjectConfirmationKey) === 'true'; } catch {}

document.querySelector('#new-project').addEventListener('click', () => {
  if (skipNewProjectAlert) return startNewProject();
  skipNewProjectConfirmation.checked = false;
  newProjectDialog.showModal();
});

document.querySelector('#new-project-cancel').addEventListener('click', () => newProjectDialog.close());
document.querySelector('#new-project-form').addEventListener('submit', (event) => {
  event.preventDefault();
  if (skipNewProjectConfirmation.checked) {
    skipNewProjectAlert = true;
    try { localStorage.setItem(newProjectConfirmationKey, 'true'); } catch {}
  }
  newProjectDialog.close();
  startNewProject();
});

restoreProject.addEventListener('click', async () => {
  settings.disabled = true;
  try {
    const job = await loadJob(previousJobId);
    if (!job) throw new Error('The previous saved render is unavailable.');
    form.reset();
    clearProjectDisplay();
    await showSavedProject(job);
  } catch (error) {
    progressArea.dataset.state = 'stopped';
    report(error.message, 0);
  } finally {
    settings.disabled = false;
  }
});

try {
  try { previousJobId = sessionStorage.getItem(previousJobKey); } catch {}
  restoreProject.hidden = !previousJobId;
  const job = await recoverTabJob();
  if (job) await showSavedProject(job);
} catch (error) {
  progressArea.dataset.state = 'stopped';
  report('Browser storage is unavailable. ' + (error.message || ''));
} finally {
  settings.disabled = false;
}
