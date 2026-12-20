import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { chromium } from 'playwright-core';
import { z } from 'zod';
import { realpath, copyFile, constants, stat } from 'node:fs/promises';
import { resolve, relative, isAbsolute, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openAsBlob } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { createHash } from 'node:crypto';
import { uploadPrivate,serverRequest } from '../web/private-upload.mjs';
import { videoMetadata } from '../web/youtube-data.mjs';
import { randomUUID } from 'node:crypto';

const workerKey=process.env.YOUTUBE_UPLOAD_KEY;
// Do not pass the worker key to the rendering browser.
delete process.env.YOUTUBE_UPLOAD_KEY;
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
async function sha256Blob(blob){
  const hash=createHash('sha256');
  for await(const chunk of blob.stream())hash.update(chunk);
  return hash.digest('hex');
}
server.registerTool('render_video',{
  description:'Render one trusted, standalone Studio HTML animation and optional local narration into a new MP4 in the configured media directory. Supply relative paths. Captions must be drawn in Canvas.',
  inputSchema:{html:z.string(),audio:z.string().optional(),resolution:z.enum(['480','720','1080']).default('1080'),fps:z.enum(['30','60']).default('30'),aspectRatio:z.enum(['auto','9:16','16:9']).default('9:16')}
},render);
if(workerKey){
  const reply=data=>({content:[{type:'text',text:JSON.stringify(data)}]});
  server.registerTool('saved_youtube_channel',{
    description:'Show the YouTube channel authorized for private uploads.',
    annotations:{readOnlyHint:true,openWorldHint:true},inputSchema:{}
  },async()=>{
    const {channel}=await serverRequest(null,workerKey);
    if(!channel)throw Error('Saved channel unavailable.');
    return reply(channel);
  });
  server.registerTool('upload_private_video',{
    description:'After explicit user approval of the channel, video, title, description, tags and audience, upload a local MP4 as private. Use saved_youtube_channel first. Never retry an uncertain result without checking Studio.',
    annotations:{readOnlyHint:false,destructiveHint:false,idempotentHint:false,openWorldHint:true},
    inputSchema:{file:z.string(),channelId:z.string().min(1),episodeId:z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/),
      title:z.string().min(1).max(100),
      description:z.string().max(5000),tags:z.array(z.string()),hashtags:z.array(z.string()),
      audience:z.enum(['kids','general']).default('general')}
  },async({file,channelId,tags,hashtags,...fields},request)=>{
    const metadata=videoMetadata({...fields,mode:'private',tags:tags.join(','),hashtags:hashtags.join(' ')});
    const source=await input(file,/\.mp4$/i);
    const blob=await openAsBlob(source,{type:'video/mp4'});
    const contentHash=await sha256Blob(blob);
    const progressToken=request._meta?.progressToken;
    const started=Date.now();
    let percent=0,lastReported=-1;
    async function report(){
      if(progressToken===undefined||percent<=lastReported)return;
      lastReported=percent;
      const seconds=Math.floor((Date.now()-started)/1000);
      await request.sendNotification({method:'notifications/progress',params:{
        progressToken,progress:percent,total:100,message:Math.floor(percent)+'% uploaded · '+seconds+' s elapsed'
      }}).catch(()=>{});
    }
    await report();
    const clock=progressToken===undefined?undefined:setInterval(()=>void report(),1000);
    try{
      const result=await uploadPrivate({blob,metadata,channelId,episodeId:fields.episodeId,contentHash,key:workerKey,onProgress:p=>{percent=p}});
      percent=100;
      await report();
      const receipt={...result.receipt,channelId,title:metadata.snippet.title,audience:fields.audience,
        studio:result.receipt?.studioUrl||'https://studio.youtube.com/video/'+encodeURIComponent(result.id)+'/edit'};
      const receiptPath=resolve(dirname(source),'YouTube-Receipt.json');
      let receiptFileWarning='';
      try{await writeFile(receiptPath,JSON.stringify(receipt,null,2)+'\n',{flag:'w'});}
      catch(error){receiptFileWarning=' Upload confirmed, but YouTube-Receipt.json could not be written: '+error.message}
      return reply({...result,receipt,receiptPath,receiptFileWarning});
    }finally{clearInterval(clock)}
  });
}
await server.connect(new StdioServerTransport());
