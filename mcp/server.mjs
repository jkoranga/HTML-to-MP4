import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { chromium } from 'playwright-core';
import { z } from 'zod';
import { realpath, copyFile, constants, stat, writeFile } from 'node:fs/promises';
import { resolve, relative, isAbsolute, sep, dirname, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openAsBlob } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { uploadPrivate, serverRequest } from '../web/private-upload.mjs';
import { videoMetadata } from '../web/youtube-data.mjs';

const workerKey = process.env.YOUTUBE_UPLOAD_KEY;
// Do not pass the worker key to the rendering browser.
delete process.env.YOUTUBE_UPLOAD_KEY;
const root = await realpath(process.argv[2] || process.cwd());
const web = fileURLToPath(new URL('../web/', import.meta.url));
const server = new McpServer({ name: 'html-to-mp4', version: '1.1.0' });

async function input(name, pattern) {
  const path = await realpath(resolve(root, name));
  const rel = relative(root, path);
  if (isAbsolute(rel) || rel.startsWith('..' + sep) || !pattern.test(path) || !(await stat(path)).isFile())
    throw Error('Select a supported file inside the media folder');
  return path;
}

async function render({ html, audio, resolution, fps, aspectRatio, durationSeconds, speedPreset }) {
  const source = await input(html, /\.html?$/i);
  const voice = audio && await input(audio, /\.(wav|m4a|mp3)$/i);
  const browser = await chromium.launch({
    executablePath: process.env.CHROME_PATH || undefined,
    channel: process.env.CHROME_PATH ? undefined : 'chrome',
    chromiumSandbox: true
  });
  try {
    const context = await browser.newContext({ serviceWorkers: 'block' });
    // A private virtual origin serves only the converter. Block external dependencies.
    await context.route('**/*', route => {
      const url = new URL(route.request().url());
      if (url.origin !== 'https://converter.invalid' || !/^\/(index\.html|favicon\.svg|[a-z0-9-]+\.mjs)$/.test(url.pathname))
        return route.abort();
      return route.fulfill({
        path: web + url.pathname.slice(1),
        contentType: url.pathname.endsWith('.mjs') ? 'text/javascript' : undefined
      });
    });
    await context.routeWebSocket('**/*', socket => socket.close());
    const page = await context.newPage();
    await page.goto('https://converter.invalid/index.html');
    await page.setInputFiles('#studio-html', source);
    const button = page.locator('#converter button[type=submit]');
    await button.waitFor({ timeout: 15000 }).catch(async () => {
      throw Error(await page.innerText('#detection') || 'HTML source not recognized');
    });
    for (const [key, value] of Object.entries({ resolution, fps, aspectRatio, captions: 'off', speedPreset })) {
      await page.selectOption('#converter [name=' + key + ']', String(value));
    }
    if (durationSeconds !== undefined) {
      const durInput = page.locator('#converter [name=durationSeconds]');
      if (await durInput.isEnabled()) await durInput.fill(String(durationSeconds));
    }
    if (voice) await page.setInputFiles('#converter [name=audio]', voice);
    await button.click();
    await page.waitForFunction(() => ['complete', 'stopped'].includes(document.querySelector('#progress-area').dataset.state), null, { timeout: 1500000 });
    if (!(await page.isVisible('#download'))) throw Error(await page.innerText('#status'));
    const pending = page.waitForEvent('download');
    await page.evaluate(() => {
      const a = document.createElement('a');
      a.href = document.querySelector('#download').href;
      a.download = 'output.mp4';
      a.click();
    });
    const file = await pending;
    const output = resolve(root, randomUUID() + '.mp4');
    await copyFile(await file.path(), output, constants.COPYFILE_EXCL);
    return { content: [{ type: 'text', text: output }] };
  } finally { await browser.close(); }
}

async function sha256Blob(blob) {
  const hash = createHash('sha256');
  for await (const chunk of blob.stream()) hash.update(chunk);
  return hash.digest('hex');
}

server.registerTool('render_video', {
  description: 'Render any trusted standalone HTML file (Canvas, embedded Video, CSS/SVG/DOM animation, or full page) and optional local narration into a new MP4 in the configured media directory. Supply relative paths.',
  inputSchema: {
    html: z.string(),
    audio: z.string().optional(),
    resolution: z.enum(['480', '720', '1080']).default('1080'),
    fps: z.enum(['30', '60']).default('30'),
    aspectRatio: z.enum(['auto', '9:16', '16:9']).default('9:16'),
    durationSeconds: z.number().min(0.1).max(600).optional(),
    speedPreset: z.enum(['balanced', 'fast', 'quality']).default('balanced')
  }
}, render);

if (workerKey) {
  const reply = data => ({ content: [{ type: 'text', text: JSON.stringify(data) }] });

  server.registerTool('saved_youtube_channel', {
    description: 'Show all YouTube channels authorized for private uploads (single or multi-channel key).',
    annotations: { readOnlyHint: true, openWorldHint: true },
    inputSchema: {}
  }, async () => {
    const status = await serverRequest(null, workerKey);
    if (!status.channel && !status.channels?.length) throw Error('Saved channel unavailable.');
    return reply({
      ...status.channel,
      channels: status.channels || (status.channel ? [status.channel] : [])
    });
  });

  server.registerTool('upload_private_video', {
    description: 'After explicit user approval, upload a local MP4 as private to one channel (channelId) or simultaneously to multiple channels (channelIds). Call saved_youtube_channel first. Never retry an uncertain result without checking Studio.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    inputSchema: {
      file: z.string(),
      channelId: z.string().min(1).optional(),
      channelIds: z.array(z.string().min(1)).min(1).max(25).optional(),
      episodeId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/),
      title: z.string().min(1).max(100),
      description: z.string().max(5000),
      tags: z.array(z.string()),
      hashtags: z.array(z.string()),
      audience: z.enum(['kids', 'general']).default('general')
    }
  }, async ({ file, channelId, channelIds, tags, hashtags, ...fields }, request) => {
    const targets = [...new Set(channelIds?.length ? channelIds : (channelId ? [channelId] : []))];
    if (!targets.length) throw Error('Provide channelId or channelIds.');
    const metadata = videoMetadata({ ...fields, mode: 'private', tags: tags.join(','), hashtags: hashtags.join(' ') });
    const source = await input(file, /\.mp4$/i);
    const blob = await openAsBlob(source, { type: 'video/mp4' });
    const contentHash = await sha256Blob(blob);
    const progressToken = request._meta?.progressToken;
    const started = Date.now();
    const progresses = new Map(targets.map(id => [id, 0]));
    let lastReported = -1;

    async function report() {
      const avg = [...progresses.values()].reduce((s, v) => s + v, 0) / targets.length;
      if (progressToken === undefined || avg <= lastReported) return;
      lastReported = avg;
      const seconds = Math.floor((Date.now() - started) / 1000);
      await request.sendNotification({
        method: 'notifications/progress',
        params: {
          progressToken, progress: avg, total: 100,
          message: Math.floor(avg) + '% uploaded across ' + targets.length + (targets.length === 1 ? ' channel' : ' channels') + ' · ' + seconds + ' s elapsed'
        }
      }).catch(() => {});
    }

    await report();
    const clock = progressToken === undefined ? undefined : setInterval(() => void report(), 1000);
    const stem = basename(source).replace(/\.mp4$/i, '');

    try {
      const settled = await Promise.allSettled(targets.map(async targetId => {
        const result = await uploadPrivate({
          blob, metadata, channelId: targetId, episodeId: fields.episodeId, contentHash, key: workerKey,
          onProgress: p => { progresses.set(targetId, p); }
        });
        progresses.set(targetId, 100);
        const receipt = {
          ...result.receipt, channelId: targetId, title: metadata.snippet.title, audience: fields.audience,
          studio: result.receipt?.studioUrl || 'https://studio.youtube.com/video/' + encodeURIComponent(result.id) + '/edit'
        };
        const receiptPath = resolve(dirname(source), stem + '.' + targetId + '.YouTube-Receipt.json');
        let receiptFileWarning = '';
        try { await writeFile(receiptPath, JSON.stringify(receipt, null, 2) + '\n', { flag: 'w' }); }
        catch (error) { receiptFileWarning = ' Upload confirmed, but receipt file could not be written: ' + error.message; }
        return { ...result, channelId: targetId, receipt, receiptPath, receiptFileWarning };
      }));
      await report();
      const results = settled.map((item, i) => item.status === 'fulfilled'
        ? { ok: true, ...item.value }
        : { ok: false, channelId: targets[i], error: item.reason?.message || String(item.reason) });
      if (targets.length === 1) {
        if (!results[0].ok) throw Error(results[0].error);
        return reply(results[0]);
      }
      return reply({
        episodeId: fields.episodeId,
        contentHash,
        uploaded: results.filter(r => r.ok).length,
        failed: results.filter(r => !r.ok).length,
        results
      });
    } finally { clearInterval(clock); }
  });
}

await server.connect(new StdioServerTransport());
