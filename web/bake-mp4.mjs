// Fast client-side layered MP4 compositor (no HTML re-render, no audio re-encode).
// Reuses saved H.264/VP9 base video chunks + saved AAC/Opus audio chunks + sparse RGBA overlay sprites.

export function findActiveSprite(timeline, timeSec) {
  if (!timeline?.length) return null;
  let lo = 0;
  let hi = timeline.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const item = timeline[mid];
    if (timeSec < item.start) hi = mid - 1;
    else if (timeSec >= item.end) lo = mid + 1;
    else return item;
  }
  return null;
}

async function decodeSpriteBitmap(blob) {
  if (!blob) return null;
  if (typeof createImageBitmap === 'function') {
    return createImageBitmap(blob);
  }
  const url = URL.createObjectURL(blob);
  try {
    const img = new Image();
    await new Promise((resolve, reject) => {
      img.onload = resolve;
      img.onerror = () => reject(new Error('Could not decode overlay sprite.'));
      img.src = url;
    });
    return img;
  } finally {
    URL.revokeObjectURL(url);
  }
}

export async function bakeLayeredMp4({
  jobId,
  videoConfig,
  videoCodec,
  width,
  height,
  fps,
  frameCount,
  batchLength,
  loadBatch,
  audioCodec,
  audioSampleRate,
  audioChunks,
  overlayLayers,
  includeCaptions,
  includeOtherText,
  Muxer,
  ArrayBufferTarget,
  onProgress = () => {},
  signal
}) {
  if (!globalThis.VideoDecoder || !globalThis.VideoEncoder) {
    throw new Error('This browser cannot fast-composite layers without re-rendering.');
  }
  if (!includeCaptions && !includeOtherText) {
    throw new Error('Use base MP4 directly when both overlays are off.');
  }

  const canvas = new OffscreenCanvas(width, height);
  const ctx = canvas.getContext('2d', { alpha: false });
  const scaleX = (overlayLayers.drawW || width) / (overlayLayers.stageW || width);
  const scaleY = (overlayLayers.drawH || height) / (overlayLayers.stageH || height);
  const ox = overlayLayers.offsetX || 0;
  const oy = overlayLayers.offsetY || 0;

  const capTimeline = includeCaptions ? (overlayLayers.caption || []) : [];
  const textTimeline = includeOtherText ? (overlayLayers.otherText || []) : [];
  const spriteBitmaps = new Map();
  const getBitmap = async (sprite) => {
    if (!sprite?.blob) return null;
    if (spriteBitmaps.has(sprite.blob)) return spriteBitmaps.get(sprite.blob);
    const bmp = await decodeSpriteBitmap(sprite.blob);
    spriteBitmaps.set(sprite.blob, bmp);
    return bmp;
  };

  // Pre-decode unique sprites once for instant per-frame blitting.
  for (const s of [...capTimeline, ...textTimeline]) {
    if (s?.blob && !spriteBitmaps.has(s.blob)) {
      signal?.throwIfAborted();
      spriteBitmaps.set(s.blob, await decodeSpriteBitmap(s.blob));
    }
  }

  const muxer = new Muxer({
    target: new ArrayBufferTarget(),
    video: { codec: videoCodec, width, height, frameRate: fps },
    ...(audioChunks?.length && audioCodec ? { audio: { codec: audioCodec, numberOfChannels: 2, sampleRate: audioSampleRate || 48000 } } : {}),
    fastStart: 'in-memory'
  });

  let encodeError;
  let decodeError;
  const encoder = new VideoEncoder({
    output: (chunk, metadata) => muxer.addVideoChunk(chunk, metadata),
    error: (err) => { encodeError = err; }
  });
  encoder.configure(videoConfig);

  let frameIndex = 0;
  let pendingEncode = Promise.resolve();

  const decoder = new VideoDecoder({
    output: (decodedFrame) => {
      pendingEncode = pendingEncode.then(async () => {
        try {
          if (signal?.aborted) return;
          const idx = frameIndex++;
          const timeSec = idx / fps;
          ctx.drawImage(decodedFrame, 0, 0, width, height);
          const textSprite = findActiveSprite(textTimeline, timeSec);
          if (textSprite) {
            const bmp = await getBitmap(textSprite);
            if (bmp) ctx.drawImage(bmp, ox + textSprite.x * scaleX, oy + textSprite.y * scaleY, textSprite.w * scaleX, textSprite.h * scaleY);
          }
          const capSprite = findActiveSprite(capTimeline, timeSec);
          if (capSprite) {
            const bmp = await getBitmap(capSprite);
            if (bmp) ctx.drawImage(bmp, ox + capSprite.x * scaleX, oy + capSprite.y * scaleY, capSprite.w * scaleX, capSprite.h * scaleY);
          }
          const timestamp = decodedFrame.timestamp;
          const duration = decodedFrame.duration ?? Math.round(1e6 / fps);
          const outFrame = new VideoFrame(canvas, { timestamp, duration });
          try {
            encoder.encode(outFrame, { keyFrame: idx % (fps * 4) === 0 });
          } finally {
            outFrame.close();
          }
          if (idx % 6 === 0 || idx + 1 === frameCount) {
            onProgress(Math.min(96, Math.round(((idx + 1) / Math.max(1, frameCount)) * 96)));
          }
        } catch (err) {
          encodeError = err;
        } finally {
          decodedFrame.close();
        }
      });
    },
    error: (err) => { decodeError = err; }
  });

  try {
    let decoderConfigured = false;
    for (let start = 0; start < frameCount; start += batchLength) {
      signal?.throwIfAborted();
      const batch = await loadBatch(jobId, start);
      if (!batch?.chunks?.length) throw new Error('Base video chunks missing. Re-render once to rebuild layers.');
      for (const c of batch.chunks) {
        signal?.throwIfAborted();
        if (!decoderConfigured) {
          const decConfig = c.metadata?.decoderConfig;
          decoder.configure(decConfig ? { ...decConfig } : { codec: videoConfig.codec, codedWidth: width, codedHeight: height });
          decoderConfigured = true;
        }
        decoder.decode(new EncodedVideoChunk({
          type: c.type,
          timestamp: c.timestamp,
          duration: c.duration,
          data: c.data
        }));
        if (decoder.decodeQueueSize > 16 || encoder.encodeQueueSize > 20) {
          await pendingEncode;
          while (decoder.decodeQueueSize > 12 || encoder.encodeQueueSize > 16) {
            await new Promise(r => setTimeout(r, 8));
            signal?.throwIfAborted();
            if (decodeError) throw decodeError;
            if (encodeError) throw encodeError;
          }
        }
      }
    }
    await decoder.flush();
    await pendingEncode;
    if (decodeError) throw decodeError;
    if (encodeError) throw encodeError;
    await encoder.flush();
    if (encodeError) throw encodeError;

    if (audioChunks?.length && audioCodec) {
      onProgress(97);
      for (const { data, type, timestamp, duration, metadata } of audioChunks) {
        muxer.addAudioChunkRaw(data, type, timestamp, duration, metadata);
      }
    }
    onProgress(99);
    muxer.finalize();
    return new Blob([muxer.target.buffer], { type: 'video/mp4' });
  } finally {
    if (decoder.state !== 'closed') try { decoder.close(); } catch {}
    if (encoder.state !== 'closed') try { encoder.close(); } catch {}
    for (const bmp of spriteBitmaps.values()) {
      try { bmp?.close?.(); } catch {}
    }
    spriteBitmaps.clear();
  }
}
