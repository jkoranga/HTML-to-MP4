import { chromium } from '../mcp/node_modules/playwright-core/index.mjs';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import assert from 'node:assert/strict';
const browser=await chromium.launch({executablePath:process.env.CHROME_PATH||'/usr/bin/chromium',chromiumSandbox:true});
const mp4=process.argv[2];
const bytes=mp4?readFileSync(mp4):Buffer.alloc(5000000,42),digest=createHash('sha256');
try{
 const page=await browser.newPage({viewport:{width:375,height:800}});
 let ready=false,channel,outcome,offset=0,count=0,resumeCount=0;
 const errors=[];
 page.on('pageerror',e=>errors.push(e.message));
 page.on('dialog',d=>d.accept());
 await page.route('**/*',async route=>{
   const req=route.request(),url=new URL(req.url());
   if(url.host!=='html-to-mp4-pi.vercel.app')return route.abort();
   if(url.pathname==='/api/youtube'){
     const body=req.postDataJSON();
     if(req.method()==='GET')return route.fulfill({json:{ready,channel,outcome}});
     if(body.action==='resume_oauth'){
       assert.equal(body.proof,'offline-test-proof');
       assert.equal(body.receipt,'offline-test-receipt');
       channel={title:'Mock channel',id:'mock-id'};
       resumeCount++;
       return route.fulfill({json:{outcome:'saved'}});
     }
     assert.ok(body.channelId||body.action==='chunk');
     if(body.action==='start'){
       assert.equal(body.metadata.status.privacyStatus,'private');
       assert.equal(body.channelId,channel.id);
       assert.equal(body.size,bytes.length);
       assert.equal(body.metadata.status.selfDeclaredMadeForKids,false);
       return route.fulfill({json:{session:'mock',chunkSize:2097152}});
     }
     if(body.action==='disconnect'){channel=null;return route.fulfill({json:{ready}})}
     assert.equal(body.action,'chunk');
     assert.equal(body.offset,offset);
     const chunk=Buffer.from(body.data,'base64');
     digest.update(chunk);offset+=chunk.length;count++;
     return route.fulfill({json:offset===bytes.length?{id:'fake',status:{privacyStatus:'private'}}:{next:offset}});
   }
   const name=url.pathname==='/'?'index.html':url.pathname.slice(1);
   if(!/^[a-z0-9.-]+$/.test(name))return route.abort();
   return route.fulfill({path:'web/'+name,contentType:name.endsWith('.mjs')?'text/javascript':undefined});
 });
 await page.goto('https://html-to-mp4-pi.vercel.app/#youtube');
 await page.locator('#yt-owner').waitFor({timeout:4000});
 await page.click('#yt-owner summary');
 assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
 await page.selectOption('#yt-mode','public');
 ready=true;outcome='storage';
 await page.reload();
 await page.getByText(/Vercel could not save/).waitFor({timeout:5000});
 assert.ok(await page.locator('#yt-key').isHidden());
 outcome=undefined;
 await page.evaluate(()=>sessionStorage.setItem('yt-consent-until',String(Date.now()+60000)));
 await page.reload();
 await page.getByText(/Sign-in returned without a saved channel/).waitFor({timeout:5000});
 await page.goto('https://html-to-mp4-pi.vercel.app/#youtube?connection=client');
 await page.reload();
 await page.getByText(/Google rejected the OAuth client/).waitFor({timeout:5000});
 await page.evaluate(()=>sessionStorage.setItem('yt-oauth-proof','offline-test-proof'));
 await page.goto('https://html-to-mp4-pi.vercel.app/#youtube?connection=resume&receipt=offline-test-receipt');
 await page.reload();
 await page.locator('#yt-key').waitFor({timeout:4000});
 assert.match(await page.innerText('#yt-connection-note'),/Mock channel · Saved/);
 assert.equal(resumeCount,1);
 assert.equal(new URL(page.url()).hash,'#youtube');
 assert.equal(await page.evaluate(()=>sessionStorage.getItem('yt-oauth-proof')),null);
 assert.equal(await page.inputValue('#yt-mode'),'private');
 assert.ok(await page.locator('#yt-mode option[value="public"]').isDisabled());
 assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
 await page.setInputFiles('#yt-file',{name:'test.mp4',mimeType:'video/mp4',buffer:bytes});
 await page.fill('#yt-title','Test video');
 await page.selectOption('#yt-audience','general');
 await page.click('#yt-submit');
 await page.locator('#youtube-output').waitFor({timeout:60000});
 assert.equal(digest.digest('hex'),createHash('sha256').update(bytes).digest('hex'));
 await page.click('#yt-forget');
 await page.locator('#yt-forget').waitFor({state:'hidden',timeout:5000});
 assert.deepEqual(errors,[]);
 console.log('Mock upload passed, bytes',offset,'chunks',count,'SHA-256 matched. Mobile setup, saved channel restore, private lock and disconnect passed.');
}finally{await browser.close()}
