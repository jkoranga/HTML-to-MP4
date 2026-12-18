import { transcriptSrt } from './caption-sync.mjs';
import { openSpeechWorker, prepareSpeech } from './speech.mjs';

const audioView = document.querySelector('#audio-to-srt');
const homeView = document.querySelector('#converter-view');
const nav = document.querySelector('.site-nav');
const menu = document.querySelector('#mobile-menu');
const form = document.querySelector('#audio-srt-form');
const settings = form.querySelector('fieldset');
const status = document.querySelector('#audio-srt-status');
const download = document.querySelector('#audio-srt-download');
const progress = document.querySelector('#audio-srt-progress');
const bar = document.querySelector('#audio-srt-bar');
const percent = document.querySelector('#audio-srt-percent');
const stop = document.querySelector('#audio-srt-stop');
const activity = document.querySelector('#audio-srt-activity');
const recovery = document.querySelector('#audio-srt-recovery');
const resume = document.querySelector('#audio-srt-resume');
const restart = document.querySelector('#audio-srt-restart');
const jobKey = 'html-mp4-audio-srt-job';
let controller;
let currentJob;
let database;

function setMenu(open) {
  menu.setAttribute('aria-expanded', String(open));
}

function updateView() {
  const isAudio = location.hash === '#audio-to-srt';
  audioView.hidden = !isAudio;
  const section = location.hash.split('?')[0];
  homeView.hidden = isAudio || ['#preview','#connect','#youtube'].includes(section) || section.startsWith('#project=');
  for (const link of nav.querySelectorAll('a')) {
    if (link.hash === (section || '#home')) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  }
  setMenu(false);
}

menu.addEventListener('click', () => setMenu(menu.getAttribute('aria-expanded') !== 'true'));
nav.addEventListener('click', (event) => {
  if (event.target.closest('a')) {
    const wasOpen = menu.getAttribute('aria-expanded') === 'true';
    setMenu(false);
    if (wasOpen) menu.focus();
  }
});
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && menu.getAttribute('aria-expanded') === 'true') {
    setMenu(false);
    menu.focus();
  }
});
window.addEventListener('hashchange', updateView);
updateView();

async function storedJob(id, job) {
  database ??= new Promise((resolve, reject) => {
    const request = indexedDB.open('html-mp4-audio-srt', 1);
    request.onupgradeneeded = () => request.result.createObjectStore('jobs', { keyPath: 'id' });
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  const db = await database;
  return new Promise((resolve, reject) => {
    const tx = db.transaction('jobs', job ? 'readwrite' : 'readonly');
    const store = tx.objectStore('jobs');
    const request = job ? store.put(job) : store.get(id);
    tx.oncomplete = () => resolve(request.result);
    tx.onabort = () => reject(tx.error);
  });
}

function report(message, value) {
  progress.hidden = false;
  status.textContent = message;
  if (value !== undefined) {
    bar.value = value;
    percent.textContent = Math.floor(value) + '%';
  }
}

function showActivity(job, started) {
  const total = job.duration === undefined ? '…' : Math.ceil(job.duration) + ' s';
  const elapsed = started === undefined ? '' : ' · ' + Math.floor((performance.now() - started) / 1000) + ' s elapsed';
  const seconds = job.processed === job.duration ? Math.ceil(job.processed) : Math.floor(job.processed);
  activity.textContent = seconds + ' s / ' + total + ' processed' + elapsed;
}

function clearResult() {
  if (download.hasAttribute('href')) URL.revokeObjectURL(download.href);
  download.removeAttribute('href');
  download.hidden = true;
  delete status.dataset.severity;
  status.textContent = '';
  bar.value = 0;
  percent.textContent = '0%';
  activity.textContent = '';
  recovery.hidden = true;
  progress.hidden = true;
}

function showResult(job) {
  const stem = job.file.name.replace(/\.[^.]+$/, '').trim() || 'transcript';
  download.download = stem + '.srt';
  download.href = URL.createObjectURL(new Blob([job.srt], { type: 'application/x-subrip;charset=utf-8' }));
  download.hidden = false;
  progress.dataset.state = 'complete';
  report('Your SRT is ready.', 100);
}

function showRecovery(job, message, isError = false) {
  progress.dataset.state = 'stopped';
  if (isError) status.dataset.severity = 'error';
  showActivity(job);
  report(message, job.duration ? job.processed / job.duration * 99 : 0);
  recovery.hidden = false;
  resume.hidden = false;
}

async function convert(job, fromStart = false) {
  if (controller) return;
  clearResult();
  settings.disabled = true;
  controller = new AbortController();
  const { signal } = controller;
  const started = performance.now();
  let worker;
  let checkpoint = job;
  const timer = setInterval(() => showActivity(checkpoint, started), 1000);
  progress.dataset.state = 'running';
  stop.hidden = false;
  stop.disabled = false;
  try {
    const run = async (lock) => {
      if (!lock) throw new Error('This conversion is already running in another tab.');
      const saved = await storedJob(job.id);
      checkpoint = saved ?? job;
      if (!saved || fromStart) {
        checkpoint = { id: job.id, file: job.file, language: job.language, processed: 0, chunks: [] };
        await storedJob(checkpoint.id, checkpoint);
      }
      currentJob = checkpoint;
      try { sessionStorage.setItem(jobKey, checkpoint.id); } catch {}
      if (checkpoint.srt) return showResult(checkpoint);

      report('Reading audio…', checkpoint.duration ? checkpoint.processed / checkpoint.duration * 99 : 0);
      const decoder = new OfflineAudioContext(1, 1, 16000);
      const audio = await decoder.decodeAudioData(await checkpoint.file.arrayBuffer());
      signal.throwIfAborted();
      if (audio.duration > 600) throw new Error('Choose an audio file up to 10 minutes long.');
      const { rate, samples } = await prepareSpeech(audio);
      checkpoint.duration = audio.duration;
      signal.throwIfAborted();
      worker = openSpeechWorker();
      for (let start = checkpoint.processed; start < audio.duration; start = checkpoint.processed) {
        const end = Math.min(start + 20, audio.duration);
        const offset = Math.max(0, start - 2);
        const limit = Math.min(end + 2, audio.duration);
        report('Transcribing audio…');
        const chunks = await worker.recognize(samples.slice(Math.round(offset * rate), Math.ceil(limit * rate)),
          checkpoint.language, (message) => {
            if (message.startsWith('Loading')) report(message);
            else report('Transcribing audio…');
          }, signal);
        signal.throwIfAborted();
        const timed = (chunks ?? []).flatMap((chunk) => {
          const begin = chunk.timestamp?.[0];
          if (!Number.isFinite(begin) || begin + offset < start || begin + offset >= end) return [];
          const finish = chunk.timestamp[1];
          return [{ ...chunk, timestamp: [begin + offset, Number.isFinite(finish) ? finish + offset : null] }];
        });
        const next = { ...checkpoint, processed: end, chunks: [...checkpoint.chunks, ...timed] };
        await storedJob(next.id, next);
        currentJob = checkpoint = next;
        showActivity(checkpoint, started);
        report('Saved transcription through ' + Math.floor(end) + ' s.', end / audio.duration * 99);
      }
      const srt = transcriptSrt(checkpoint.chunks, audio.duration);
      if (!srt) throw new Error('No speech was detected. Try a clear voice recording and select its language.');
      const completed = { ...checkpoint, srt, chunks: [] };
      await storedJob(completed.id, completed);
      currentJob = checkpoint = completed;
      showActivity(completed);
      showResult(completed);
    };
    if (navigator.locks) await navigator.locks.request('audio-srt:' + job.id, { ifAvailable: true }, run);
    else await run(true);
  } catch (error) {
    currentJob = checkpoint;
    const message = signal.aborted ? signal.reason.message
      : error.name === 'EncodingError' ? 'This audio file could not be decoded.' : error.message;
    showRecovery(checkpoint, message || 'Conversion stopped. Retry from the last checkpoint.', true);
  } finally {
    clearInterval(timer);
    worker?.close();
    controller = undefined;
    stop.hidden = true;
    settings.disabled = false;
  }
}

form.elements.audio.addEventListener('change', clearResult);
stop.addEventListener('click', () => {
  controller?.abort(new Error('Conversion stopped.'));
  stop.disabled = true;
  report('Stopping conversion…');
});
form.addEventListener('submit', (event) => {
  event.preventDefault();
  const file = form.elements.audio.files[0];
  if (file) void convert({ id: crypto.randomUUID(), file, language: form.elements.language.value, processed: 0, chunks: [] });
});
resume.addEventListener('click', () => { if (currentJob) void convert(currentJob); });
restart.addEventListener('click', () => { if (currentJob) void convert(currentJob, true); });

async function restore() {
  let id;
  try { id = sessionStorage.getItem(jobKey); } catch {}
  if (!id) return;
  settings.disabled = true;
  try {
    const saved = await storedJob(id);
    if (!saved) return;
    currentJob = saved;
    form.elements.language.value = saved.language;
    if (saved.srt) {
      showActivity(saved);
      showResult(saved);
    } else {
      showRecovery(saved, 'Saved conversion: ' + saved.file.name);
    }
  } catch {
    status.dataset.severity = 'error';
    report('The saved conversion could not be opened.');
  } finally {
    settings.disabled = false;
  }
}

void restore();
