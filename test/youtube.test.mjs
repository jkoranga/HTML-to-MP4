import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash,randomBytes} from 'node:crypto';
import {youtubeHandler} from '../lib/youtube.mjs';
import {uploadPrivate,uploadThumbnail} from '../web/private-upload.mjs';
import {parseMetadata,videoMetadata} from '../web/youtube-data.mjs';

const host='html-to-mp4-pi.vercel.app', origin='https://'+host;
const metadata=videoMetadata({title:'Impact',mode:'private',audience:'general',description:'Test',hashtags:'#Test',tags:'one, two'});
const episode={episodeId:'episode-1',contentHash:'a'.repeat(64)};
function fixture(configured=true){
  const store=new Map(), writes=[], env=configured?{
    YOUTUBE_CLIENT_SECRET:'test-secret',YOUTUBE_ENCRYPTION_KEY:randomBytes(32).toString('hex'),BLOB_READ_WRITE_TOKEN:'test'
  }:{};
  const storage={
    async put(path,data,opts){assert.equal(opts.access,'private'); store.set(path,data)},
    async get(path,opts){
      assert.equal(opts.useCache,false);
      return store.has(path)?{stream:new Response(store.get(path)).body}:null;
    },
    async del(path){store.delete(path)}
  };
  const state={id:'channel-1',writes,store,refreshes:0};
  const request=async (url,opts)=>{
    const u=new URL(url);
    if(u.pathname==='/token'){
      assert.equal(opts.body.get('client_secret'),'test-secret');
      if(opts.body.has('code')){
        if(state.clientError)return Response.json({error:'invalid_client'},{status:401});
        assert.equal(createHash('sha256').update(opts.body.get('code_verifier')).digest('base64url'),state.challenge);
        return Response.json({refresh_token:'private-refresh',access_token:'consent',scope:state.scopes});
      }
      assert.equal(opts.body.get('refresh_token'),'private-refresh');
      state.refreshes++;
      if(state.expired)return Response.json({error:'invalid_grant'},{status:400});
      return Response.json({access_token:'new-access'});
    }
    if(u.pathname==='/revoke'){state.revoked=true;return new Response('')}
    if(u.pathname.endsWith('/channels'))return Response.json({items:[{id:state.id,snippet:{title:'Test channel'}}]});
    assert.equal(opts.headers.Authorization,'Bearer new-access');
    if(u.pathname.endsWith('/playlists'))return Response.json({items:[{id:'playlist123',snippet:{channelId:state.id,title:'Engineering'}}]});
    if(u.pathname.endsWith('/playlistItems'))return Response.json({id:'playlist-item-123'});
    if(u.pathname.endsWith('/videos')&&(!opts.method||opts.method==='GET'))
      return Response.json({items:[{snippet:{channelId:state.id}}]});
    if(u.pathname.includes('/thumbnails/set'))
      return Response.json({items:[{default:{url:'https://img.youtube.com/mock.jpg'}}]});
    if(opts.method==='POST'){
      assert.equal(u.searchParams.get('notifySubscribers'),'false');
      assert.deepEqual(JSON.parse(opts.body),state.expectedMetadata||metadata);
      return new Response('',{headers:{location:'https://www.googleapis.com/upload/youtube/v3/videos?upload_id=private-session'}});
    }
    writes.push(opts.body);
    if(state.interrupt)throw Error('private-session');
    if(opts.headers['Content-Range'].startsWith('bytes 0-2097151/'))
      return new Response(null,{status:308,headers:{Range:'bytes=0-2097151'}});
    return Response.json({id:'abc',status:{privacyStatus:state.expectedMetadata?.status.privacyStatus||'private'},snippet:{channelId:state.id}});
  };
  state.call=async(body,headers={},url='/api/youtube')=>{
    // Recreate the function to simulate separate Vercel instances.
    const handler=youtubeHandler({env,storage,request});
    const res={getHeader(k){return this[k]},setHeader(k,v){this[k]=v},writeHead(code,h){this.statusCode=code;Object.assign(this,h)},
      end(s){if(s)this.data=JSON.parse(s)}};
    await handler({method:body?'POST':'GET',url,headers:{host,origin,'content-type':'application/json',...headers},body},res);
    assert.doesNotMatch(JSON.stringify(res),/private-refresh|new-access|private-session|test-secret/);
    return res;
  };
  state.login=async()=>{
    const auth=await state.call({action:'connect'});
    const u=new URL(auth.data.url);
    assert.equal(u.searchParams.get('redirect_uri'),origin+'/api/youtube');
    assert.equal(u.searchParams.get('access_type'),'offline');
    state.challenge=u.searchParams.get('code_challenge');
    state.scopes=u.searchParams.get('scope');
    const flow={cookie:auth['Set-Cookie'].split(';')[0]};
    const callback='/api/youtube?code=mock&state='+u.searchParams.get('state');
    const mismatch=await state.call(null,flow,'/api/youtube?code=mock&state='+randomBytes(32).toString('base64url'));
    assert.match(mismatch.Location,/state$/);
    assert.equal((await state.call({action:'check_flow',state:u.searchParams.get('state')},flow)).data.ok,true);
    const saved=await state.call(null,flow,callback);
    if(state.clientError)return saved;
    assert.equal(saved.statusCode,303);
    assert.match(saved.Location,/saved$/);
    assert.match(saved['Set-Cookie'][1],/Secure; HttpOnly; SameSite=Lax/);
    const browser={cookie:saved['Set-Cookie'][1].split(';')[0]};
    const {channel}= (await state.call(null,browser)).data;
    const key=(await state.call({action:'key',channelId:channel.id},browser)).data.key;
    return {browser,key,worker:{authorization:'Bearer '+key},channelId:channel.id};
  };
  return state;
}
test('setup, CSRF and authentication fail closed',async()=>{
  assert.deepEqual((await fixture(false).call()).data,{ready:false});
  const {call}=fixture();
  assert.equal((await call({action:'connect'},{origin:'https://attacker.invalid'})).statusCode,403);
  assert.equal((await call({action:'start'})).statusCode,401);
  assert.equal((await call({action:'connect'},{host:'untrusted.invalid'})).statusCode,403);
});
test('fresh token, encrypted storage and 2 MiB transfer across cold starts',async t=>{
  const f=fixture(),{key,channelId}=await f.login();
  for(const [path,value] of f.store)assert.doesNotMatch(path+value,/channel-1|private-refresh/);
  t.mock.method(globalThis,'fetch',async (url,opts)=>{
    assert.equal(url,origin+'/api/youtube');
    assert.ok(opts.body.length<4000000);
    const r=await f.call(JSON.parse(opts.body),{authorization:opts.headers.Authorization,origin:undefined});
    return Response.json(r.data,{status:r.statusCode});
  });
  const bytes=randomBytes(2097162);
  const result=await uploadPrivate({key,channelId,metadata,blob:new Blob([bytes]),...episode});
  assert.equal(result.id,'abc');
  assert.equal(f.refreshes,1);
  assert.deepEqual(Buffer.concat(f.writes),bytes);
  const image=Buffer.from('thumbnail-bytes');
  const thumb=await uploadThumbnail({key,videoId:'abc123',blob:new Blob([image],{type:'image/jpeg'})});
  assert.equal(thumb.videoId,'abc123');
});
test('reject wrong channel, public, missing audience, scheduling and expired grant',async()=>{
  const f=fixture(),{worker,channelId}=await f.login();
  const start={action:'start',size:12,channelId,metadata,...episode};
  assert.equal((await f.call({...start,metadata:{...metadata,status:{privacyStatus:'private'}}},worker)).statusCode,400);
  assert.equal((await f.call({...start,metadata:{...metadata,status:{...metadata.status,privacyStatus:'public'}}},worker)).statusCode,403);
  assert.equal((await f.call({...start,metadata:{...metadata,status:{...metadata.status,publishAt:'tomorrow'}}},worker)).statusCode,400);
  assert.equal((await f.call({...start,channelId:'other'},worker)).statusCode,409);
  f.id='other';
  assert.equal((await f.call(start,worker)).statusCode,409);
  f.expired=true;
  assert.equal((await f.call(start,worker)).statusCode,401);
  assert.equal(f.writes.length,0);
});
test('saved browser can schedule and publish, worker key remains private only',async()=>{
  const f=fixture(),{browser,worker,channelId}=await f.login();
  const publishAt=new Date(Date.now()+86400000).toISOString();
  const scheduled=videoMetadata({title:'Scheduled short',description:'Scheduled test',tags:'science',hashtags:'#Shorts',
    mode:'scheduled',publishAt,audience:'general'});
  f.expectedMetadata=scheduled;
  assert.equal((await f.call({action:'start',channelId,size:3,metadata:scheduled,...episode},worker)).statusCode,403);
  const start=(await f.call({action:'start',channelId,size:3,metadata:scheduled,...episode},browser)).data;
  const done=(await f.call({action:'chunk',session:start.session,offset:0,data:'YWJj'},browser)).data;
  assert.equal(done.status.privacyStatus,'private');
  assert.equal(done.status.publishAt,publishAt);
  const publicMetadata=videoMetadata({title:'Public short',description:'Public test',tags:'science',hashtags:'#Shorts',
    mode:'public',audience:'general'});
  f.expectedMetadata=publicMetadata;
  const episode2={episodeId:'episode-2',contentHash:'b'.repeat(64)};
  assert.equal((await f.call({action:'start',channelId,size:3,metadata:publicMetadata,...episode2},worker)).statusCode,403);
  assert.equal((await f.call({action:'start',channelId,size:3,metadata:publicMetadata,...episode2},browser)).statusCode,200);
});
test('saved browser can list and add to its own playlist, worker cannot',async()=>{
  const f=fixture(),{browser,worker}=await f.login();
  const list=await f.call({action:'playlists'},browser);
  assert.deepEqual(list.data.playlists,[{id:'playlist123',title:'Engineering'}]);
  const added=await f.call({action:'add_to_playlist',playlistId:'playlist123',videoId:'video123456'},browser);
  assert.equal(added.data.itemId,'playlist-item-123');
  assert.equal((await f.call({action:'add_to_playlist',playlistId:'playlist123',videoId:'video123456'},worker)).statusCode,403);
});
test('manifest blocks a duplicate episode, title or MP4 hash before upload',async()=>{
  const f=fixture(),{worker,channelId}=await f.login();
  const start=(await f.call({action:'start',size:3,channelId,metadata,...episode},worker)).data;
  const done=(await f.call({action:'chunk',session:start.session,offset:0,data:'YWJj'},worker)).data;
  assert.equal(done.receiptSaved,true);
  const sameHash=await f.call({action:'start',size:3,channelId,metadata:{...metadata,snippet:{...metadata.snippet,title:'A different title'}},episodeId:'episode-new',contentHash:episode.contentHash},worker);
  assert.equal(sameHash.statusCode,409);
  const sameTitle=await f.call({action:'start',size:3,channelId,metadata,episodeId:'episode-other',contentHash:'c'.repeat(64)},worker);
  assert.equal(sameTitle.statusCode,409);
});
test('isolate transfers and revoke both browser and worker access',async()=>{
  const f=fixture(),{worker,browser,channelId}=await f.login();
  const session=(await f.call({action:'start',size:3,channelId,metadata,...episode},browser)).data.session;
  const chunk={action:'chunk',session,offset:0,data:'YWJj'};
  f.id='another';
  const other=await f.login();
  assert.equal((await f.call(chunk,other.worker)).statusCode,403);
  assert.equal((await f.call({...chunk,session:'tamper'+session},worker)).statusCode,401);
  assert.equal((await f.call({action:'key',channelId},worker)).statusCode,403);
  f.interrupt=true;
  assert.equal((await f.call(chunk,worker)).statusCode,502);
  assert.equal(f.writes.length,1);
  assert.equal((await f.call({action:'disconnect',channelId},browser)).statusCode,200);
  assert.ok(f.revoked);
  for(const headers of [worker,browser])assert.equal((await f.call(null,headers)).statusCode,401);
  assert.equal((await f.call(null,other.browser)).statusCode,200);
});

test('catch lost cookies before Google, report callback failures without credentials',async()=>{
  const f=fixture();
  assert.equal((await f.call({action:'check_flow',state:'unknown'})).statusCode,401);
  const missing=await f.call(null,{},'/api/youtube?code=abc&state=none');
  assert.match(missing.Location,/connection=session$/);
  f.clientError=true;
  const failed=await f.login();
  assert.match(failed.Location,/connection=client$/);
  const result=failed['Set-Cookie'].find(c=>c.startsWith('__Host-yt-result='));
  const check=await f.call(null,{cookie:result.split(';')[0]});
  assert.equal(check.data.outcome,'client');
  assert.match(check['Set-Cookie'],/Max-Age=0/);
  assert.equal(f.store.size,0);
});

test('finish consent after the browser omits its sign-in cookie on return',async()=>{
  const f=fixture();
  const begin=async()=>{
    const response=await f.call({action:'connect'});
    return {params:new URL(response.data.url).searchParams,proof:response.data.proof};
  };
  const other=await begin(), login=await begin();
  f.challenge=login.params.get('code_challenge');
  f.scopes=login.params.get('scope');
  const callback=await f.call(null,{},'/api/youtube?code=mock&state='+login.params.get('state'));
  const returned=new URLSearchParams(new URL(callback.Location).hash.split('?')[1]);
  assert.equal(returned.get('connection'),'resume');
  assert.doesNotMatch(callback.Location,/code=|mock/);
  assert.equal(f.store.size,0);
  const action={action:'resume_oauth',receipt:returned.get('receipt')};
  assert.equal((await f.call({...action,proof:other.proof})).statusCode,409);
  assert.equal((await f.call({...action,proof:'wrong'})).statusCode,401);
  assert.equal(f.store.size,0);
  const result=await f.call({...action,proof:login.proof});
  assert.equal(result.data.outcome,'saved');
  const cookie=result['Set-Cookie'].find(c=>c.startsWith('__Host-yt-browser='));
  assert.match(cookie,/Secure; HttpOnly; SameSite=Lax/);
  assert.equal((await f.call(null,{cookie:cookie.split(';')[0]})).data.channel.id,f.id);
});

test('multi-channel browser session keeps all channels active, mints multi_key, and disconnects individually',async()=>{
  const f=fixture();
  const loginWithCookie=async(existingCookie)=>{
    const auth=await f.call({action:'connect'},existingCookie?{cookie:existingCookie}:{});
    const u=new URL(auth.data.url);
    f.challenge=u.searchParams.get('code_challenge');
    f.scopes=u.searchParams.get('scope');
    const flowCookie=auth['Set-Cookie'].split(';')[0];
    const cookieHeader=existingCookie?flowCookie+'; '+existingCookie:flowCookie;
    const saved=await f.call(null,{cookie:cookieHeader},'/api/youtube?code=mock&state='+u.searchParams.get('state'));
    assert.equal(saved.statusCode,303);
    assert.match(saved.Location,/saved$/);
    return saved['Set-Cookie'][1].split(';')[0];
  };
  f.id='channel-a';
  const cookie1=await loginWithCookie();
  f.id='channel-b';
  const cookie2=await loginWithCookie(cookie1);
  const browser={cookie:cookie2};
  const status=(await f.call(null,browser)).data;
  assert.deepEqual(status.channels.map(c=>c.id).sort(),['channel-a','channel-b']);

  // Upload to both channels concurrently via the same browser cookie
  f.id='channel-a';
  const startA=(await f.call({action:'start',size:3,channelId:'channel-a',metadata,episodeId:'ep-a',contentHash:'1'.repeat(64)},browser)).data;
  assert.ok(startA.session);
  f.id='channel-b';
  const startB=(await f.call({action:'start',size:3,channelId:'channel-b',metadata,episodeId:'ep-b',contentHash:'2'.repeat(64)},browser)).data;
  assert.ok(startB.session);
  f.id='channel-a';
  const doneA=await f.call({action:'chunk',session:startA.session,offset:0,data:'YWJj'},browser);
  f.id='channel-b';
  const doneB=await f.call({action:'chunk',session:startB.session,offset:0,data:'YWJj'},browser);
  assert.equal(doneA.statusCode,200);
  assert.equal(doneB.statusCode,200);

  // Multi-channel worker key covers both channels and enforces private-only
  const multi=(await f.call({action:'multi_key'},browser)).data;
  assert.deepEqual(multi.channels.map(c=>c.id).sort(),['channel-a','channel-b']);
  const multiWorker={authorization:'Bearer '+multi.key};
  assert.equal((await f.call(null,multiWorker)).data.channels.length,2);
  const pubMeta=videoMetadata({title:'Blocked',description:'x',tags:'',hashtags:'',mode:'public',audience:'general'});
  f.id='channel-a';
  assert.equal((await f.call({action:'start',size:3,channelId:'channel-a',metadata:pubMeta,episodeId:'ep-pub',contentHash:'3'.repeat(64)},multiWorker)).statusCode,403);
  f.id='channel-b';
  const meta2=videoMetadata({title:'Impact Multi',description:'Test',tags:'one, two',hashtags:'#Test',mode:'private',audience:'general'});
  f.expectedMetadata=meta2;
  assert.equal((await f.call({action:'start',size:3,channelId:'channel-b',metadata:meta2,episodeId:'ep-mb',contentHash:'4'.repeat(64)},multiWorker)).statusCode,200);

  // Disconnecting one channel keeps the second channel alive
  const disc=await f.call({action:'disconnect',channelId:'channel-a'},browser);
  assert.equal(disc.statusCode,200);
  assert.deepEqual(disc.data.remaining,['channel-b']);
  const afterCookie=disc['Set-Cookie'].split(';')[0];
  assert.deepEqual((await f.call(null,{cookie:afterCookie})).data.channels.map(c=>c.id),['channel-b']);
});

test('parseMetadata supports dual Short/Long episode JSON bundles and Devanagari hashtags',()=>{
  const bundleJson=JSON.stringify({
    channelName:'Anant Akhyan (@AnantAkhyan)',
    topic:'Lanka Dahan',
    short:{
      title:'हनुमान जी ने सोने की लंका क्यों जलाई? | Lanka Dahan #Shorts',
      alternateTitles:['लंका जल गई, पर हनुमान जी की पूँछ क्यों नहीं जली? | Sundarkand','माता सीता की एक प्रार्थना | Anant Akhyan'],
      duration_sec:57.27,
      description:'लंका दहन केवल आग की नहीं, धर्म की रक्षा की कथा है।\n\n#AnantAkhyan #Shorts #हनुमान',
      render:{file:'AnantAkhyan-Ep03-Short-9x16.mp4',size_bytes:30165580,duration_sec:57.27,video:'1080x1920 @ 30/1',sha256:'4'.repeat(64),episodeId:'ep-4444444444444444'}
    },
    long:{
      title:'लंका दहन की संपूर्ण कथा | Sundarkand Explained in Hindi',
      alternateTitles:['Lanka Dahan Complete Story'],
      duration_sec:228.37,
      description:'वाल्मीकि रामायण पर आधारित संपूर्ण व्याख्या।\n\nChapters:\n00:00 अशोक वाटिका\n\n#AnantAkhyan #HindiMythology',
      render:{file:'AnantAkhyan-Ep03-Long-16x9.mp4',size_bytes:101437297,duration_sec:228.37,video:'1920x1080 @ 30/1',sha256:'6'.repeat(64),episodeId:'ep-6666666666666666'}
    },
    audience:'general',
    visibility:'private',
    syntheticMediaDisclosure:true
  });
  const parsed=parseMetadata(bundleJson);
  assert.ok(parsed.bundle?.variants.short);
  assert.ok(parsed.bundle?.variants.long);
  assert.equal(parsed.bundle.channelName,'Anant Akhyan (@AnantAkhyan)');
  assert.equal(parsed.bundle.variants.short.titles.length,3);
  assert.equal(parsed.bundle.variants.short.episodeId,'ep-4444444444444444');
  assert.equal(parsed.bundle.variants.short.mode,'private');
  assert.equal(parsed.bundle.variants.short.audience,'general');
  assert.equal(parsed.bundle.variants.short.containsSyntheticMedia,true);
  assert.equal(parsed.bundle.variants.short.defaultLanguage,'hi');
  assert.match(parsed.bundle.variants.short.hashtags,/#हनुमान/);
  assert.doesNotMatch(parsed.bundle.variants.short.description,/#Shorts/);
  assert.equal(parsed.bundle.variants.long.episodeId,'ep-6666666666666666');
  assert.match(parsed.bundle.variants.long.description,/Chapters:/);

  const shortMeta=videoMetadata({...parsed.bundle.variants.short,title:parsed.bundle.variants.short.titles[0]});
  assert.equal(shortMeta.status.privacyStatus,'private');
  assert.equal(shortMeta.status.containsSyntheticMedia,true);
  assert.equal(shortMeta.snippet.defaultLanguage,'hi');
  assert.match(shortMeta.snippet.description,/#हनुमान/);

  const longMeta=videoMetadata({...parsed.bundle.variants.long,title:parsed.bundle.variants.long.titles[0],relatedVideo:'dQw4w9WgXcQ'});
  assert.match(longMeta.snippet.description,/Related video: https:\/\/www\.youtube\.com\/watch\?v=dQw4w9WgXcQ/);

  // Legacy flat JSON still works
  const flat=parseMetadata(JSON.stringify({title:'Hello',description:'World\n\n#Tag',tags:'a, b'}));
  assert.equal(flat.bundle,undefined);
  assert.deepEqual(flat.titles,['Hello']);
  assert.equal(flat.hashtags,'#Tag');
  assert.equal(flat.tags,'a, b');
});

test('parseMetadata supports short_9x16/long_16x9 schema, titles object map, nested compliance, and chapters',()=>{
  const ep01=JSON.stringify({
    channel:'@AnantAkhyan',
    episode:'Ep01',
    topic:'Krishna Leela — Govardhan Parvat Leela',
    scriptural_source:'Srimad Bhagavatam Canto 10',
    compliance:{visibility:'private',ai_synthetic_media_disclosure:true},
    short_9x16:{
      duration_seconds:58.6,
      voice_engine:'Orus (hi-IN)',
      titles:{
        hindi:'7 साल के श्रीकृष्ण ने कैसे उठाया पूरा गोवर्धन पर्वत? | गोवर्धन लीला #shorts',
        hinglish:'Jab 7 Saal Ke Krishna Ne Uthaya Govardhan Parvat! | Indra Ka Ahankar #shorts'
      },
      description:'अद्भुत गोवर्धन लीला।\n\n#KrishnaLeela #Shorts #HindiMythology',
      hashtags:['#KrishnaLeela','#shorts','#SanatanDharma'],
      tags:['Krishna Leela','Govardhan Leela']
    },
    long_16x9:{
      duration_seconds:293.1,
      voice_engine:'Charon (hi-IN)',
      titles:{
        hindi:'गोवर्धन लीला: जब 7 साल के श्रीकृष्ण ने तोड़ा देवराज इंद्र का अहंकार | संपूर्ण कथा | Anant Akhyan',
        hinglish:'Govardhan Leela Explained | Srimad Bhagavatam'
      },
      chapters:[{timestamp:'0:00',title:'परिचय'},{timestamp:'0:17',title:'अध्याय 1'}],
      description:'संपूर्ण गोवर्धन लीला।\n\n#GovardhanLeela #AnantAkhyan',
      hashtags:['#GovardhanLeela','#Govinda'],
      tags:['Govardhan Leela full story in Hindi']
    }
  });
  const parsed=parseMetadata(ep01);
  assert.ok(parsed.bundle?.variants.short);
  assert.ok(parsed.bundle?.variants.long);
  assert.equal(parsed.bundle.channelName,'@AnantAkhyan');
  assert.equal(parsed.bundle.episode,'Ep01');
  const s=parsed.bundle.variants.short;
  const l=parsed.bundle.variants.long;
  assert.equal(s.titles.length,2);
  assert.equal(s.mode,'private');
  assert.equal(s.containsSyntheticMedia,true);
  assert.equal(s.defaultLanguage,'hi');
  assert.equal(s.voice,'Orus (hi-IN)');
  assert.equal(s.durationSec,58.6);
  assert.equal(s.episodeId,'');
  // Case-insensitive hashtag dedupe (#Shorts + #shorts -> one #Shorts)
  assert.equal(s.hashtags.match(/#shorts/gi)?.length,1);
  assert.match(s.hashtags,/#SanatanDharma/);
  assert.equal(s.tags,'Krishna Leela, Govardhan Leela');
  // Missing chapters appended automatically when not already in description
  assert.match(l.description,/Chapters:\n0:00 परिचय\n0:17 अध्याय 1/);
  assert.equal(l.episodeId,'');
  // Unrecognized empty JSON throws clear error
  assert.throws(()=>parseMetadata('{"foo":"bar"}'),/Unrecognized metadata JSON/);
});

test('direct upload (start_direct/confirm_direct), probe resume, and Blob-free chunk relay',async()=>{
  const f=fixture();
  const {browser,worker,channelId}=await f.login();

  // Worker keys cannot call start_direct
  const denied=await f.call({action:'start_direct',size:12,channelId,metadata,...episode},worker);
  assert.equal(denied.statusCode,403);

  // Confirm direct upload verifies video ownership via Google & saves receipt
  const env={YOUTUBE_CLIENT_SECRET:'test-secret',YOUTUBE_ENCRYPTION_KEY:randomBytes(32).toString('hex'),BLOB_READ_WRITE_TOKEN:'test'};
  const store=new Map();
  let getCalls=0;
  const storage={
    async put(p,d){store.set(p,d)},
    async get(p){getCalls++;return store.has(p)?{stream:new Response(store.get(p)).body}:null},
    async del(p){store.delete(p)}
  };
  let challenge,scopes;
  const request=async(url,opts)=>{
    const u=new URL(url);
    if(u.pathname==='/token'){
      if(opts.body.has('code'))return Response.json({refresh_token:'r',access_token:'a',scope:scopes});
      return Response.json({access_token:'new-a'});
    }
    if(u.pathname.endsWith('/channels'))return Response.json({items:[{id:'ch1',snippet:{title:'Ch 1'}}]});
    if(u.pathname.endsWith('/videos')&&(!opts.method||opts.method==='GET'))
      return Response.json({items:[{id:'vidDirect1',snippet:{channelId:'ch1'},status:{privacyStatus:'private'}}]});
    if(opts.method==='POST')
      return new Response('',{headers:{location:'https://www.googleapis.com/upload/youtube/v3/videos?upload_id=dir-1'}});
    if(opts.headers['Content-Range']==='bytes */100')
      return new Response(null,{status:308,headers:{Range:'bytes=0-49'}});
    return new Response(null,{status:308,headers:{Range:'bytes=0-9'}});
  };
  const call=async(body,headers={},url='/api/youtube')=>{
    const h=youtubeHandler({env,storage,request});
    const res={getHeader(k){return this[k]},setHeader(k,v){this[k]=v},writeHead(c,x){this.statusCode=c;Object.assign(this,x)},end(s){if(s)this.data=JSON.parse(s)}};
    await h({method:body?'POST':'GET',url,headers:{host,origin,'content-type':'application/json',...headers},body},res);
    return res;
  };
  const auth=await call({action:'connect'});
  const au=new URL(auth.data.url);
  challenge=au.searchParams.get('code_challenge');scopes=au.searchParams.get('scope');
  const cb=await call(null,{cookie:auth['Set-Cookie'].split(';')[0]},'/api/youtube?code=ok&state='+au.searchParams.get('state'));
  const br={cookie:cb['Set-Cookie'][1].split(';')[0]};

  const dStart=await call({action:'start_direct',size:100,channelId:'ch1',metadata,...episode},br);
  assert.equal(dStart.statusCode,200);
  assert.equal(dStart.data.chunkSize,4*1024*1024);
  assert.match(dStart.data.directUrl,/^https:\/\/www\.googleapis\.com\/upload\/youtube\/v3\/videos\?upload_id=dir-1$/);
  assert.doesNotMatch(JSON.stringify(dStart.data),/new-a|test-secret|"r"/);
  const confirmed=await call({action:'confirm_direct',channelId:'ch1',session:dStart.data.session,videoId:'vidDirect1'},br);
  assert.equal(confirmed.statusCode,200);
  assert.equal(confirmed.data.id,'vidDirect1');
  assert.equal(confirmed.data.receiptSaved,true);

  // Relay chunk & probe must NOT hit Blob storage at all!
  const ep2={episodeId:'ep-relay-2',contentHash:'b'.repeat(64)};
  const meta2=videoMetadata({title:'Relay Fast',mode:'private',audience:'general',description:'d',hashtags:'',tags:''});
  const rStart=await call({action:'start',size:100,channelId:'ch1',metadata:meta2,...ep2},br);
  assert.equal(rStart.statusCode,200);
  const readsBefore=getCalls;
  const probed=await call({action:'probe',session:rStart.data.session},br);
  assert.equal(probed.statusCode,200);
  assert.equal(probed.data.next,50);
  assert.equal(getCalls,readsBefore,'probe must skip Blob reads');
});




