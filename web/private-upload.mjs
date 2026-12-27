// Shared by the website and the local MCP worker. No Google credentials here.
function bytesToBase64(bytes) {
  if (typeof bytes.toBase64 === 'function') return bytes.toBase64();
  let data = '';
  // Use multiples of three so only the final block gets padding.
  for (let i = 0; i < bytes.length; i += 24576) {
    data += btoa(String.fromCharCode(...bytes.subarray(i, i + 24576)));
  }
  return data;
}

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const retryDelays = [1500, 3000, 5000, 8000, 12000, 15000];

export async function serverRequest(body, key, timeoutMs = 90000) {
  const headers = {};
  if (key) headers.Authorization = 'Bearer ' + key;
  if (body) headers['Content-Type'] = 'application/json';
  const url = key ? 'https://html-to-mp4-pi.vercel.app/api/youtube' : '/api/youtube';
  const response = await fetch(url, {
    method: body ? 'POST' : 'GET',
    headers,
    body: body ? JSON.stringify(body) : undefined,
    redirect: 'error',
    cache: 'no-store',
    signal: AbortSignal.timeout(timeoutMs)
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw Object.assign(Error(result.error || 'The server could not complete this request.'), { status: response.status });
  return result;
}

function isRetryable(err) {
  if (!err) return false;
  if (err.status && err.status >= 400 && err.status < 500 && err.status !== 408 && err.status !== 429) return false;
  return true;
}

function putDirectChunk({ url, slice, offset, total, onBytes, timeoutMs = 120000 }) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', url);
    xhr.timeout = timeoutMs;
    xhr.setRequestHeader('Content-Type', 'video/mp4');
    const end = offset + slice.size;
    xhr.setRequestHeader('Content-Range', 'bytes ' + offset + '-' + (end - 1) + '/' + total);
    xhr.upload.onprogress = evt => {
      if (evt.lengthComputable) onBytes(offset + evt.loaded);
    };
    xhr.onload = () => {
      if (xhr.status === 308) {
        const range = /^bytes=0-(\d+)$/.exec(xhr.getResponseHeader('Range') || '');
        const next = range ? Number(range[1]) + 1 : end;
        resolve({ status: 308, next });
      } else if (xhr.status >= 200 && xhr.status < 300) {
        let json = null;
        try { json = JSON.parse(xhr.responseText); } catch {}
        resolve({ status: xhr.status, video: json });
      } else {
        let msg = 'HTTP ' + xhr.status;
        try { msg = JSON.parse(xhr.responseText)?.error?.message || msg; } catch {}
        reject(Object.assign(Error(msg), { status: xhr.status }));
      }
    };
    xhr.onerror = () => reject(Object.assign(Error('Network connection interrupted.'), { network: true }));
    xhr.ontimeout = () => reject(Object.assign(Error('Chunk timed out.'), { timeout: true }));
    xhr.send(slice);
  });
}

function probeDirectUrl(url, total) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', url);
    xhr.timeout = 30000;
    xhr.setRequestHeader('Content-Range', 'bytes */' + total);
    xhr.onload = () => {
      if (xhr.status === 308) {
        const range = /^bytes=0-(\d+)$/.exec(xhr.getResponseHeader('Range') || '');
        resolve({ next: range ? Number(range[1]) + 1 : 0 });
      } else if (xhr.status >= 200 && xhr.status < 300) {
        let json = null;
        try { json = JSON.parse(xhr.responseText); } catch {}
        resolve({ video: json });
      } else {
        reject(Object.assign(Error('HTTP ' + xhr.status), { status: xhr.status }));
      }
    };
    xhr.onerror = () => reject(Object.assign(Error('Probe network error.'), { network: true }));
    xhr.ontimeout = () => reject(Object.assign(Error('Probe timed out.'), { timeout: true }));
    xhr.send();
  });
}

async function uploadDirectResumable({ blob, metadata, channelId, episodeId, contentHash, resumeSession, onProgress, onSession, onStatus }) {
  let directUrl = resumeSession?.directUrl;
  let session = resumeSession?.session;
  let chunkSize = resumeSession?.chunkSize || 4 * 1024 * 1024;
  let offset = 0;

  if (!directUrl || !session) {
    const started = await serverRequest({
      action: 'start_direct', channelId, metadata, size: blob.size, episodeId, contentHash
    });
    if (!started.directUrl || !started.session) {
      throw Object.assign(Error('Direct upload unavailable.'), { fallback: true });
    }
    directUrl = started.directUrl;
    session = started.session;
    chunkSize = started.chunkSize || 4 * 1024 * 1024;
  } else {
    // Resume existing session by asking Google for confirmed byte offset
    onStatus?.('Resuming from last confirmed byte…');
    const probed = await probeDirectUrl(directUrl, blob.size);
    if (probed.video?.id) {
      return await serverRequest({ action: 'confirm_direct', channelId, session, videoId: probed.video.id });
    }
    offset = probed.next || 0;
  }

  onSession?.({ directUrl, session, chunkSize, offset, total: blob.size, channelId, episodeId, contentHash });

  let retries = 0;
  while (offset < blob.size) {
    const slice = blob.slice(offset, offset + chunkSize);
    try {
      const res = await putDirectChunk({
        url: directUrl,
        slice,
        offset,
        total: blob.size,
        onBytes: loaded => {
          const pct = Math.min(99.9, (loaded / blob.size) * 100);
          onProgress(pct, { loaded, total: blob.size, mode: 'direct' });
        }
      });
      retries = 0;
      if (res.video?.id) {
        onProgress(100, { loaded: blob.size, total: blob.size, mode: 'direct' });
        onStatus?.('Confirming with YouTube…');
        const confirmed = await serverRequest({
          action: 'confirm_direct', channelId, session, videoId: res.video.id
        });
        onSession?.(null);
        return confirmed;
      }
      if (res.next > offset && res.next <= blob.size) {
        offset = res.next;
        onProgress(Math.min(99.9, (offset / blob.size) * 100), { loaded: offset, total: blob.size, mode: 'direct' });
        onSession?.({ directUrl, session, chunkSize, offset, total: blob.size, channelId, episodeId, contentHash });
        continue;
      }
      break;
    } catch (err) {
      // If the very first byte failed with a CORS/network error before any data landed, allow seamless relay fallback
      if (offset === 0 && !resumeSession && err.network) {
        throw Object.assign(Error('Direct CORS blocked — switching to relay.'), { fallback: true });
      }
      if (!isRetryable(err) || retries >= retryDelays.length) {
        throw err;
      }
      const delay = retryDelays[retries++];
      onStatus?.('Connection hiccup — resuming in ' + Math.round(delay / 1000) + 's (' + retries + '/' + retryDelays.length + ')…');
      await wait(delay);
      // Probe Google's exact confirmed offset so we never duplicate or restart from 0
      try {
        const probed = await probeDirectUrl(directUrl, blob.size);
        if (probed.video?.id) {
          onProgress(100, { loaded: blob.size, total: blob.size, mode: 'direct' });
          const confirmed = await serverRequest({
            action: 'confirm_direct', channelId, session, videoId: probed.video.id
          });
          onSession?.(null);
          return confirmed;
        }
        if (Number.isSafeInteger(probed.next) && probed.next >= 0 && probed.next < blob.size) {
          offset = probed.next;
          onProgress(Math.min(99.9, (offset / blob.size) * 100), { loaded: offset, total: blob.size, mode: 'direct' });
          onSession?.({ directUrl, session, chunkSize, offset, total: blob.size, channelId, episodeId, contentHash });
        }
      } catch { /* retry from last known offset */ }
    }
  }
  throw Error('Upload unconfirmed. Check Studio before retrying.');
}

async function uploadViaRelay({ blob, metadata, channelId, episodeId, contentHash, key, onProgress, onStatus }) {
  const { session, chunkSize } = await serverRequest({
    action: 'start', channelId, metadata, size: blob.size, episodeId, contentHash
  }, key);
  let offset = 0;
  let retries = 0;
  while (offset < blob.size) {
    const bytes = new Uint8Array(await blob.slice(offset, offset + chunkSize).arrayBuffer());
    const data = bytesToBase64(bytes);
    let result;
    try {
      result = await serverRequest({ action: 'chunk', session, offset, data }, key, 90000);
      retries = 0;
    } catch (e) {
      if (!isRetryable(e) || retries >= retryDelays.length) {
        throw Error('Upload interrupted. ' + e.message + ' Check Studio before starting another upload.');
      }
      const delay = retryDelays[retries++];
      onStatus?.('Retrying relay chunk in ' + Math.round(delay / 1000) + 's (' + retries + '/' + retryDelays.length + ')…');
      await wait(delay);
      try {
        const probed = await serverRequest({ action: 'probe', session }, key, 45000);
        if (probed.id && probed.status?.privacyStatus === metadata.status.privacyStatus) return probed;
        if (Number.isSafeInteger(probed.next) && probed.next >= 0 && probed.next < blob.size) {
          offset = probed.next;
          onProgress((offset / blob.size) * 100, { loaded: offset, total: blob.size, mode: 'relay' });
        }
      } catch { /* keep last known offset */ }
      continue;
    }
    if (result.id && result.status?.privacyStatus === metadata.status.privacyStatus) return result;
    if (!(result.next > offset && result.next <= offset + bytes.length)) break;
    offset = result.next;
    onProgress((offset / blob.size) * 100, { loaded: offset, total: blob.size, mode: 'relay' });
  }
  throw Error('Upload unconfirmed. Check Studio before retrying.');
}

export async function uploadPrivate({
  blob, metadata, channelId, episodeId, contentHash, key, resumeSession,
  onProgress = () => {}, onSession = () => {}, onStatus = () => {}
}) {
  // Prefer fast direct browser->Google resumable upload in browser sessions (no base64, no Vercel double-hop).
  // Local MCP workers (key set) and CORS-blocked networks use the resumable relay fallback.
  if (!key && typeof XMLHttpRequest !== 'undefined') {
    try {
      return await uploadDirectResumable({
        blob, metadata, channelId, episodeId, contentHash, resumeSession, onProgress, onSession, onStatus
      });
    } catch (err) {
      if (!err.fallback && !/Unsupported operation/i.test(err.message || '')) throw err;
      onStatus?.('Switching to relay upload…');
    }
  }
  return await uploadViaRelay({ blob, metadata, channelId, episodeId, contentHash, key, onProgress, onStatus });
}

export async function uploadThumbnail({ videoId, blob, channelId, key }) {
  if (!/^[-_A-Za-z0-9]{6,}$/.test(videoId)) throw Error('Invalid YouTube video ID.');
  if (!(blob instanceof Blob) || !blob.size || blob.size > 2 * 1024 * 1024) throw Error('Thumbnail must be a non-empty image up to 2 MiB.');
  if (!['image/jpeg', 'image/png'].includes(blob.type)) throw Error('Thumbnail must be JPG or PNG.');
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const data = bytesToBase64(bytes);
  return await serverRequest({ action: 'thumbnail', videoId, mimeType: blob.type, data, ...(channelId ? { channelId } : {}) }, key);
}
