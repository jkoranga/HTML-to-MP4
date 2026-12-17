import { env, pipeline } from 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.8.1/dist/transformers.min.js';

env.allowLocalModels = false;
env.backends.onnx.wasm.numThreads = 1;
const models = {
  hindi: {
    model: 'onnx-community/whisper-base_timestamped',
    revision: '608c49e61301901684bc36cac8f74b95ff6b5a8e',
    options: { language: 'hindi', task: 'transcribe' }
  },
  english: {
    model: 'onnx-community/whisper-tiny.en_timestamped',
    revision: 'aeaa13760958b03fac5062f457d317d3319c3168',
    options: {}
  }
};

let readyModel;
let loadedLanguage;

self.onmessage = async ({ data: { audio, language } }) => {
  try {
    const { model, revision, options } = models[language];
    const files = new Map();
    if (loadedLanguage !== language) {
      loadedLanguage = language;
      readyModel = pipeline('automatic-speech-recognition', model, {
      revision, device: 'wasm', dtype: 'q8',
      progress_callback: ({ status, file, loaded, total }) => {
        if (status !== 'progress' || !total) return;
        files.set(file, { loaded, total });
        const amounts = [...files.values()];
        const ratio = amounts.reduce((sum, item) => sum + item.loaded, 0) /
          amounts.reduce((sum, item) => sum + item.total, 0);
        self.postMessage({ status: 'Loading the speech model · ' + Math.floor(ratio * 100) + '%' });
      }
      });
    }
    const transcribe = await readyModel;
    const chunkLength = 25;
    const stride = 4;
    const totalChunks = 1 + Math.max(0, Math.ceil((audio.length / 16000 - chunkLength) / (chunkLength - 2 * stride)));
    let done = 0;
    const streamer = {
      put() {},
      end() {
        done++;
        self.postMessage({
          status: 'Matching speech to captions · ' + done + ' of ' + totalChunks
        });
      }
    };
    self.postMessage({ status: 'Matching speech to captions…' });
    const { chunks } = await transcribe(audio, {
      ...options, return_timestamps: 'word', chunk_length_s: chunkLength, stride_length_s: stride, streamer
    });
    self.postMessage({ chunks });
  } catch (error) {
    self.postMessage({ error: error.message });
  }
};
