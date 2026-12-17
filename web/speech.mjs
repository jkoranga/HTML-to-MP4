export async function prepareSpeech(narration) {
  const rate = 16000;
  const offline = new OfflineAudioContext(1, Math.ceil(narration.duration * rate), rate);
  const source = offline.createBufferSource();
  source.buffer = narration;
  source.connect(offline.destination);
  source.start();
  const sound = await offline.startRendering();
  return { rate, samples: sound.getChannelData(0) };
}

export function openSpeechWorker() {
  const worker = new Worker(new URL('./transcribe.mjs', import.meta.url), { type: 'module' });
  return {
    recognize: (audio, language, onStatus, signal) => recognize(worker, audio, language, onStatus, signal),
    close: () => worker.terminate()
  };
}

export async function recognizeSpeech(audio, language, onStatus, signal) {
  const worker = openSpeechWorker();
  try { return await worker.recognize(audio, language, onStatus, signal); }
  finally { worker.close(); }
}

async function recognize(worker, audio, language, onStatus, signal) {
  signal?.throwIfAborted();
  let timer;
  let cancel;
  try {
    return await new Promise((resolve, reject) => {
      cancel = () => reject(signal.reason);
      signal?.addEventListener('abort', cancel, { once: true });
      timer = setTimeout(() => reject(new Error('Speech recognition timed out.')), 180000);
      worker.onerror = (event) => reject(new Error(event.message || 'The speech model stopped.'));
      worker.onmessageerror = () => reject(new Error('The speech model returned an unreadable result.'));
      worker.onmessage = ({ data }) => {
        if (data.status) onStatus(data.status);
        else if (data.error) reject(new Error(data.error));
        else resolve(data.chunks);
      };
      worker.postMessage({ audio, language }, [audio.buffer]);
    });
  } finally {
    if (cancel) signal?.removeEventListener('abort', cancel);
    clearTimeout(timer);
    worker.onmessage = null;
    worker.onerror = null;
    worker.onmessageerror = null;
  }
}
