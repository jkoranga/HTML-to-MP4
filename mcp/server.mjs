import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { chromium } from 'playwright-core';
import { z } from 'zod';
import { realpath, copyFile, constants, stat } from 'node:fs/promises';
import { resolve, relative, isAbsolute, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';

const root = await realpath(process.argv[2] || process.cwd());
const web = fileURLToPath(new URL('../web/', import.meta.url));
const server = new McpServer({ name: 'html-to-mp4', version: '1.0.0' });
async function input(name, pattern) {
  const path = await realpath(resolve(root, name));
  const rel = relative(root, path);
  if (isAbsolute(rel) || rel.startsWith('..' + sep) || !pattern.test(path) || !(await stat(path)).isFile())
    throw Error('Select a supported file inside the media folder');
  return path;
}
async function render({ html, audio, resolution, fps, aspectRatio }) {
  const source = await input(html, /\.html?$/i);
  const voice = audio && await input(audio, /\.(wav|m4a|mp3)$/i);
  const browser = await chromium.launch({
    executablePath: process.env.CHROME_PATH || undefined,
    channel: process.env.CHROME_PATH ? undefined : 'chrome',
    chromiumSandbox: true
  });
  try {
    const context = await browser.newContext({serviceWorkers:'block'});
    // A private virtual origin serves only the converter. Block external dependencies.
    await context.route('**/*', route => {
      const url = new URL(route.request().url());
      if (url.origin !== 'https://converter.invalid' || !/^\/(index\.html|favicon\.svg|[a-z0-9-]+\.mjs)$/.test(url.pathname))
        return route.abort();
      return route.fulfill({path:web + url.pathname.slice(1),
        contentType:url.pathname.endsWith('.mjs') ? 'text/javascript' : undefined});
    });
    await context.routeWebSocket('**/*', socket => socket.close());
    const page = await context.newPage();
    await page.goto('https://converter.invalid/index.html');
    await page.setInputFiles('#studio-html', source);
    const button = page.locator('#converter button[type=submit]');
    await button.waitFor({timeout:15000}).catch(async () => {
      throw Error(await page.innerText('#detection') || 'Studio not recognized');
    });
    for (const [key,value] of Object.entries({resolution,fps,aspectRatio,captions:'off'}))
      await page.selectOption('#converter [name='+key+']',String(value));
    if (voice) await page.setInputFiles('#converter [name=audio]',voice);
    await button.click();
    await page.waitForFunction(() => ['complete','stopped'].includes(document.querySelector('#progress-area').dataset.state),null,{timeout:1500000});
    if (!(await page.isVisible('#download'))) throw Error(await page.innerText('#status'));
    const pending = page.waitForEvent('download');
    await page.evaluate(() => {
      const a=document.createElement('a');
      a.href=document.querySelector('#download').href;
      a.download='output.mp4';
      a.click();
    });
    const file = await pending;
    const output = resolve(root,randomUUID()+'.mp4');
    await copyFile(await file.path(),output,constants.COPYFILE_EXCL);
    return {content:[{type:'text',text:output}]};
  } finally { await browser.close(); }
}
server.registerTool('render_video',{
  description:'Render one trusted, standalone Studio HTML animation and optional local narration into a new MP4 in the configured media directory. Supply relative paths. Captions must be drawn in Canvas.',
  inputSchema:{html:z.string(),audio:z.string().optional(),resolution:z.enum(['480','720','1080']).default('1080'),fps:z.enum(['30','60']).default('30'),aspectRatio:z.enum(['auto','9:16','16:9']).default('9:16')}
},render);
await server.connect(new StdioServerTransport());
