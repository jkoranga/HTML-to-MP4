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
  let lastVolume = 1;
  let renderedCaptions = true;
  let renderedOtherText = true;
  let draftCaptions = true;
  let draftOtherText = true;
  let canRerender = false;
  let onApplyTextSettings = null;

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
  };
  if (fwdBtn) fwdBtn.onclick = () => {
    const dur = Number.isFinite(video.duration) ? video.duration : Infinity;
    video.currentTime = Math.min(dur, (video.currentTime || 0) + 5);
    updateSeekUI();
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
    textBarEl.hidden = !canRerender;
    if (!canRerender) return;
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
      rerenderBtn.disabled = !dirty;
      rerenderBtn.dataset.dirty = dirty ? 'true' : 'false';
      rerenderBtn.textContent = dirty ? 'Apply & Re-render MP4' : 'Matches MP4';
    }
    if (textNoteEl) {
      textNoteEl.textContent = dirty
        ? 'Changes pending — re-render updates the final MP4 download.'
        : 'Current MP4 matches these settings.';
      textNoteEl.dataset.dirty = dirty ? 'true' : 'false';
    }
  }

  if (capBtn) {
    capBtn.onclick = () => {
      draftCaptions = !draftCaptions;
      updateTextControls();
    };
  }
  if (textBtn) {
    textBtn.onclick = () => {
      draftOtherText = !draftOtherText;
      updateTextControls();
    };
  }
  if (rerenderBtn) {
    rerenderBtn.onclick = () => {
      if (!onApplyTextSettings) return;
      if (draftCaptions === renderedCaptions && draftOtherText === renderedOtherText) return;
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
      if (nextHidden) video.pause();
    };
  }

  video.addEventListener('loadedmetadata', () => {
    if (errorEl) errorEl.hidden = true;
    video.playbackRate = Number(speed?.value) || 1;
    updateMeta();
    updateSeekUI();
    inspectAudioTrack();
  });
  video.addEventListener('durationchange', () => { updateMeta(); updateSeekUI(); });
  video.addEventListener('timeupdate', () => { updateSeekUI(); inspectAudioTrack(); });
  video.addEventListener('play', () => {
    updatePlayButton();
    if (!meterRaf) meterRaf = requestAnimationFrame(tickMeter);
  });
  video.addEventListener('pause', () => { updatePlayButton(); stopMeterLoop(); });
  video.addEventListener('ended', () => { updatePlayButton(); stopMeterLoop(); updateSeekUI(); });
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
      canRerender: allowRerender = false,
      onApplyTextSettings: applyCb = null
    } = {}) {
      if (!src) return;
      currentSrc = src;
      hasAudioHint = audioHint;
      audioConfirmed = false;
      renderedCaptions = Boolean(captionsEnabled);
      renderedOtherText = Boolean(otherTextEnabled);
      draftCaptions = renderedCaptions;
      draftOtherText = renderedOtherText;
      canRerender = Boolean(allowRerender && applyCb);
      onApplyTextSettings = applyCb;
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
    },
    hide() {
      stopMeterLoop();
      video.pause();
      currentSrc = '';
      hasAudioHint = null;
      audioConfirmed = false;
      canRerender = false;
      onApplyTextSettings = null;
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
