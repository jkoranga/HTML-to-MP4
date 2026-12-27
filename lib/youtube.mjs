import { randomBytes, createCipheriv, createDecipheriv, createHash, createHmac } from 'node:crypto';
import { z } from 'zod';
import { videoMetadata } from '../web/youtube-data.mjs';

const origin = 'https://html-to-mp4-pi.vercel.app';
const redirect = origin + '/api/youtube';
const client = '106490166356-j2n7cuagea0hh431elgnn15tmde8qo1t.apps.googleusercontent.com';
const scopes = ['youtube.upload','youtube.readonly','youtube'].map(s=>'https://www.googleapis.com/auth/'+s);
const upload = 'https://www.googleapis.com/upload/youtube/v3/videos';
const chunkSize = 2 * 1024 * 1024;
const random = () => randomBytes(32).toString('base64url');
// Keep the saved browser/worker session durable across normal mobile browser restarts.
// Google can still revoke the underlying refresh token; token refresh errors remain explicit.
const sessionLifetime = 365*86400;
const metadataSchema = z.object({
  snippet:z.object({title:z.string(),description:z.string(),tags:z.array(z.string()),
    categoryId:z.string().regex(/^\d{1,3}$/),defaultLanguage:z.string().min(2).max(20),
    defaultAudioLanguage:z.string().min(2).max(20)}).strict(),
  status:z.object({privacyStatus:z.enum(['private','unlisted','public']),publishAt:z.string().datetime().optional(),selfDeclaredMadeForKids:z.boolean(),
    containsSyntheticMedia:z.boolean(),license:z.enum(['youtube','creativeCommon']),
    embeddable:z.boolean(),publicStatsViewable:z.boolean()}).strict()
}).strict();
class Failure extends Error {
  constructor(status,message){super(message);this.status=status}
}
function requireThat(ok,status,message){ if(!ok)throw new Failure(status,message) }
const episodeIdPattern=/^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/;
const hashPattern=/^[a-f0-9]{64}$/i;
const titleKey=value=>String(value||'').trim().toLocaleLowerCase().replace(/\s+/g,' ');
function validate(metadata,worker){
  requireThat(metadataSchema.safeParse(metadata).success,400,'Upload requires valid metadata and an explicit audience.');
  const scheduled=Boolean(metadata.status.publishAt);
  requireThat(!scheduled||metadata.status.privacyStatus==='private',400,'Scheduled uploads must be private until publication.');
  requireThat(!worker||metadata.status.privacyStatus==='private'&&!scheduled,403,'Automation keys can upload private videos only.');
  try{
    const {title,description,tags}=metadata.snippet;
    return videoMetadata({title,description,tags:tags.join(','),hashtags:'',
      mode:scheduled?'scheduled':metadata.status.privacyStatus,publishAt:metadata.status.publishAt,
      audience:metadata.status.selfDeclaredMadeForKids?'kids':'general',
      categoryId:metadata.snippet.categoryId,defaultLanguage:metadata.snippet.defaultLanguage,
      defaultAudioLanguage:metadata.snippet.defaultAudioLanguage,
      containsSyntheticMedia:metadata.status.containsSyntheticMedia,
      license:metadata.status.license,embeddable:metadata.status.embeddable,
      publicStatsViewable:metadata.status.publicStatsViewable});
  }catch(e){throw new Failure(400,e.message)}
}

export function youtubeHandler({env,storage,request=fetch}){
  const ready = !!(env.YOUTUBE_CLIENT_SECRET?.trim() && env.BLOB_READ_WRITE_TOKEN &&
    /^[a-f0-9]{64}$/i.test(env.YOUTUBE_ENCRYPTION_KEY||''));
  const key = Buffer.from(env.YOUTUBE_ENCRYPTION_KEY||'','hex');
  // Bind each ciphertext to one purpose. A browser session cannot double as an API key.
  function seal(purpose,data,seconds){
    const iv=randomBytes(12), cipher=createCipheriv('aes-256-gcm',key,iv);
    cipher.setAAD(Buffer.from(purpose));
    const bytes=cipher.update(JSON.stringify({...data,until:seconds?Date.now()+seconds*1000:null}));
    return Buffer.concat([iv,bytes,cipher.final(),cipher.getAuthTag()]).toString('base64url');
  }
  function open(purpose,text){
    try{
      const raw=Buffer.from(text,'base64url');
      const cipher=createDecipheriv('aes-256-gcm',key,raw.subarray(0,12));
      cipher.setAAD(Buffer.from(purpose));
      cipher.setAuthTag(raw.subarray(-16));
      const data=JSON.parse(Buffer.concat([cipher.update(raw.subarray(12,-16)),cipher.final()]));
      if(!data.until||data.until>Date.now())return data;
    }catch{}
    throw new Failure(401,'Authorization expired or invalid. Reconnect the saved channel.');
  }
  const cookie=(name,val,ttl)=>'__Host-yt-'+name+'='+val+'; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age='+ttl;
  const pathFor=id=>'youtube/'+createHmac('sha256',key).update(id).digest('hex')+'.bin';
  const manifestPathFor=id=>'youtube-manifest/'+createHmac('sha256',key).update(id).digest('hex')+'.json';
  async function readSavedChannel(channelId){
    const path=pathFor(channelId);
    const blob=await storage.get(path,{access:'private',useCache:false});
    requireThat(blob?.stream,404,'Saved channel not found.');
    const record=open(path,await new Response(blob.stream).text());
    requireThat(record.channel?.id===channelId,401,'Saved channel changed.');
    return record;
  }
  async function read(auth){
    const record=await readSavedChannel(auth.id);
    requireThat(record.version===auth.version,401,'Connection replaced. Reconnect or generate a new key.');
    return record;
  }
  async function listSavedChannels(){
    if(typeof storage.list!=='function')return [];
    const listed=await storage.list({prefix:'youtube/',limit:1000});
    const blobs=(listed.blobs||[]).filter(item=>item.pathname.endsWith('.bin'));
    const results=await Promise.all(blobs.map(async item=>{
      try{
        const blob=await storage.get(item.pathname,{access:'private',useCache:false});
        if(!blob?.stream)return null;
        const record=open(item.pathname,await new Response(blob.stream).text());
        return record.channel?.id?record.channel:null;
      }catch{return null}
    }));
    return results.filter(Boolean);
  }
  async function readManifest(channelId){
    const blob=await storage.get(manifestPathFor(channelId),{access:'private',useCache:false});
    if(!blob?.stream)return {version:1,receipts:[]};
    try{
      const data=JSON.parse(await new Response(blob.stream).text());
      if(!data||data.version!==1||!Array.isArray(data.receipts))return {version:1,receipts:[]};
      return {version:1,receipts:data.receipts.slice(-500)};
    }catch{return {version:1,receipts:[]}}
  }
  async function writeManifest(channelId,manifest){
    await storage.put(manifestPathFor(channelId),JSON.stringify(manifest),{
      access:'private',addRandomSuffix:false,allowOverwrite:true,contentType:'application/json'
    });
  }
  function validateEpisode(body){
    requireThat(typeof body.episodeId==='string'&&episodeIdPattern.test(body.episodeId),400,
      'Upload requires a valid episode ID (letters, numbers, dots, dashes or underscores).');
    requireThat(typeof body.contentHash==='string'&&hashPattern.test(body.contentHash),400,
      'Upload requires a SHA-256 MP4 hash.');
    return {episodeId:body.episodeId,contentHash:body.contentHash.toLowerCase()};
  }
  async function findDuplicate(channelId,body){
    const {episodeId,contentHash}=validateEpisode(body);
    const manifest=await readManifest(channelId);
    const title=titleKey(body.metadata?.snippet?.title);
    const matches=manifest.receipts.filter(item=>item.channelId===channelId &&
      (item.episodeId===episodeId||item.contentHash===contentHash||titleKey(item.title)===title));
    return {duplicate:matches.length>0,episodeId,contentHash,matches:matches.slice(-5).map(item=>({
      episodeId:item.episodeId,contentHash:item.contentHash,title:item.title,videoId:item.videoId,
      uploadedAt:item.uploadedAt,studioUrl:item.studioUrl
    }))};
  }
  async function saveReceipt(channelId,receipt){
    const manifest=await readManifest(channelId);
    const withoutSame=manifest.receipts.filter(item=>item.episodeId!==receipt.episodeId&&item.contentHash!==receipt.contentHash);
    manifest.receipts=[...withoutSame,receipt].slice(-500);
    try{await writeManifest(channelId,manifest);return true}catch{return false}
  }
  async function google(url,opts){
    return request(url,{...opts,redirect:'manual',signal:AbortSignal.timeout(45000)});
  }
  async function token(fields){
    const r=await google('https://oauth2.googleapis.com/token',{method:'POST',body:new URLSearchParams({
      client_id:client,client_secret:env.YOUTUBE_CLIENT_SECRET.trim(),...fields
    })});
    const data=await r.json();
    if(fields.code&&!r.ok){
      const label=data.error==='invalid_client'?'client':data.error==='invalid_grant'?'grant':'exchange';
      throw Object.assign(new Failure(502,'Google could not confirm access.'),{connectionIssue:label});
    }
    requireThat(r.ok&&data.access_token, data.error==='invalid_grant'?401:502,
      data.error==='invalid_grant'?'Google authorization expired. Reconnect the channel.':'Google could not renew access. Check the OAuth client configuration.');
    return data;
  }
  async function channel(access){
    const r=await google('https://www.googleapis.com/youtube/v3/channels?part=snippet&mine=true',{
      headers:{Authorization:'Bearer '+access}});
    const data=await r.json();
    if(!r.ok||data.items?.length!==1||data.nextPageToken){
      const reason=data.error?.errors?.[0]?.reason;
      const label=reason==='accessNotConfigured'?'api_disabled':reason==='quotaExceeded'?'quota':
        !r.ok?'channel':data.items?.length?'multiple':'no_channel';
      throw Object.assign(new Failure(403,'Authorize a single YouTube channel and grant channel access.'),{connectionIssue:label});
    }
    const {id,snippet}=data.items[0];
    requireThat(id&&snippet?.title,403,'No channel found.');
    return {id,title:snippet.title,logo:snippet.thumbnails?.medium?.url||snippet.thumbnails?.default?.url};
  }
  function sessionEntries(data){
    if(Array.isArray(data?.channels)&&data.channels.length){
      return data.channels.filter(item=>item&&typeof item.id==='string'&&typeof item.version==='string').slice(0,25);
    }
    if(data?.id&&data?.version)return [{id:data.id,version:data.version}];
    return [];
  }
  function openBrowserEntries(cookieValue){
    if(!cookieValue)return [];
    try{return sessionEntries(open('browser',cookieValue))}catch{return []}
  }
  function openWorkerAuth(bearer){
    const raw=/^Bearer ([\w-]+)$/.exec(bearer)?.[1];
    if(!raw)throw new Failure(401,'Authorization expired or invalid. Reconnect the saved channel.');
    try{
      const single=open('worker',raw);
      return {entries:sessionEntries(single),activeId:single.id,isMulti:false};
    }catch{}
    const multi=open('worker-multi',raw);
    const entries=sessionEntries(multi);
    requireThat(entries.length>0,401,'Authorization expired or invalid. Reconnect the saved channel.');
    return {entries,activeId:entries[0].id,isMulti:true};
  }
  function sealBrowser(activeId,entries){
    const active=entries.find(e=>e.id===activeId)||entries[0];
    return seal('browser',{id:active.id,version:active.version,channels:entries.slice(0,25)},sessionLifetime);
  }
  async function authorize(code,flow,res,existingCookie){
    let t;
    try{
      t=await token({grant_type:'authorization_code',redirect_uri:redirect,
        code_verifier:flow.verifier,code});
    }catch(e){return e.connectionIssue||'exchange'}
    if(!t.refresh_token)return 'offline';
    if(!scopes.every(s=>t.scope?.split(' ').includes(s)))return 'permissions';
    let info;
    try{info=await channel(t.access_token)}catch(e){return e.connectionIssue||'channel'}
    const path=pathFor(info.id), version=random();
    const encrypted=seal(path,{channel:info,version,refresh:t.refresh_token,playlistsEnabled:true});
    try{
      await storage.put(path,encrypted,{access:'private',addRandomSuffix:false,allowOverwrite:true,
        contentType:'application/octet-stream'});
    }catch{return 'storage'}
    const previous=openBrowserEntries(existingCookie).filter(entry=>entry.id!==info.id);
    const merged=[...previous,{id:info.id,version}];
    res.setHeader('Set-Cookie',[cookie('flow','',0),cookie('browser',sealBrowser(info.id,merged),sessionLifetime)]);
  }
  async function start(body,record,worker){
    const {size,channelId}=body;
    requireThat(channelId===record.channel.id,409,'Selected channel changed. Review the upload.');
    requireThat(Number.isSafeInteger(size)&&size>0&&size<=256*1024**3,400,'Invalid MP4 size.');
    const episode=validateEpisode(body);
    const metadata=validate(body.metadata,worker);
    const duplicate=await findDuplicate(channelId,{...body,episodeId:episode.episodeId,contentHash:episode.contentHash,metadata});
    requireThat(!duplicate.duplicate,409,'Duplicate upload blocked. Matching episode ID, MP4 hash, or title already exists: '+
      duplicate.matches.map(item=>item.videoId||item.title).join(', '));
    const {access_token:access}=await token({grant_type:'refresh_token',refresh_token:record.refresh});
    requireThat((await channel(access)).id===channelId,409,'Google returned a different channel. Upload stopped.');
    const r=await google(upload+'?part=snippet,status&uploadType=resumable&notifySubscribers=false',{
      method:'POST',headers:{Authorization:'Bearer '+access,'Content-Type':'application/json',
        'X-Upload-Content-Type':'video/mp4','X-Upload-Content-Length':String(size)},body:JSON.stringify(metadata)});
    // Preserve Google's actionable error instead of collapsing every refusal
    // into a generic quota/permissions message. This is safe to expose: the
    // response contains only API reason/message, never OAuth tokens.
    if(!r.ok){
      const details=await r.json().catch(()=>null);
      const apiError=details?.error;
      const reason=apiError?.errors?.[0]?.reason||apiError?.status||('HTTP '+r.status);
      const message=apiError?.message||'YouTube rejected the upload request.';
      throw new Failure(r.status>=400&&r.status<500?r.status:502,
        'YouTube upload start failed ('+reason+'): '+message);
    }
    const url=r.headers.get('location');
    requireThat(url?.split('?')[0]===upload&&new URL(url).searchParams.has('upload_id'),502,
      'YouTube did not return a valid resumable upload session.');
    // The session URL and short-lived access token never appear in plaintext on the client.
    return {chunkSize,session:seal('transfer',{url,access,size,channelId,version:record.version,
      privacyStatus:metadata.status.privacyStatus,publishAt:metadata.status.publishAt,metadata,
      episodeId:episode.episodeId,contentHash:episode.contentHash},3300)};
  }
  async function finalizeReceipt(s,video){
    const uploadedAt=new Date().toISOString();
    const receipt={receiptVersion:1,episodeId:s.episodeId,contentHash:s.contentHash,size:s.size,
      channelId:s.channelId,title:s.metadata.snippet.title,description:s.metadata.snippet.description,
      tags:s.metadata.snippet.tags,visibility:s.privacyStatus,audience:s.metadata.status.selfDeclaredMadeForKids?'kids':'general',
      uploadedAt,videoId:video.id,studioUrl:'https://studio.youtube.com/video/'+encodeURIComponent(video.id)+'/edit'};
    const receiptSaved=await saveReceipt(s.channelId,receipt);
    return {id:video.id,status:{privacyStatus:s.privacyStatus,...(s.publishAt?{publishAt:s.publishAt}:{}),
      ...(receiptSaved?{}:{receiptWarning:'Upload confirmed, but the server could not save the receipt manifest.'})},
      receipt,receiptSaved};
  }
  async function startDirect(body,record,worker){
    const {size,channelId}=body;
    requireThat(!worker,403,'Direct browser uploads are for browser sessions.');
    requireThat(channelId===record.channel.id,409,'Selected channel changed. Review the upload.');
    requireThat(Number.isSafeInteger(size)&&size>0&&size<=256*1024**3,400,'Invalid MP4 size.');
    const episode=validateEpisode(body);
    const metadata=validate(body.metadata,false);
    const duplicate=await findDuplicate(channelId,{...body,episodeId:episode.episodeId,contentHash:episode.contentHash,metadata});
    requireThat(!duplicate.duplicate,409,'Duplicate upload blocked. Matching episode ID, MP4 hash, or title already exists: '+
      duplicate.matches.map(item=>item.videoId||item.title).join(', '));
    const {access_token:access}=await token({grant_type:'refresh_token',refresh_token:record.refresh});
    requireThat((await channel(access)).id===channelId,409,'Google returned a different channel. Upload stopped.');
    const r=await google(upload+'?part=snippet,status&uploadType=resumable&notifySubscribers=false',{
      method:'POST',headers:{Authorization:'Bearer '+access,'Content-Type':'application/json',
        Origin:origin,'X-Upload-Content-Type':'video/mp4','X-Upload-Content-Length':String(size)},body:JSON.stringify(metadata)});
    if(!r.ok){
      const details=await r.json().catch(()=>null);
      const apiError=details?.error;
      const reason=apiError?.errors?.[0]?.reason||apiError?.status||('HTTP '+r.status);
      const message=apiError?.message||'YouTube rejected the upload request.';
      throw new Failure(r.status>=400&&r.status<500?r.status:502,
        'YouTube upload start failed ('+reason+'): '+message);
    }
    const url=r.headers.get('location');
    requireThat(url?.split('?')[0]===upload&&new URL(url).searchParams.has('upload_id'),502,
      'YouTube did not return a valid resumable upload session.');
    // Direct URL is a single-video capability URI with no OAuth access/refresh tokens exposed.
    return {
      directUrl:url,
      chunkSize:4*1024*1024,
      session:seal('confirm',{size,channelId,version:record.version,
        privacyStatus:metadata.status.privacyStatus,publishAt:metadata.status.publishAt,metadata,
        episodeId:episode.episodeId,contentHash:episode.contentHash},3300)
    };
  }
  async function confirmDirect(body,record){
    const s=open('confirm',body.session);
    requireThat(record.version===s.version&&record.channel.id===s.channelId,403,'Upload belongs to another connection.');
    const videoId=String(body.videoId||'').trim();
    requireThat(/^[-_A-Za-z0-9]{6,}$/.test(videoId),400,'Invalid YouTube video ID.');
    const {access_token:access}=await token({grant_type:'refresh_token',refresh_token:record.refresh});
    const r=await google('https://www.googleapis.com/youtube/v3/videos?part=snippet,status&id='+encodeURIComponent(videoId),{
      headers:{Authorization:'Bearer '+access}});
    const info=await r.json().catch(()=>null);
    const video=info?.items?.[0];
    requireThat(r.ok&&video?.id===videoId&&video.snippet?.channelId===s.channelId&&video.status?.privacyStatus===s.privacyStatus,
      502,'Could not confirm the uploaded video. Check YouTube Studio before retrying.');
    return finalizeReceipt(s,video);
  }
  async function probeTransfer(body,entries){
    const s=open('transfer',body.session);
    const matched=entries.find(e=>e.id===s.channelId&&e.version===s.version);
    requireThat(matched,403,'Upload belongs to another connection.');
    const r=await google(s.url,{method:'PUT',headers:{Authorization:'Bearer '+s.access,
      'Content-Range':'bytes */'+s.size}});
    if(r.status===308){
      const range=/^bytes=0-(\d+)$/.exec(r.headers.get('range'));
      const next=range?Number(range[1])+1:0;
      requireThat(Number.isSafeInteger(next)&&next>=0&&next<=s.size,502,'Invalid resume range from YouTube.');
      return {next};
    }
    if(r.ok){
      const video=await r.json().catch(()=>null);
      if(video?.id&&video.status?.privacyStatus===s.privacyStatus&&video.snippet?.channelId===s.channelId){
        return finalizeReceipt(s,video);
      }
    }
    throw new Failure(502,'Could not probe upload progress. Check Studio before retrying.');
  }
  async function transfer(body,entries){
    const s=open('transfer',body.session);
    const matched=entries.find(e=>e.id===s.channelId&&e.version===s.version);
    requireThat(matched,403,'Upload belongs to another connection.');
    const {offset,data}=body;
    requireThat(Number.isSafeInteger(offset)&&offset>=0&&offset<s.size&&typeof data==='string'&&
      data.length<=Math.ceil(chunkSize/3)*4,400,'Invalid video chunk.');
    const bytes=Buffer.from(data,'base64');
    requireThat(bytes.length===Math.min(s.size-offset,chunkSize),400,'Incomplete video chunk.');
    const end=offset+bytes.length;
    const r=await google(s.url,{method:'PUT',headers:{Authorization:'Bearer '+s.access,
      'Content-Type':'video/mp4','Content-Range':'bytes '+offset+'-'+(end-1)+'/'+s.size},body:bytes});
    if(r.status===308){
      const range=/^bytes=0-(\d+)$/.exec(r.headers.get('range'));
      const next=range&&Number(range[1])+1;
      requireThat(next>offset&&next<=end&&next<s.size,502,'YouTube did not confirm the byte range. Check Studio before retrying.');
      return {next};
    }
    const video=r.ok?await r.json():null;
    requireThat(end===s.size&&video?.id&&video.status?.privacyStatus===s.privacyStatus&&video.snippet?.channelId===s.channelId,
      502,'Could not confirm the upload. Check YouTube Studio before retrying.');
    return finalizeReceipt(s,video);
  }
  async function thumbnail(body,record){
    const {videoId,mimeType,data}=body;
    requireThat(/^[-_A-Za-z0-9]{6,}$/.test(videoId||''),400,'Invalid YouTube video ID.');
    requireThat(['image/jpeg','image/png'].includes(mimeType),400,'Thumbnail must be JPG or PNG.');
    requireThat(typeof data==='string'&&data.length<=Math.ceil(2*1024*1024/3)*4+8,400,'Thumbnail is too large.');
    const bytes=Buffer.from(data,'base64');
    requireThat(bytes.length>0&&bytes.length<=2*1024*1024,400,'Thumbnail must be a non-empty image up to 2 MiB.');
    const {access_token:access}=await token({grant_type:'refresh_token',refresh_token:record.refresh});
    const details=await google('https://www.googleapis.com/youtube/v3/videos?part=snippet,status&id='+encodeURIComponent(videoId),{
      headers:{Authorization:'Bearer '+access}});
    const info=await details.json();
    requireThat(details.ok&&info.items?.length===1&&info.items[0].snippet?.channelId===record.channel.id,403,'Video does not belong to the saved channel.');
    const result=await google('https://www.googleapis.com/upload/youtube/v3/thumbnails/set?uploadType=media&videoId='+encodeURIComponent(videoId),{
      method:'POST',headers:{Authorization:'Bearer '+access,'Content-Type':mimeType},body:bytes
    });
    const bodyResult=await result.json().catch(()=>({}));
    if(!result.ok){
      const reason=bodyResult?.error?.errors?.[0]?.reason||bodyResult?.error?.status||'unknown';
      throw new Failure(result.status,'YouTube thumbnail rejected: '+reason+' (HTTP '+result.status+').');
    }
    requireThat(bodyResult?.items?.length,502,'YouTube did not confirm the custom thumbnail.');
    return {videoId,thumbnail:bodyResult.items[0]};
  }
  async function playlists(record){
    requireThat(record.playlistsEnabled,403,'Renew Google access and allow playlist permission.');
    const {access_token:access}=await token({grant_type:'refresh_token',refresh_token:record.refresh});
    const items=[];
    let page='';
    do{
      const url='https://www.googleapis.com/youtube/v3/playlists?part=snippet&mine=true&maxResults=50'+(page?'&pageToken='+encodeURIComponent(page):'');
      const r=await google(url,{headers:{Authorization:'Bearer '+access}});
      requireThat(r.ok,502,'YouTube could not load playlists. Renew Google access if permission changed.');
      const data=await r.json();
      items.push(...(data.items||[]).filter(item=>item.snippet?.channelId===record.channel.id)
        .map(item=>({id:item.id,title:item.snippet.title})));
      page=data.nextPageToken||'';
    }while(page&&items.length<200);
    return {playlists:items};
  }
  async function addToPlaylist(body,record){
    requireThat(record.playlistsEnabled,403,'Renew Google access and allow playlist permission.');
    requireThat(/^[-_A-Za-z0-9]{6,}$/.test(body.videoId||'')&&/^[-_A-Za-z0-9]{6,}$/.test(body.playlistId||''),400,'Choose a valid video and playlist.');
    const {access_token:access}=await token({grant_type:'refresh_token',refresh_token:record.refresh});
    const headers={Authorization:'Bearer '+access};
    const [video,playlist]=await Promise.all([
      google('https://www.googleapis.com/youtube/v3/videos?part=snippet&id='+encodeURIComponent(body.videoId),{headers}),
      google('https://www.googleapis.com/youtube/v3/playlists?part=snippet&id='+encodeURIComponent(body.playlistId),{headers})
    ]);
    requireThat(video.ok&&playlist.ok,502,'YouTube could not verify the video and playlist.');
    const [v,p]=await Promise.all([video.json(),playlist.json()]);
    requireThat(v.items?.[0]?.snippet?.channelId===record.channel.id&&p.items?.[0]?.snippet?.channelId===record.channel.id,403,'Video and playlist must belong to the saved channel.');
    const result=await google('https://www.googleapis.com/youtube/v3/playlistItems?part=snippet',{
      method:'POST',headers:{...headers,'Content-Type':'application/json'},
      body:JSON.stringify({snippet:{playlistId:body.playlistId,resourceId:{kind:'youtube#video',videoId:body.videoId}}})
    });
    const data=await result.json().catch(()=>({}));
    requireThat(result.ok&&data.id,502,'YouTube could not add the video to the playlist.');
    return {playlistId:body.playlistId,videoId:body.videoId,itemId:data.id};
  }
  return async function handler(req,res){
    res.setHeader('Cache-Control','private, no-store');
    res.setHeader('Referrer-Policy','no-referrer');
    res.setHeader('X-Content-Type-Options','nosniff');
    const json=(code,data)=>{res.statusCode=code;res.setHeader('Content-Type','application/json');res.end(JSON.stringify(data))};
    const query=new URL(req.url,origin).searchParams;
    const callback=req.method==='GET'&&(query.has('code')||query.has('error')||query.has('state'));
    const back=(outcome,receipt,flowId)=>{
      // Some mobile app browsers drop the fragment when returning from Google.
      const existing=res.getHeader('Set-Cookie')||[];
      res.setHeader('Set-Cookie',[...[existing].flat(),cookie('result',outcome,300)]);
      const params=new URLSearchParams({connection:outcome});
      if(receipt){
        params.set('receipt',receipt);
        params.set('flow',flowId);
      }
      res.writeHead(303,{Location:origin+'/#youtube?'+params});
      res.end();
    };
    try{
      requireThat(req.headers.host===new URL(origin).host,403,'Use the production YouTube upload page.');
      const cookies={};
      for(const part of (req.headers.cookie||'').split(';')){
        const m=/^__Host-yt-(browser|flow|result)=([\w-]+)$/.exec(part.trim());
        if(m)cookies[m[1]]=m[2];
      }
      if(req.method==='GET'&&!callback&&!ready)return json(200,{ready:false});
      requireThat(ready,503,'Server OAuth setup is incomplete.');
      if(callback){
        const state=query.get('state'),code=query.get('code');
        if(query.has('error')||!code)return back('canceled');
        if(!/^[A-Za-z0-9_-]{43}$/.test(state||'')||code.length>2048)return back('session');
        let flow;
        try{flow=open('oauth',cookies.flow)}catch{
          // Some mobile browsers drop Lax cookies during a cross-site redirect.
          // Completion requires the separate proof from the browser that started consent.
          return back('resume',seal('oauth-receipt',{state,code},300),state);
        }
        if(state!==flow.state)return back('state');
        const issue=await authorize(code,flow,res,cookies.browser);
        if(issue)res.setHeader('Set-Cookie',cookie('flow','',0));
        return back(issue||'saved');
      }
      const bearer=req.headers.authorization;
      const outcome=req.method==='GET'&&!bearer?cookies.result:undefined;
      if(outcome)res.setHeader('Set-Cookie',cookie('result','',0));
      if(req.method==='GET'&&!bearer&&!cookies.browser)return json(200,{ready:true,outcome});
      requireThat(['POST','GET'].includes(req.method),405,'Unsupported method.');
      if(req.method==='POST'){
        requireThat(req.headers.origin===origin||(!req.headers.origin&&bearer),403,'Origin denied.');
        requireThat(req.headers['content-type']?.split(';')[0]==='application/json',415,'Send JSON.');
      }
      const body=req.method==='POST'?req.body:{action:'status'};
      requireThat(body&&typeof body==='object',400,'Invalid request.');
      if(body.action==='connect'&&!bearer){
        const state=random(),verifier=random();
        res.setHeader('Set-Cookie',cookie('flow',seal('oauth',{state,verifier},600),600));
        const params=new URLSearchParams({client_id:client,redirect_uri:redirect,response_type:'code',
          access_type:'offline',prompt:'select_account consent',scope:scopes.join(' '),state,
          code_challenge_method:'S256',code_challenge:createHash('sha256').update(verifier).digest('base64url')});
        const proof=seal('oauth-tab',{state,verifier},600);
        return json(200,{url:'https://accounts.google.com/o/oauth2/v2/auth?'+params,proof});
      }
      if(body.action==='check_flow'&&!bearer){
        const flow=open('oauth',cookies.flow);
        requireThat(flow.state===body.state,409,'Another sign-in started. Use the most recent tab.');
        return json(200,{ok:true});
      }
      if(body.action==='resume_oauth'&&!bearer){
        requireThat(typeof body.proof==='string'&&body.proof.length<=1024&&
          typeof body.receipt==='string'&&body.receipt.length<=4096,400,'Invalid sign-in receipt.');
        let flow,receipt;
        try{flow=open('oauth-tab',body.proof)}catch{
          throw new Failure(401,'This recovery code is invalid or expired. Use the code from the current sign-in.');
        }
        try{receipt=open('oauth-receipt',body.receipt)}catch{
          throw new Failure(401,'The Google return expired. Start a new sign-in and finish within five minutes of returning.');
        }
        requireThat(flow.state===receipt.state,409,'This recovery code belongs to a different sign-in. Use the code you copied for this attempt.');
        const issue=await authorize(receipt.code,flow,res,cookies.browser);
        return json(200,{outcome:issue||'saved'});
      }
      // Status-only recovery: mobile OAuth hand-offs can lose the HttpOnly cookie,
      // while the encrypted saved channel remains in Blob. This never authorizes
      // uploads; mutations still require the cookie or trusted worker key.
      if(body.action==='status_saved'&&!bearer){
        requireThat(typeof body.channelId==='string'&&/^[A-Za-z0-9_-]{6,128}$/.test(body.channelId),400,'Invalid channel ID.');
        try{
          const blob=await storage.get(pathFor(body.channelId),{access:'private',useCache:false});
          if(!blob?.stream)return json(200,{saved:false});
          const cached=open(pathFor(body.channelId),await new Response(blob.stream).text());
          requireThat(cached.channel?.id===body.channelId,401,'Saved channel changed.');
          return json(200,{saved:true,channel:cached.channel});
        }catch{return json(200,{saved:false});}
      }
      const authState=bearer
        ? openWorkerAuth(bearer)
        : (()=>{
          const data=open('browser',cookies.browser);
          const entries=sessionEntries(data);
          requireThat(entries.length>0,401,'Authorization expired or invalid. Reconnect the saved channel.');
          return {entries,activeId:data.id||entries[0].id,isMulti:entries.length>1};
        })();
      async function resolveAuthorizedEntries(){
        const settled=await Promise.all(authState.entries.map(async entry=>{
          try{const rec=await read(entry);return {entry,record:rec}}catch{return null}
        }));
        return settled.filter(Boolean);
      }
      async function resolveTarget(preferredId){
        if(preferredId){
          const matched=authState.entries.find(e=>e.id===preferredId);
          if(matched)return {auth:matched,record:await read(matched)};
          // Preserve explicit 409 mismatch errors for single-channel callers passing a wrong channelId.
          if(!authState.isMulti&&authState.entries[0])return {auth:authState.entries[0],record:await read(authState.entries[0])};
          throw new Failure(403,'Channel is not authorized in this session.');
        }
        const primary=authState.entries.find(e=>e.id===authState.activeId)||authState.entries[0];
        return {auth:primary,record:await read(primary)};
      }
      if(body.action==='status'){
        const activeRecords=await resolveAuthorizedEntries();
        requireThat(activeRecords.length>0,401,'Authorization expired or invalid. Reconnect the saved channel.');
        const primaryItem=activeRecords.find(r=>r.record.channel.id===authState.activeId)||activeRecords[0];
        return json(200,{
          ready:true,
          channel:primaryItem.record.channel,
          channels:activeRecords.map(r=>({...r.record.channel,playlistsEnabled:!!r.record.playlistsEnabled})),
          playlistsEnabled:!!primaryItem.record.playlistsEnabled,
          outcome
        });
      }
      if(body.action==='saved_channels'&&!bearer){
        const active=await resolveAuthorizedEntries();
        const activeIds=new Set(active.map(r=>r.record.channel.id));
        const all=await listSavedChannels();
        return json(200,{channels:all,selected:authState.activeId,activeIds:[...activeIds]});
      }
      if(body.action==='select_saved_channel'&&!bearer){
        requireThat(typeof body.channelId==='string'&&/^[A-Za-z0-9_-]{6,128}$/.test(body.channelId),400,'Invalid channel ID.');
        const target=await readSavedChannel(body.channelId);
        const merged=[...authState.entries.filter(e=>e.id!==target.channel.id),{id:target.channel.id,version:target.version}];
        res.setHeader('Set-Cookie',cookie('browser',sealBrowser(target.channel.id,merged),sessionLifetime));
        return json(200,{channel:target.channel,playlistsEnabled:!!target.playlistsEnabled});
      }
      if(body.action==='multi_key'&&!bearer){
        const activeRecords=await resolveAuthorizedEntries();
        requireThat(activeRecords.length>0,401,'Connect at least one saved channel first.');
        const entries=activeRecords.map(r=>({id:r.record.channel.id,version:r.record.version}));
        return json(200,{
          key:seal('worker-multi',{channels:entries},sessionLifetime),
          channels:activeRecords.map(r=>r.record.channel)
        });
      }
      if(body.action==='chunk')return json(200,await transfer(body,authState.entries));
      if(body.action==='probe')return json(200,await probeTransfer(body,authState.entries));
      const {auth,record}=await resolveTarget(body.channelId);
      if(body.action==='check_duplicate'){
        requireThat(body.channelId===record.channel.id,409,'Selected channel changed. Review the upload.');
        return json(200,await findDuplicate(record.channel.id,body));
      }
      if(body.action==='playlists'&&!bearer)return json(200,await playlists(record));
      if(body.action==='add_to_playlist'&&!bearer)return json(200,await addToPlaylist(body,record));
      if(['disconnect','key'].includes(body.action))
        requireThat(!body.channelId||body.channelId===auth.id,409,'Saved channel changed. Reload to review it.');
      if(body.action==='key'&&!bearer)return json(200,{key:seal('worker',{id:auth.id,version:auth.version},sessionLifetime)});
      if(body.action==='disconnect'&&!bearer){
        const r=await google('https://oauth2.googleapis.com/revoke',{method:'POST',body:new URLSearchParams({token:record.refresh})});
        requireThat(r.ok||r.status===400,502,'Could not revoke access. Retry disconnecting.');
        await storage.del(pathFor(auth.id));
        const remaining=authState.entries.filter(e=>e.id!==auth.id);
        res.setHeader('Set-Cookie',remaining.length
          ? cookie('browser',sealBrowser(remaining[0].id,remaining),sessionLifetime)
          : cookie('browser','',0));
        return json(200,{ready:true,disconnected:auth.id,remaining:remaining.map(e=>e.id)});
      }
      if(body.action==='start_direct')return json(200,await startDirect(body,record,Boolean(bearer)));
      if(body.action==='confirm_direct')return json(200,await confirmDirect(body,record));
      if(body.action==='start')return json(200,await start(body,record,Boolean(bearer)));
      if(body.action==='thumbnail')return json(200,await thumbnail(body,record));
      throw new Failure(403,'Unsupported operation.');
    }catch(e){
      if(callback){
        res.setHeader('Set-Cookie',cookie('flow','',0));
        return back('failed');
      }
      if(e instanceof Failure)return json(e.status,{error:e.message});
      return json(502,{error:'Connection to storage or YouTube failed. Check Studio before repeating an upload.'});
    }
  };
}
