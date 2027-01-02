import { findActiveSprite } from './bake-mp4.mjs';

function formatTime(sec) {
  const s = Number.isFinite(sec) && sec > 0 ? Math.floor(sec) : 0;
  const hrs = Math.floor(s / 3600);
  const mins = Math.floor((s % 3600) / 60);
  const secs = s % 60;
  return hrs > 0
    ? hrs + ':' + String(mins).padStart(2, '0') + ':' + String(secs).padStart(2, '0')
    : mins + ':' + String(secs).padStart(2, '0');
}

function setRangeFill(input, pct) {
  const clamped = Math.max(0, Math.min(100, Number(pct) || 0));
  input.style.setProperty('--rp-pct', clamped.toFixed(1) + '%');
}

const PLAY_SVG = '<svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor" aria-hidden="true"><path d="M7 4v16l13-8z"/></svg>';
const PAUSE_SVG = '<svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor" aria-hidden="true"><path d="M6 4h4v16H6zm8 0h4v16h-4z"/></svg>';
const VOL_SVG = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M11 5 6 9H2v6h4l5 4V5z"/><path d="M15.5 8.5a5 5 0 0 1 0 7M19 5a9 9 0 0 1 0 14"/></svg>';
const MUTE_SVG = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M11 5 6 9H2v6h4l5 4V5z"/><path d="m22 9-6 6m0-6 6 6"/></svg>';

export function createRenderPreview(rootEl) {
  const bodyEl = rootEl.querySelector('#rp-body');
  const titleEl = rootEl.querySelector('#rp-title');
  const metaEl = rootEl.querySelector('#rp-meta');
  const badgeEl = rootEl.querySelector('#rp-audio-badge');
  const toggleBtn = rootEl.querySelector('#rp-toggle');
  const stageEl = rootEl.querySelector('#rp-stage');
  const video = rootEl.querySelector('#rp-video');
  const overlayCanvas = rootEl.querySelector('#rp-overlay');
  const overlayCtx = overlayCanvas?.getContext('2d') || null;
  const errorEl = rootEl.querySelector('#rp-error');
  const playBtn = rootEl.querySelector('#rp-play');
  const backBtn = rootEl.querySelector('#rp-back');
  const fwdBtn = rootEl.querySelector('#rp-fwd');
  const seek = rootEl.querySelector('#rp-seek');
  const timeEl = rootEl.querySelector('#rp-time');
  const muteBtn = rootEl.querySelector('#rp-mute');
  const volume = rootEl.querySelector('#rp-volume');
  const volLabel = rootEl.querySelector('#rp-vol-label');
  const meterFill = rootEl.querySelector('#rp-meter-fill');
  const speed = rootEl.querySelector('#rp-speed');
  const fsBtn = rootEl.querySelector('#rp-fullscreen');
  const textBarEl = rootEl.querySelector('#rp-text-bar');
  const capBtn = rootEl.querySelector('#rp-captions-toggle');
  const textBtn = rootEl.querySelector('#rp-text-toggle');
  const rerenderBtn = rootEl.querySelector('#rp-rerender');
  const textNoteEl = rootEl.querySelector('#rp-text-note');

  let scrubbing = false;
  let currentSrc = '';
  let hasAudioHint = null;
  let audioConfirmed = false;
  let audioCtx = null;
  let analyser = null;
  let analyserData = null;
  let meterRaf = 0;
  let overlayRaf = 0;
  let overlayVfcId = 0;
  let lastVolume = 1;
  let renderedCaptions = true;
  let renderedOtherText = true;
  let draftCaptions = true;
  let draftOtherText = true;
  let canRerender = false;
  let layeredMode = false;
  let overlayLayers = null;
  let onApplyLayeredOutput = null;
  let onApplyTextSettings = null;
  let baking = false;
  const spriteCache = new Map();
  const spritePending = new Set();

  function setAudioBadge(state, label) {
    if (!badgeEl) return;
    badgeEl.dataset.state = state;
    badgeEl.textContent = label;
  }

  function updatePlayButton() {
    if (!playBtn) return;
    const playing = !video.paused && !video.ended;
    playBtn.innerHTML = playing ? PAUSE_SVG : PLAY_SVG;
    playBtn.setAttribute('aria-label', playing ? 'Pause preview' : 'Play preview');
    playBtn.title = playing ? 'Pause' : 'Play';
  }

  function updateMuteButton() {
    if (!muteBtn) return;
    const muted = video.muted || video.volume === 0;
    muteBtn.innerHTML = muted ? MUTE_SVG : VOL_SVG;
    muteBtn.setAttribute('aria-label', muted ? 'Unmute preview' : 'Mute preview');
    muteBtn.title = muted ? 'Unmute' : 'Mute';
    const pct = muted ? 0 : Math.round(video.volume * 100);
    if (volume && document.activeElement !== volume) volume.value = String(pct);
    if (volume) setRangeFill(volume, pct);
    if (volLabel) volLabel.textContent = pct + '%';
  }

  function updateSeekUI() {
    const dur = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : 0;
    const cur = Number.isFinite(video.currentTime) ? video.currentTime : 0;
    if (!scrubbing && seek) {
      const pct = dur > 0 ? (cur / dur) * 100 : 0;
      seek.value = String(Math.round((dur > 0 ? cur / dur : 0) * 1000));
      setRangeFill(seek, pct);
    }
    if (timeEl) timeEl.textContent = formatTime(cur) + ' / ' + formatTime(dur);
  }

  function updateMeta() {
    const dur = Number.isFinite(video.duration) && video.duration > 0 ? formatTime(video.duration) : '0:00';
    const dims = video.videoWidth > 0 && video.videoHeight > 0
      ? video.videoWidth + '×' + video.videoHeight + ' · '
      : '';
    if (metaEl) metaEl.textContent = dims + dur;
  }

  function inspectAudioTrack() {
    if (audioConfirmed) return;
    const tracks = video.audioTracks;
    if (tracks && tracks.length > 0) {
      audioConfirmed = true;
      setAudioBadge('ok', 'Audio ready');
      return;
    }
    if (video.mozHasAudio === true || (video.webkitAudioDecodedByteCount || 0) > 0) {
      audioConfirmed = true;
      setAudioBadge('ok', 'Audio OK');
      return;
    }
    if (video.mozHasAudio === false) {
      setAudioBadge('none', 'No audio');
      return;
    }
    if (hasAudioHint === true) setAudioBadge('ok', 'Voice attached');
    else if (hasAudioHint === false) setAudioBadge('none', 'No audio');
    else setAudioBadge('check', 'Check audio');
  }

  function ensureAudioMeter() {
    if (analyser || typeof AudioContext === 'undefined') return;
    try {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) return;
      audioCtx = new Ctx();
      const source = audioCtx.createMediaElementSource(video);
      analyser = audioCtx.createAnalyser();
      analyser.fftSize = 128;
      analyserData = new Uint8Array(analyser.frequencyBinCount);
      source.connect(analyser);
      analyser.connect(audioCtx.destination);
    } catch {
      // If Web Audio hooking is unavailable, native <video> audio keeps playing unaffected.
      analyser = null;
    }
  }

  function stopMeterLoop() {
    if (meterRaf) {
      cancelAnimationFrame(meterRaf);
      meterRaf = 0;
    }
    if (meterFill) meterFill.style.width = '0%';
  }

  function tickMeter() {
    meterRaf = 0;
    if (video.paused || video.ended) {
      if (meterFill) meterFill.style.width = '0%';
      return;
    }
    inspectAudioTrack();
    if (analyser && analyserData && meterFill) {
      analyser.getByteTimeDomainData(analyserData);
      let sum = 0;
      for (let i = 0; i < analyserData.length; i++) {
        const v = (analyserData[i] - 128) / 128;
        sum += v * v;
      }
      const rms = Math.sqrt(sum / analyserData.length);
      const level = Math.min(100, Math.round(rms * 280));
      meterFill.style.width = level + '%';
      if (level > 3 && !audioConfirmed) {
        audioConfirmed = true;
        setAudioBadge('ok', 'Audio playing');
      }
    }
    meterRaf = requestAnimationFrame(tickMeter);
  }

  function clearSpriteCache() {
    for (const img of spriteCache.values()) {
      try { img?.close?.(); } catch {}
    }
    spriteCache.clear();
    spritePending.clear();
  }

  function decodeBlob(blob) {
    if (!blob) return Promise.resolve(null);
    if (typeof createImageBitmap === 'function') {
      return createImageBitmap(blob).catch(() => null);
    }
    return new Promise((resolve) => {
      const url = URL.createObjectURL(blob);
      const img = new Image();
      img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
      img.onerror = () => { URL.revokeObjectURL(url); resolve(null); };
      img.src = url;
    });
  }

  function ensureSprite(sprite) {
    if (!sprite?.blob) return null;
    if (spriteCache.has(sprite.blob)) return spriteCache.get(sprite.blob);
    if (!spritePending.has(sprite.blob)) {
      spritePending.add(sprite.blob);
      const targetLayers = overlayLayers;
      decodeBlob(sprite.blob).then((img) => {
        spritePending.delete(sprite.blob);
        if (!img) return;
        if (overlayLayers !== targetLayers) { try { img.close?.(); } catch {} return; }
        spriteCache.set(sprite.blob, img);
        drawOverlayFrame(video.currentTime || 0);
      });
    }
    return null;
  }

  function predecodeSprites(layers) {
    if (!layers) return;
    const all = [...(layers.otherText || []), ...(layers.caption || [])];
    for (const s of all) ensureSprite(s);
  }

  function positionOverlay() {
    if (!overlayCanvas || !stageEl) return;
    if (!layeredMode || !overlayLayers) {
      overlayCanvas.hidden = true;
      overlayCanvas.style.width = '0px';
      overlayCanvas.style.height = '0px';
      return;
    }
    const stageRect = stageEl.getBoundingClientRect();
    const videoRect = video.getBoundingClientRect();
    const vw = video.videoWidth || (overlayLayers.drawW ? Math.round(overlayLayers.drawW + (overlayLayers.offsetX || 0) * 2) : overlayLayers.stageW) || 1280;
    const vh = video.videoHeight || (overlayLayers.drawH ? Math.round(overlayLayers.drawH + (overlayLayers.offsetY || 0) * 2) : overlayLayers.stageH) || 720;
    if (overlayCanvas.width !== vw || overlayCanvas.height !== vh) {
      overlayCanvas.width = vw;
      overlayCanvas.height = vh;
    }
    if (videoRect.width <= 0 || videoRect.height <= 0) {
      overlayCanvas.hidden = true;
      return;
    }
    const boxAspect = videoRect.width / videoRect.height;
    const vidAspect = vw / vh;
    let renderW = videoRect.width;
    let renderH = videoRect.height;
    let renderLeft = videoRect.left - stageRect.left;
    let renderTop = videoRect.top - stageRect.top;
    if (vidAspect > boxAspect) {
      renderH = videoRect.width / vidAspect;
      renderTop += (videoRect.height - renderH) / 2;
    } else {
      renderW = videoRect.height * vidAspect;
      renderLeft += (videoRect.width - renderW) / 2;
    }
    if (overlayCanvas.width !== vw || overlayCanvas.height !== vh) {
      overlayCanvas.width = vw;
      overlayCanvas.height = vh;
    }
    overlayCanvas.style.left = renderLeft.toFixed(2) + 'px';
    overlayCanvas.style.top = renderTop.toFixed(2) + 'px';
    overlayCanvas.style.width = renderW.toFixed(2) + 'px';
    overlayCanvas.style.height = renderH.toFixed(2) + 'px';
    overlayCanvas.hidden = false;
  }

  function drawOverlayFrame(timeSec = video.currentTime || 0) {
    if (!overlayCanvas || !overlayCtx) return;
    if (!layeredMode || !overlayLayers) {
      overlayCtx.clearRect(0, 0, overlayCanvas.width, overlayCanvas.height);
      overlayCanvas.hidden = true;
      return;
    }
    const ow = overlayCanvas.width;
    const oh = overlayCanvas.height;
    if (!ow || !oh) {
      positionOverlay();
      if (!overlayCanvas.width || !overlayCanvas.height) return;
    }
    const w = overlayCanvas.width;
    const h = overlayCanvas.height;
    overlayCtx.clearRect(0, 0, w, h);
    const sx = (overlayLayers.drawW || w) / (overlayLayers.stageW || w);
    const sy = (overlayLayers.drawH || h) / (overlayLayers.stageH || h);
    const ox = overlayLayers.offsetX || 0;
    const oy = overlayLayers.offsetY || 0;
    const t = Number.isFinite(timeSec) && timeSec >= 0 ? timeSec : 0;
    if (draftOtherText) {
      const textSprite = findActiveSprite(overlayLayers.otherText, t);
      if (textSprite) {
        const img = ensureSprite(textSprite);
        if (img) overlayCtx.drawImage(img, ox + textSprite.x * sx, oy + textSprite.y * sy, textSprite.w * sx, textSprite.h * sy);
      }
    }
    if (draftCaptions) {
      const capSprite = findActiveSprite(overlayLayers.caption, t);
      if (capSprite) {
        const img = ensureSprite(capSprite);
        if (img) overlayCtx.drawImage(img, ox + capSprite.x * sx, oy + capSprite.y * sy, capSprite.w * sx, capSprite.h * sy);
      }
    }
  }

  function stopOverlayLoop() {
    if (overlayRaf) {
      cancelAnimationFrame(overlayRaf);
      overlayRaf = 0;
    }
    if (overlayVfcId && typeof video.cancelVideoFrameCallback === 'function') {
      try { video.cancelVideoFrameCallback(overlayVfcId); } catch {}
      overlayVfcId = 0;
    }
  }

  function startOverlayLoop() {
    stopOverlayLoop();
    if (!layeredMode || !overlayLayers) return;
    if (typeof video.requestVideoFrameCallback === 'function') {
      const onFrame = (_now, metadata) => {
        overlayVfcId = 0;
        drawOverlayFrame(metadata?.mediaTime ?? video.currentTime ?? 0);
        if (!video.paused && !video.ended && layeredMode) {
          overlayVfcId = video.requestVideoFrameCallback(onFrame);
        }
      };
      overlayVfcId = video.requestVideoFrameCallback(onFrame);
      return;
    }
    const tick = () => {
      overlayRaf = 0;
      drawOverlayFrame(video.currentTime || 0);
      if (!video.paused && !video.ended && layeredMode) {
        overlayRaf = requestAnimationFrame(tick);
      }
    };
    overlayRaf = requestAnimationFrame(tick);
  }

  const resizeObserver = typeof ResizeObserver === 'function'
    ? new ResizeObserver(() => {
        if (!layeredMode) return;
        positionOverlay();
        drawOverlayFrame(video.currentTime || 0);
      })
    : null;
  if (resizeObserver && stageEl) resizeObserver.observe(stageEl);
  window.addEventListener('resize', () => {
    if (!layeredMode) return;
    positionOverlay();
    drawOverlayFrame(video.currentTime || 0);
  });
  document.addEventListener('fullscreenchange', () => {
    if (!layeredMode) return;
    positionOverlay();
    drawOverlayFrame(video.currentTime || 0);
  });

  async function togglePlay() {
    if (!currentSrc) return;
    if (video.paused || video.ended) {
      ensureAudioMeter();
      if (audioCtx?.state === 'suspended') {
        audioCtx.resume().catch(() => {});
      }
      try {
        await video.play();
      } catch {}
    } else {
      video.pause();
    }
  }

  if (playBtn) playBtn.onclick = () => { void togglePlay(); };
  video.onclick = () => { void togglePlay(); };
  if (backBtn) backBtn.onclick = () => {
    video.currentTime = Math.max(0, (video.currentTime || 0) - 5);
    updateSeekUI();
    drawOverlayFrame(video.currentTime || 0);
  };
  if (fwdBtn) fwdBtn.onclick = () => {
    const dur = Number.isFinite(video.duration) ? video.duration : Infinity;
    video.currentTime = Math.min(dur, (video.currentTime || 0) + 5);
    updateSeekUI();
    drawOverlayFrame(video.currentTime || 0);
  };

  if (seek) {
    const applyScrub = () => {
      const dur = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : 0;
      const ratio = Number(seek.value) / 1000;
      setRangeFill(seek, ratio * 100);
      if (dur > 0) {
        const t = Math.min(dur, Math.max(0, ratio * dur));
        video.currentTime = t;
        if (timeEl) timeEl.textContent = formatTime(t) + ' / ' + formatTime(dur);
        drawOverlayFrame(t);
      }
    };
    seek.addEventListener('pointerdown', () => { scrubbing = true; });
    seek.addEventListener('input', () => { scrubbing = true; applyScrub(); });
    const endScrub = () => { scrubbing = false; updateSeekUI(); };
    seek.addEventListener('change', endScrub);
    seek.addEventListener('pointerup', endScrub);
    seek.addEventListener('pointercancel', endScrub);
  }

  if (muteBtn) {
    muteBtn.onclick = () => {
      if (video.muted || video.volume === 0) {
        video.muted = false;
        video.volume = lastVolume > 0 ? lastVolume : 1;
      } else {
        lastVolume = video.volume || 1;
        video.muted = true;
      }
      updateMuteButton();
    };
  }
  if (volume) {
    volume.addEventListener('input', () => {
      const v = Math.max(0, Math.min(1, Number(volume.value) / 100));
      video.volume = v;
      video.muted = v === 0;
      if (v > 0) lastVolume = v;
      setRangeFill(volume, v * 100);
      if (volLabel) volLabel.textContent = Math.round(v * 100) + '%';
      updateMuteButton();
    });
  }
  if (speed) {
    speed.onchange = () => {
      const r = Number(speed.value) || 1;
      video.playbackRate = r;
    };
  }
  if (fsBtn) {
    fsBtn.onclick = () => {
      if (document.fullscreenElement === stageEl) {
        document.exitFullscreen?.().catch(() => {});
      } else if (stageEl?.requestFullscreen) {
        stageEl.requestFullscreen().catch(() => { video.requestFullscreen?.().catch(() => {}); });
      } else if (video.requestFullscreen) {
        video.requestFullscreen().catch(() => {});
      } else if (video.webkitEnterFullscreen) {
        try { video.webkitEnterFullscreen(); } catch {}
      }
    };
  }
  function updateTextControls() {
    if (!textBarEl) return;
    const showBar = layeredMode || canRerender;
    textBarEl.hidden = !showBar;
    if (!showBar) return;
    if (capBtn) {
      capBtn.setAttribute('aria-pressed', String(draftCaptions));
      const label = capBtn.querySelector('.rp-pill-label');
      if (label) label.textContent = draftCaptions ? 'Captions: On' : 'Captions: Off';
      else capBtn.textContent = draftCaptions ? 'Captions: On' : 'Captions: Off';
    }
    if (textBtn) {
      textBtn.setAttribute('aria-pressed', String(draftOtherText));
      const label = textBtn.querySelector('.rp-pill-label');
      if (label) label.textContent = draftOtherText ? 'Other text: On' : 'Other text: Off';
      else textBtn.textContent = draftOtherText ? 'Other text: On' : 'Other text: Off';
    }
    const dirty = draftCaptions !== renderedCaptions || draftOtherText !== renderedOtherText;
    if (rerenderBtn) {
      rerenderBtn.disabled = baking || !dirty;
      rerenderBtn.dataset.dirty = dirty ? 'true' : 'false';
      if (baking) rerenderBtn.textContent = 'Saving…';
      else if (layeredMode) rerenderBtn.textContent = dirty ? 'Save Final MP4' : 'Saved in MP4';
      else rerenderBtn.textContent = dirty ? 'Apply & Re-render MP4' : 'Matches MP4';
    }
    if (textNoteEl) {
      if (layeredMode) {
        textNoteEl.textContent = dirty
          ? 'Instant preview active — click Save Final MP4 (no re-render).'
          : 'Live preview — toggle Captions/Text anytime with no re-render.';
      } else {
        textNoteEl.textContent = dirty
          ? 'Changes pending — re-render updates the final MP4 download.'
          : 'Current MP4 matches these settings.';
      }
      textNoteEl.dataset.dirty = dirty ? 'true' : 'false';
    }
  }

  if (capBtn) {
    capBtn.onclick = () => {
      draftCaptions = !draftCaptions;
      updateTextControls();
      if (layeredMode) drawOverlayFrame(video.currentTime || 0);
    };
  }
  if (textBtn) {
    textBtn.onclick = () => {
      draftOtherText = !draftOtherText;
      updateTextControls();
      if (layeredMode) drawOverlayFrame(video.currentTime || 0);
    };
  }
  if (rerenderBtn) {
    rerenderBtn.onclick = () => {
      if (baking) return;
      if (draftCaptions === renderedCaptions && draftOtherText === renderedOtherText) return;
      if (layeredMode && onApplyLayeredOutput) {
        baking = true;
        updateTextControls();
        void onApplyLayeredOutput({ captionsEnabled: draftCaptions, otherTextEnabled: draftOtherText })
          .catch(() => {})
          .finally(() => {
            baking = false;
            updateTextControls();
          });
        return;
      }
      if (!onApplyTextSettings) return;
      video.pause();
      rerenderBtn.disabled = true;
      rerenderBtn.textContent = 'Starting…';
      onApplyTextSettings({ captionsEnabled: draftCaptions, otherTextEnabled: draftOtherText });
    };
  }

  if (toggleBtn && bodyEl) {
    toggleBtn.onclick = () => {
      const nextHidden = !bodyEl.hidden;
      bodyEl.hidden = nextHidden;
      toggleBtn.textContent = nextHidden ? 'Show player' : 'Hide';
      toggleBtn.setAttribute('aria-expanded', String(!nextHidden));
      if (nextHidden) {
        video.pause();
        stopOverlayLoop();
      } else if (layeredMode) {
        positionOverlay();
        drawOverlayFrame(video.currentTime || 0);
      }
    };
  }

  video.addEventListener('loadedmetadata', () => {
    if (errorEl) errorEl.hidden = true;
    video.playbackRate = Number(speed?.value) || 1;
    updateMeta();
    updateSeekUI();
    inspectAudioTrack();
    if (layeredMode) {
      positionOverlay();
      drawOverlayFrame(video.currentTime || 0);
    }
  });
  video.addEventListener('durationchange', () => { updateMeta(); updateSeekUI(); });
  video.addEventListener('timeupdate', () => {
    updateSeekUI();
    inspectAudioTrack();
    if (layeredMode) drawOverlayFrame(video.currentTime || 0);
  });
  video.addEventListener('seeked', () => {
    if (layeredMode) drawOverlayFrame(video.currentTime || 0);
  });
  video.addEventListener('play', () => {
    updatePlayButton();
    if (!meterRaf) meterRaf = requestAnimationFrame(tickMeter);
    if (layeredMode) startOverlayLoop();
  });
  video.addEventListener('pause', () => {
    updatePlayButton();
    stopMeterLoop();
    stopOverlayLoop();
    if (layeredMode) drawOverlayFrame(video.currentTime || 0);
  });
  video.addEventListener('ended', () => {
    updatePlayButton();
    stopMeterLoop();
    stopOverlayLoop();
    updateSeekUI();
    if (layeredMode) drawOverlayFrame(video.currentTime || 0);
  });
  video.addEventListener('volumechange', updateMuteButton);
  video.addEventListener('error', () => {
    if (!currentSrc || !errorEl) return;
    errorEl.textContent = 'Could not play this MP4 in this browser. Try downloading it or checking H.264/AAC codec.';
    errorEl.hidden = false;
    setAudioBadge('error', 'Playback error');
  });

  // Pause preview when navigating to another tab (#youtube / #preview / #connect).
  window.addEventListener('hashchange', () => {
    const h = location.hash;
    if (h && h !== '#home' && !video.paused) video.pause();
  });

  updatePlayButton();
  updateMuteButton();
  setRangeFill(seek, 0);

  return {
    show({
      src,
      name = 'rendered.mp4',
      hasAudioHint: audioHint = null,
      captionsEnabled = true,
      otherTextEnabled = true,
      bakedCaptions,
      bakedOtherText,
      overlayLayers: layers = null,
      canRerender: allowRerender = false,
      onApplyLayeredOutput: layeredCb = null,
      onApplyTextSettings: applyCb = null
    } = {}) {
      if (!src) return;
      stopOverlayLoop();
      clearSpriteCache();
      currentSrc = src;
      hasAudioHint = audioHint;
      audioConfirmed = false;
      overlayLayers = layers && (layers.caption?.length || layers.otherText?.length) ? layers : null;
      layeredMode = Boolean(overlayLayers && layeredCb);
      onApplyLayeredOutput = layeredCb;
      renderedCaptions = bakedCaptions !== undefined ? Boolean(bakedCaptions) : Boolean(captionsEnabled);
      renderedOtherText = bakedOtherText !== undefined ? Boolean(bakedOtherText) : Boolean(otherTextEnabled);
      draftCaptions = Boolean(captionsEnabled);
      draftOtherText = Boolean(otherTextEnabled);
      canRerender = Boolean(allowRerender && applyCb);
      onApplyTextSettings = applyCb;
      baking = false;
      if (titleEl) titleEl.textContent = name;
      if (metaEl) metaEl.textContent = 'Loading…';
      if (errorEl) errorEl.hidden = true;
      if (bodyEl) bodyEl.hidden = false;
      if (toggleBtn) {
        toggleBtn.textContent = 'Hide';
        toggleBtn.setAttribute('aria-expanded', 'true');
      }
      if (audioHint === true) setAudioBadge('ok', 'Voice attached');
      else if (audioHint === false) setAudioBadge('none', 'No audio');
      else setAudioBadge('check', 'Checking audio…');
      if (seek) { seek.value = '0'; setRangeFill(seek, 0); }
      if (timeEl) timeEl.textContent = '0:00 / 0:00';
      if (video.src !== src) {
        video.src = src;
        video.load();
      }
      updatePlayButton();
      updateMuteButton();
      updateTextControls();
      rootEl.hidden = false;
      if (layeredMode) {
        predecodeSprites(overlayLayers);
        positionOverlay();
        drawOverlayFrame(0);
      } else if (overlayCanvas) {
        overlayCanvas.hidden = true;
      }
    },
    setBakedState({ captionsEnabled, otherTextEnabled } = {}) {
      if (captionsEnabled !== undefined) renderedCaptions = Boolean(captionsEnabled);
      if (otherTextEnabled !== undefined) renderedOtherText = Boolean(otherTextEnabled);
      updateTextControls();
    },
    hasPendingLayerChanges() {
      return layeredMode && (draftCaptions !== renderedCaptions || draftOtherText !== renderedOtherText);
    },
    getDraftTextSettings() {
      return { captionsEnabled: draftCaptions, otherTextEnabled: draftOtherText };
    },
    hide() {
      stopMeterLoop();
      stopOverlayLoop();
      clearSpriteCache();
      video.pause();
      currentSrc = '';
      hasAudioHint = null;
      audioConfirmed = false;
      canRerender = false;
      layeredMode = false;
      overlayLayers = null;
      onApplyLayeredOutput = null;
      onApplyTextSettings = null;
      baking = false;
      if (overlayCanvas && overlayCtx) {
        overlayCtx.clearRect(0, 0, overlayCanvas.width, overlayCanvas.height);
        overlayCanvas.hidden = true;
      }
      video.removeAttribute('src');
      video.load();
      if (errorEl) errorEl.hidden = true;
      if (seek) { seek.value = '0'; setRangeFill(seek, 0); }
      if (timeEl) timeEl.textContent = '0:00 / 0:00';
      updatePlayButton();
      rootEl.hidden = true;
    }
  };
}
