import { chromium } from '../mcp/node_modules/playwright-core/index.mjs';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import assert from 'node:assert/strict';
const browser=await chromium.launch({executablePath:process.env.CHROME_PATH||'/usr/bin/chromium',chromiumSandbox:true});
const mp4=process.argv[2];
const bytes=mp4?readFileSync(mp4):Buffer.alloc(5000000,42),digest=createHash('sha256');
try{
 const page=await browser.newPage({viewport:{width:375,height:800}});
 let ready=false,channel,outcome,offset=0,count=0,resumeCount=0,starts=0,uploadApprovalCount=0,persistentApprovals=0,mode="single";
 const proof='x'.repeat(128),flow='y'.repeat(43);
 const errors=[];
 page.on('pageerror',e=>errors.push(e.message));
 page.on('dialog',d=>{
   if(d.message().startsWith('Automatically upload')){
     assert.match(d.message(),/Mock channel/);
     assert.match(d.message(),/Visibility: private/);
     assert.match(d.message(),/Audience: Not made for kids/);
     uploadApprovalCount++;
   }
   if(d.message().startsWith('Enable automatic private uploads')){
     assert.match(d.message(),/Mock channel/);
     persistentApprovals++;
   }
   void d.accept();
 });
 const mockRoute=async route=>{
   const req=route.request(),url=new URL(req.url());
   if(url.host!=='html-to-mp4-pi.vercel.app')return route.abort();
   if(url.pathname==='/api/youtube'){
     const body=req.postDataJSON();
     if(req.method()==='GET')return route.fulfill({json:{ready,channel,outcome}});
     if(body.action==='connect')return route.fulfill({json:{
       url:'https://accounts.google.com/o/oauth2/v2/auth?state='+flow,proof
     }});
     if(body.action==='resume_oauth'){
       assert.equal(body.proof,proof);
       assert.equal(body.receipt,'offline-test-receipt');
       channel={title:'Mock channel',id:'mock-id'};
       resumeCount++;
       return route.fulfill({json:{outcome:'saved'}});
     }
     assert.ok(body.channelId||body.action==='chunk');
     if(body.action==='check_duplicate'){
       assert.equal(body.channelId,channel.id);
       assert.match(body.episodeId,/^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/);
       assert.match(body.contentHash,/^[a-f0-9]{64}$/);
       return route.fulfill({json:{duplicate:false,matches:[]}});
     }
     if(body.action==='start'){
       starts++;
       if(mode==='single')await new Promise(resolve=>setTimeout(resolve,2400));
       else await new Promise(resolve=>setTimeout(resolve,250));
       assert.equal(body.metadata.status.privacyStatus,'private');
       assert.equal(body.channelId,channel.id);
       assert.match(body.episodeId,/^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/);
       assert.match(body.contentHash,/^[a-f0-9]{64}$/);
       assert.equal(body.size,mode==='single'?bytes.length:(mode==='automatic'?body.size:11));
       assert.equal(body.metadata.status.selfDeclaredMadeForKids,false);
       return route.fulfill({json:{session:mode==='single'?'mock':body.metadata.snippet.title,chunkSize:2097152}});
     }
     if(body.action==='disconnect'){channel=null;return route.fulfill({json:{ready}})}
     assert.equal(body.action,'chunk');
     if(mode==='automatic'){
       assert.match(Buffer.from(body.data,'base64').toString(),/^automatic-/);
       return route.fulfill({json:{id:'auto-'+starts,status:{privacyStatus:'private'}}});
     }
     assert.equal(body.offset,offset);
     const chunk=Buffer.from(body.data,'base64');
     digest.update(chunk);offset+=chunk.length;count++;
     return route.fulfill({json:offset===bytes.length?{id:'fake',status:{privacyStatus:'private'}}:{next:offset}});
   }
   const name=url.pathname==='/'?'index.html':url.pathname.slice(1);
   if(!/^[a-z0-9.-]+$/.test(name))return route.abort();
   return route.fulfill({path:'web/'+name,contentType:name.endsWith('.mjs')?'text/javascript':undefined});
 };
 await page.route('**/*',mockRoute);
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
 await page.evaluate(({proof,flow})=>localStorage.setItem('yt-connection-in-progress',JSON.stringify({
   state:flow,proof,expires:Date.now()+60000
 })),{proof,flow});
 const returnUrl='https://html-to-mp4-pi.vercel.app/#youtube?connection=resume&receipt=offline-test-receipt&flow='+flow;
 await page.goto(returnUrl);
 await page.reload();
 await page.locator('#yt-key').waitFor({timeout:4000});
 assert.match(await page.innerText('#yt-connection-note'),/Mock channel · Saved/);
 assert.equal(resumeCount,1);
 assert.equal(new URL(page.url()).hash,'#youtube');
 assert.equal(await page.evaluate(()=>localStorage.getItem('yt-connection-in-progress')),null);
 assert.equal(await page.inputValue('#yt-mode'),'public');
 assert.ok(await page.locator('#yt-mode option[value="public"]').isEnabled());
 await page.selectOption('#yt-mode','scheduled');
 assert.ok(await page.locator('#yt-schedule-field').isVisible());
 await page.fill('#yt-publishAt','2030-01-02T13:30');
 await page.selectOption('#yt-mode','private');
 assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
 assert.equal(await page.inputValue('#yt-audience'),'general');
 await page.selectOption('#yt-audience','kids');
 await page.reload();
 assert.equal(await page.inputValue('#yt-audience'),'kids');
 await page.locator('#yt-key').waitFor();
 await page.selectOption('#yt-audience','general');
 await page.fill('#yt-title','Test video');
 await page.click('#yt-arm');
 await page.fill('#yt-title','Test video updated');
 assert.ok(await page.locator('#yt-cancel').isHidden());
 await page.click('#yt-arm');
 await page.setInputFiles('#yt-file',{name:'test.mp4',mimeType:'video/mp4',buffer:bytes});
 await page.evaluate(()=>{
   const video=document.querySelector('#yt-file').files[0];
   location.hash='#home';
   const render=new CustomEvent('mp4-rendered',{detail:{blob:video,name:'test.mp4'}});
   window.dispatchEvent(render);
   window.dispatchEvent(render);
 });
 await page.getByText('0:01 elapsed',{exact:true}).waitFor({timeout:5000});
 assert.match(await page.innerText('#yt-transfer-stats'),/^0% · /);
 await page.locator('#youtube-output').waitFor({timeout:60000});
 assert.match(await page.innerText('#yt-transfer-result'),/Visibility: private.*Video ID: fake/);
 assert.match(await page.innerText('#yt-transfer-video'),/Test video updated · Mock channel/);
 assert.equal(starts,1);
 assert.equal(uploadApprovalCount,2);
 assert.equal(await page.locator('#yt-progress').getAttribute('value'),'100');
 assert.equal(digest.digest('hex'),createHash('sha256').update(bytes).digest('hex'));
 await page.evaluate(()=>location.hash='#youtube');
 await page.fill('#yt-title','Automatic video');
 await page.locator('#yt-auto-enable').click();
 assert.equal(persistentApprovals,1);
 assert.ok(await page.locator('#yt-arm').isHidden());
 await page.evaluate(()=>location.hash='#home');
 await page.reload();
 await page.locator('#yt-auto-render-state').filter({hasText:/Automatic uploads on for Mock channel/}).waitFor({timeout:5000});
 mode='automatic';
 const emit=async (...ids)=>{
   for(const id of ids){
     await page.evaluate(id=>{
       document.querySelector('#yt-title').value='Automatic '+id;
       window.dispatchEvent(new CustomEvent('mp4-rendered',{
         detail:{id,blob:new Blob(['automatic-'+id],{type:'video/mp4'}),name:'test.mp4'}
       }));
     },id);
     await page.waitForTimeout(150);
   }
 };
 await emit('render-1','render-1','render-2');
 await page.getByText(/Video ID: auto-3/).waitFor({timeout:7000});
 assert.equal(starts,3);
 assert.equal(persistentApprovals,1);
 await page.evaluate(()=>location.hash='#youtube');
 await page.selectOption('#yt-mode','draft');
 await page.evaluate(()=>location.hash='#home');
 await page.reload();
 await page.locator('#yt-auto-render-state').filter({hasText:/Select Private upload to resume/}).waitFor({timeout:5000});
 await emit('render-draft');
 await page.evaluate(()=>location.hash='#youtube');
 await page.selectOption('#yt-mode','private');
 await page.locator('#yt-auto-off').click();
 await page.reload();
 await page.locator('#yt-auto-enable').waitFor({timeout:5000});
 await emit('render-after-revoke');
 assert.equal(starts,3);
 await page.click('#yt-forget');
 await page.locator('#yt-forget').waitFor({state:'hidden',timeout:5000});
 // A fresh browser context has neither the original cookies nor either storage entry.
 await page.context().grantPermissions(['clipboard-read','clipboard-write'],{origin:'https://html-to-mp4-pi.vercel.app'});
 await page.locator('#yt-save-channel').click();
 await page.locator('#yt-copy-recovery').click();
 const copied=await page.evaluate(()=>navigator.clipboard.readText());
 assert.equal(copied,'ytb1_'+proof);
 const otherBrowser=await browser.newContext({viewport:{width:375,height:800}});
 const returned=await otherBrowser.newPage();
 returned.on('pageerror',e=>errors.push(e.message));
 await returned.route('**/*',mockRoute);
 await returned.goto(returnUrl);
 await returned.locator('#yt-recovery-code').fill(copied);
 await returned.getByRole('button',{name:'Complete connection'}).click();
 await returned.getByText('Mock channel · Saved for private uploads',{exact:true}).waitFor({timeout:5000});
 assert.equal(resumeCount,2);
 assert.equal(await returned.locator('#yt-recovery-code').inputValue(),'');
 await otherBrowser.close();
 assert.deepEqual(errors,[]);
 console.log('Mock upload passed, bytes',offset,'chunks',count,'SHA-256 matched. One-time approval, reload, queue, duplicate render, draft and disable passed.');
}finally{await browser.close()}
