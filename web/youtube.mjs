import {serverRequest,uploadPrivate,uploadThumbnail as uploadSavedThumbnail} from './private-upload.mjs';
import {getChannel,parseMetadata,uploadThumbnail,uploadVideo,videoMetadata} from './youtube-data.mjs';

const $ = id => document.getElementById(id);
const value = name => $('yt-'+name).value;
const fields=['title','description','hashtags','tags','relatedVideo','episodeId','mode','publishAt','audience','categoryId','defaultLanguage','defaultAudioLanguage','containsSyntheticMedia','license','embeddable','publicStatsViewable'];
const draftKey='peeksembly-youtube-draft';
const automaticKey='youtube-automatic-private-uploads';
const receiptsKey='peeksembly-youtube-receipts';
// Channel metadata is non-secret and lets the UI distinguish a lost browser
// cookie from an explicit disconnect. Mutations still require server auth.
const savedChannelKey='peeksembly-saved-channel';
// OAuth web client IDs are public. Only use the shared client on its authorized origin.
const hostedClient = location.origin === 'https://html-to-mp4-pi.vercel.app'
  ? '106490166356-j2n7cuagea0hh431elgnn15tmde8qo1t.apps.googleusercontent.com'
  : '';
const clientKey='peeksembly-google-client';
const scope='https://www.googleapis.com/auth/youtube.upload https://www.googleapis.com/auth/youtube.readonly https://www.googleapis.com/auth/youtube';
let credentials,selected,armed,busy=false,oauthRequest=0;
const accounts=new Map();
let googleScript, expiryTimer, connectionRestore;
const autoQueue=[];
const seenRenders=new Set();
const download=$('download');
const say=text=>{$('yt-status').textContent=text};
async function sha256Blob(blob){
  const bytes=await blob.arrayBuffer();
  const digest=await crypto.subtle.digest('SHA-256',bytes);
  return [...new Uint8Array(digest)].map(byte=>byte.toString(16).padStart(2,'0')).join('');
}
function episodeIdValid(id){return /^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/.test(id)}
function readReceipts(){
  try{const data=JSON.parse(localStorage.getItem(receiptsKey)||'[]');return Array.isArray(data)?data.slice(-500):[]}catch{return []}
}
function writeReceipt(receipt){
  try{
    const records=readReceipts().filter(item=>item.episodeId!==receipt.episodeId&&item.contentHash!==receipt.contentHash);
    records.push(receipt);
    localStorage.setItem(receiptsKey,JSON.stringify(records.slice(-500)));
  }catch{}
}
function duplicateLocal(channelId,episodeId,contentHash,title){
  const normalized=String(title||'').trim().toLocaleLowerCase().replace(/\s+/g,' ');
  return readReceipts().find(item=>item.channelId===channelId &&
    (item.episodeId===episodeId||item.contentHash===contentHash||
      String(item.title||'').trim().toLocaleLowerCase().replace(/\s+/g,' ')===normalized));
}
function receiptFor(result,metadata,account,episodeId,contentHash,size){
  return result.receipt||{receiptVersion:1,episodeId,contentHash,size,channelId:account.channel.id,
    channelTitle:account.channel.title,title:metadata.snippet.title,description:metadata.snippet.description,
    tags:metadata.snippet.tags,visibility:result.status?.privacyStatus||metadata.status.privacyStatus,
    audience:metadata.status.selfDeclaredMadeForKids?'kids':'general',uploadedAt:new Date().toISOString(),
    videoId:result.id,studioUrl:'https://studio.youtube.com/video/'+encodeURIComponent(result.id)+'/edit'};
}
function offerReceipt(receipt){
  writeReceipt(receipt);
  const link=$('youtube-receipt');
  try{
    if(link.dataset.url)URL.revokeObjectURL(link.dataset.url);
    const url=URL.createObjectURL(new Blob([JSON.stringify(receipt,null,2)+'\n'],{type:'application/json'}));
    link.dataset.url=url;link.href=url;link.hidden=false;
  }catch{}
}
const config=()=>{
  try{return JSON.parse(localStorage.getItem(draftKey))||{}}catch{return {}}
};
const values=()=>Object.fromEntries(fields.map(name=>[name,value(name)]));
function save(){
  try{localStorage.setItem(draftKey,JSON.stringify(values()))}catch{}
}
function automaticPermission(){
  if(!hostedClient)return null;
  try{return JSON.parse(localStorage.getItem(automaticKey))}catch{return null}
}
function cachedSavedChannel(){
  try{
    const channel=JSON.parse(localStorage.getItem(savedChannelKey)||'null');
    return channel&&typeof channel.id==='string'?channel:null;
  }catch{return null}
}
async function restoreCachedSavedChannel(){
  const cached=cachedSavedChannel();
  if(!cached)return null;
  try{
    const result=await serverRequest({action:'status_saved',channelId:cached.id});
    return result.saved&&result.channel?result.channel:null;
  }catch{return null}
}
function updateAutomaticPanel(){
  const permission=automaticPermission();
  const isTarget=credentials?.saved&&!credentials?.sessionMissing&&credentials.channel.id===permission?.channelId;
  const active=Boolean(isTarget&&value('mode')==='private');
  $('yt-auto-panel').hidden=!credentials?.saved&&!permission;
  $('yt-auto-banner').hidden=!permission;
  $('yt-auto-enable').hidden=Boolean(permission);
  $('yt-auto-enable').disabled=busy||!credentials?.saved||Boolean(credentials?.sessionMissing);
  $('yt-auto-off').hidden=!permission;
  let message='Approve once to automatically upload future renders in this browser.';
  if(permission){
    if(!isTarget)message='Automatic uploads paused. Select or reconnect '+permission.channelTitle+'.';
    else if(!active)message='Automatic uploads paused. Select Private upload to resume.';
    else message='Automatic uploads on for '+permission.channelTitle+
      '. Finished renders use the current YouTube details.'+
      (autoQueue.length?' Waiting to upload: '+autoQueue.length+'.':'');
  }
  $('yt-auto-state').textContent=message;
  $('yt-auto-render-state').textContent=message;
  $('yt-arm').hidden=active;
}
function modeChanged(){
  $('yt-schedule-field').hidden=value('mode')!=='scheduled';
  $('yt-publishAt').required=value('mode')==='scheduled';
  for(const id of ['yt-forget','yt-connect','yt-save-channel','yt-disconnect'])$(id).disabled=busy;
  $('yt-submit').textContent={draft:'Save draft',private:'Upload as private',scheduled:'Schedule on YouTube',unlisted:'Upload as unlisted',public:'Publish now'}[value('mode')];
  const sessionMissing=Boolean(credentials?.sessionMissing);
  $('yt-submit').disabled=busy||sessionMissing;
  $('yt-arm').disabled=busy||value('mode')==='draft'||sessionMissing;
  updateAutomaticPanel();
}
for(const name of fields){
  const node=$('yt-'+name);
  const previous=config()[name];
  if(typeof previous==='string')node.value=previous;
  const changed=()=>{save();modeChanged();settingsChanged()};
  node.addEventListener('input',changed);
  node.addEventListener('change',changed);
}
if(!['private','draft','scheduled','unlisted','public'].includes(value('mode')))$('yt-mode').value='private';
if(!['general','kids'].includes(value('audience')))$('yt-audience').value='general';
modeChanged();
try{$('yt-client').value=localStorage.getItem(clientKey)||''}catch{}
$('yt-setup').hidden=Boolean(hostedClient);
$('yt-setup').open=!value('client');

function loadGoogle(){
  if(window.google?.accounts?.oauth2)return Promise.resolve();
  if(!googleScript)googleScript=new Promise((resolve,reject)=>{
    const script=document.createElement('script');
    script.src='https://accounts.google.com/gsi/client';
    script.onload=resolve;
    script.onerror=()=>{googleScript=null;script.remove();reject(Error('Could not load Google sign-in. Try again.'))};
    document.head.append(script);
  });
  return googleScript;
}

function showChannelList(){
  clearTimeout(expiryTimer);
  for(const [id,account] of accounts){
    if(account.expires<=Date.now())accounts.delete(id);
  }
  if(credentials&&!accounts.has(credentials.channel.id)){
    credentials=null;armed=null;updateArmed();
  }
  const list=$('yt-channel-list');
  list.replaceChildren();
  $('yt-channels').hidden=accounts.size===0;
  $('yt-connect').textContent=accounts.size?'Connect another channel':hostedClient?'Connect YouTube':'Connect YouTube';
  $('yt-disconnect').hidden=!Array.from(accounts.values()).some(a=>!a.saved);
  $('yt-disconnect').textContent=savedAccount?'Disconnect temporary channels':accounts.size>1?'Disconnect temporary channels':'Disconnect';
  for(const [id,account] of accounts){
    const card=document.createElement('button');
    card.type='button';
    card.className='yt-channel';
    const isActive=credentials?.channel.id===id;
    card.setAttribute('aria-pressed',String(isActive));
    const avatar=document.createElement('span');
    avatar.className='yt-avatar';
    avatar.setAttribute('aria-hidden','true');
    const initial=Array.from(account.channel.title.trim())[0]?.toUpperCase()||'Y';
    avatar.textContent=initial;
    if(account.channel.logo?.startsWith('https://')){
      const image=new Image(44,44);
      image.alt=''; image.referrerPolicy='no-referrer';
      image.onload=()=>avatar.replaceChildren(image); image.src=account.channel.logo;
    }
    const name=document.createElement('span'); name.className='yt-channel-name';
    name.textContent=account.channel.title+(account.saved?' · Saved':'');
    const action=document.createElement('span'); action.className='yt-channel-action';
    action.textContent=isActive?'Upload target':'Select';
    card.append(avatar,name,action); card.disabled=busy;
    card.onclick=async()=>{
      if(busy||isActive)return;
      if(account.expires<=Date.now()){showAccount();say('Reconnect this channel to renew access.');return}
      if(account.saved&&account.sessionMissing){
        card.disabled=true;
        try{
          await serverRequest({action:'select_saved_channel',channelId:id});
          account.sessionMissing=false; savedAccount=account; credentials=account;
          armed=null; updateArmed(); showAccount();
          say('Upload target set to '+account.channel.title+'.');
        }catch(error){say('Could not select '+account.channel.title+'. '+error.message)}
        finally{card.disabled=false}
        return;
      }
      credentials=account; armed=null; updateArmed(); showAccount();
      say('Upload target set to '+account.channel.title+'.');
    };
    list.append(card);
  }
  if(accounts.size){
    const nextExpiry=Math.min(...Array.from(accounts.values(),account=>account.expires));
    if(Number.isFinite(nextExpiry))expiryTimer=setTimeout(showAccount,Math.max(1,nextExpiry-Date.now()));
  }
}
function showAccount(){
  showChannelList();
  modeChanged();
  $('yt-account').textContent=credentials
    ? (credentials.sessionMissing
      ? 'Saved on server: '+credentials.channel.title+' · browser session expired — renew access for browser uploads'
      : 'Connected to '+credentials.channel.title+(hostedClient?(credentials.saved?' · Saved':' · This tab only'):''))
    : (accounts.size?'Select a channel to receive uploads.':'YouTube is disconnected.');
}
function active(){
  if(!credentials||Date.now()>=credentials.expires){
    credentials=null;showAccount();
    throw Error('Connect YouTube again to get a current access token.');
  }
  return credentials;
}

$('yt-connect').onclick=async()=>{
  const client=hostedClient||value('client').trim();
  if(!/^[a-z0-9-]+\.apps\.googleusercontent\.com$/i.test(client)){
    $('yt-setup').open=true;say('Enter a Google OAuth Web application client ID.');return;
  }
  if(!hostedClient){try{localStorage.setItem(clientKey,client)}catch{}}
  const attempt=++oauthRequest;
  armed=null;updateArmed();
  try{
    if(!window.google?.accounts?.oauth2){
      await loadGoogle();
      say('Google sign-in is ready. Select Connect YouTube to continue.');
      return;
    }
    if(attempt!==oauthRequest)return;
    const oauth=google.accounts.oauth2.initTokenClient({
      client_id:client,scope,
      error_callback:()=>{if(attempt===oauthRequest)say('Google sign-in did not complete.')},
      callback:async response=>{
        if(attempt!==oauthRequest)return;
        if(response.error){say(response.error_description||response.error);return}
        try{
          if(!google.accounts.oauth2.hasGrantedAllScopes(response,...scope.split(' ')))
            throw Error('Grant channel, upload and playlist permissions to continue.');
          const channel=await getChannel(response.access_token);
          if(attempt!==oauthRequest)return;
          if(savedAccount?.channel.id===channel.id)throw Error('This channel is already saved for private uploads.');
          credentials={token:response.access_token,expires:Date.now()+Number(response.expires_in)*1000-15000,channel};
          accounts.set(channel.id,credentials);
          showAccount();say('Review your video details before uploading.');
        }catch(error){if(attempt===oauthRequest)say(error.message)}
      }
    });
    oauth.requestAccessToken({prompt:'select_account'});
  }catch(error){say(error.message)}
};
$('yt-disconnect').onclick=()=>{
  oauthRequest+=1;
  const tokens=Array.from(accounts.values(),account=>account.token).filter(Boolean);
  accounts.clear();
  credentials=savedAccount;armed=null;
  if(savedAccount)accounts.set(savedAccount.channel.id,savedAccount);
  showAccount();updateArmed();
  for(const token of tokens)google.accounts.oauth2.revoke(token,()=>{});
  say(savedAccount?'Temporary channels disconnected.':'Disconnected.');
};
function select(file,name){
  if(!file||!file.size)throw Error('Choose a non-empty MP4.');
  selected={blob:file,name};
  $('yt-selected').textContent=name+' · '+(file.size/1048576).toFixed(1)+' MB';
}
let thumbnail;
let playlistsEnabled=false;
$('yt-load-playlists').onclick=async()=>{
  const list=$('yt-playlist');
  try{
    const account=active();
    if(!account.saved)throw Error('Use the saved channel to add to a playlist.');
    if(!playlistsEnabled)throw Error('Renew Google access above and allow the new playlist permission.');
    const {playlists}=await serverRequest({action:'playlists'});
    list.replaceChildren(new Option('Do not add to a playlist',''));
    for(const item of playlists)list.add(new Option(item.title,item.id));
    say(playlists.length?'Choose a playlist.':'No playlists found for this channel.');
  }catch(error){say(error.message)}
};
$('yt-thumbnail').onchange=event=>{
  try{
    const file=event.target.files[0];
    if(!file){thumbnail=null;$('yt-thumbnail-selected').textContent='No thumbnail selected.';$('yt-thumbnail-preview').hidden=true;return}
    if(!['image/jpeg','image/png'].includes(file.type))throw Error('Choose a JPG or PNG thumbnail.');
    if(file.size>2*1024*1024)throw Error('Thumbnail must be 2 MiB or smaller.');
    thumbnail=file;
    $('yt-thumbnail-selected').textContent=file.name+' · '+(file.size/1048576).toFixed(2)+' MiB';
    const url=URL.createObjectURL(file);
    $('yt-thumbnail-preview').src=url;
    $('yt-thumbnail-preview').hidden=false;
    settingsChanged();
  }catch(error){thumbnail=null;$('yt-thumbnail').value='';$('yt-thumbnail-preview').hidden=true;say(error.message)}
};
async function makeThumbnail(blob){
  const url=URL.createObjectURL(blob);
  const video=document.createElement('video');
  video.muted=true;video.playsInline=true;video.preload='metadata';
  try{
    await new Promise((resolve,reject)=>{
      video.onloadedmetadata=resolve;video.onerror=()=>reject(Error('Could not read a frame from this MP4.'));video.src=url;
    });
    const point=Math.min(.75,Math.max(0,(video.duration||1)/2));
    await new Promise((resolve,reject)=>{
      video.onseeked=resolve;video.onerror=()=>reject(Error('Could not seek the MP4 for a thumbnail.'));video.currentTime=point;
    });
    const canvas=document.createElement('canvas');canvas.width=1280;canvas.height=720;
    const scale=Math.max(canvas.width/video.videoWidth,canvas.height/video.videoHeight);
    const width=video.videoWidth*scale,height=video.videoHeight*scale;
    canvas.getContext('2d').drawImage(video,(canvas.width-width)/2,(canvas.height-height)/2,width,height);
    const image=await new Promise(resolve=>canvas.toBlob(resolve,'image/jpeg',.9));
    return image&&new File([image],'auto-thumbnail.jpg',{type:'image/jpeg'});
  }finally{URL.revokeObjectURL(url);video.remove()}
}
$('yt-file').onchange=event=>{
  try{const file=event.target.files[0];if(file){if(!/\.mp4$/i.test(file.name))throw Error('Choose an MP4 file.');select(file,file.name)}}catch(error){say(error.message)}
};
async function latest(){
  try{
    if(!download.href.startsWith('blob:')||download.hidden)throw Error('Render an MP4 or choose a file first.');
    const response=await fetch(download.href);
    if(!response.ok)throw Error('The latest render is unavailable.');
    select(await response.blob(),download.download);
  }catch(error){say(error.message)}
}
$('yt-render').onclick=latest;
$('yt-from-render').onclick=()=>void latest();
function renderVisibility(){
  $('yt-render').hidden=$('yt-from-render').hidden=download.hidden||!download.hasAttribute('href');
}
new MutationObserver(renderVisibility).observe(download,{attributes:true,attributeFilter:['hidden','href']});
renderVisibility();

function applyMeta(data){
  const alt=$('yt-options');
  alt.replaceChildren(new Option('Choose a title',''));
  const titles=(data.titles||[]).filter(x=>typeof x==='string'&&x.trim()).slice(0,3);
  titles.forEach(title=>alt.add(new Option(title,title)));
  if(titles.length)$('yt-title').value=titles[0].slice(0,100);
  for(const name of ['description','hashtags','tags']){
    if(Array.isArray(data[name]))$('yt-'+name).value=data[name].join(name==='tags'?', ':' ');
    else if(typeof data[name]==='string')$('yt-'+name).value=data[name];
  }
  save();
  settingsChanged();
}
$('yt-options').onchange=()=>{
  if(!value('options'))return;
  $('yt-title').value=value('options').slice(0,100);
  save();
  settingsChanged();
};
$('yt-import').onchange=async event=>{
  try{const file=event.target.files[0];if(file&&file.size<=32000){applyMeta(parseMetadata(await file.text()));say('Metadata imported. Review the title and upload settings.')}else if(file)say('Use a metadata file of 32 KB or less.')}catch(error){say('Could not import metadata. '+error.message)}
};
function updateArmed(){$('yt-cancel').hidden=!armed}
function clearArmed(){
  armed=null;
  updateArmed();
}
function settingsChanged(){
  if(!armed)return;
  clearArmed();
  say('Upload settings changed. Approve the next render again to use these settings.');
}
$('yt-cancel').onclick=()=>{clearArmed();say('Automatic upload disarmed.')};

function uploadSummary(metadata,account){
  const audience=metadata.status.selfDeclaredMadeForKids?'Made for kids':'Not made for kids';
  return metadata.snippet.title+'\nChannel: '+account.channel.title+'\nVisibility: '+metadata.status.privacyStatus+'\nAudience: '+audience+
    '\nCategory: '+metadata.snippet.categoryId+' · Language: '+metadata.snippet.defaultLanguage+
    '\nAltered/synthetic disclosure: '+(metadata.status.containsSyntheticMedia?'Yes':'No')+
    '\nThumbnail: '+(thumbnail?'Selected custom image':'Automatic frame from the MP4')+
    (metadata.status.publishAt?'\nPublishes: '+new Date(metadata.status.publishAt).toLocaleString():'');
}

async function send(source,metadata,account,requestedEpisodeId=''){
  if(busy)return;
  const targetPlaylist=value('playlist');
  const relatedVideo=value('relatedVideo');
  busy=true;
  clearArmed();
  const startedAt=performance.now();
  const gauge=$('yt-progress');
  const panel=$('yt-transfer');
  const heading=$('yt-transfer-title');
  const status=$('yt-transfer-result');
  const link=$('youtube-output');
  const receiptLink=$('youtube-receipt');
  let percent=0;
  const megabytes=bytes=>(bytes/1048576).toFixed(1)+' MiB';
  function updateProgress(){
    const seconds=Math.floor((performance.now()-startedAt)/1000);
    const elapsed=Math.floor(seconds/60)+':'+String(seconds%60).padStart(2,'0');
    $('yt-elapsed').textContent=elapsed+' elapsed';
    gauge.value=percent;
    $('yt-transfer-stats').textContent=Math.floor(percent)+'% · '+
      megabytes(source.blob.size*percent/100)+' / '+megabytes(source.blob.size);
  }
  const onProgress=progress=>{if(Number.isFinite(progress))percent=Math.min(100,Math.max(percent,progress));};
  $('yt-submit').disabled=true;modeChanged();
  panel.hidden=false;
  panel.dataset.state='uploading';
  heading.textContent='Uploading to YouTube';
  $('yt-transfer-video').textContent=metadata.snippet.title+' · '+account.channel.title;
  gauge.hidden=false;
  status.hidden=true;
  link.hidden=true;
  link.removeAttribute('href');
  receiptLink.hidden=true;
  receiptLink.removeAttribute('href');
  say('');
  updateProgress();
  const clock=setInterval(updateProgress,1000);
  panel.scrollIntoView({block:'nearest'});
  try{
    heading.textContent='Checking for duplicate upload';
    $('yt-transfer-video').textContent='Calculating SHA-256 · '+metadata.snippet.title+' · '+account.channel.title;
    say('Calculating the MP4 SHA-256 hash and checking the episode manifest…');
    const contentHash=await sha256Blob(source.blob);
    let episodeId=String(requestedEpisodeId||'').trim();
    if(!episodeId){episodeId='ep-'+contentHash.slice(0,16);$('yt-episodeId').value=episodeId;save()}
    if(!episodeIdValid(episodeId))throw Object.assign(Error('Episode ID must use letters, numbers, dots, dashes or underscores.'),{duplicate:true});
    const local=duplicateLocal(account.channel.id,episodeId,contentHash,metadata.snippet.title);
    if(local)throw Object.assign(Error('Duplicate upload blocked. Matching episode ID, MP4 hash, or title already exists: '+(local.videoId||local.title)),{duplicate:true});
    if(account.saved){
      const remote=await serverRequest({action:'check_duplicate',channelId:account.channel.id,episodeId,contentHash,metadata});
      if(remote.duplicate)throw Object.assign(Error('Duplicate upload blocked. Matching episode ID, MP4 hash, or title already exists: '+
        remote.matches.map(item=>item.videoId||item.title).join(', ')),{duplicate:true});
    }
    const options={blob:source.blob,metadata,onProgress,episodeId,contentHash};
    heading.textContent='Uploading to YouTube';
    $('yt-transfer-video').textContent=metadata.snippet.title+' · '+account.channel.title;
    say('No duplicate found. Uploading as '+metadata.status.privacyStatus+'…');
    const result=account.saved
      ? await uploadPrivate({...options,channelId:account.channel.id})
      : await uploadVideo({...options,token:account.token});
    percent=100;
    updateProgress();
    panel.dataset.state='success';
    heading.textContent='Upload successful';
    const confirmed=result.status?.privacyStatus;
    const receipt=receiptFor(result,metadata,account,episodeId,contentHash,source.blob.size);
    offerReceipt(receipt);
    let playlistNote='';
    if(targetPlaylist){
      try{
        if(!account.saved)throw Error('Choose the saved channel for playlists.');
        await serverRequest({action:'add_to_playlist',playlistId:targetPlaylist,videoId:result.id});
        playlistNote=' Added to playlist.';
      }catch(error){playlistNote=' Playlist not added: '+error.message}
    }
    let thumbnailNote='';
    let thumbnailToSend=thumbnail;
    if(!thumbnailToSend){
      try{thumbnailToSend=await makeThumbnail(source.blob)}catch{}
    }
    if(thumbnailToSend){
      try{
        if(account.saved)await uploadSavedThumbnail({videoId:result.id,blob:thumbnailToSend,key:undefined});
        else await uploadThumbnail({token:account.token,videoId:result.id,blob:thumbnailToSend});
        thumbnailNote=' Thumbnail attached'+(thumbnail?'':' automatically from the video frame')+'.';
      }catch(error){thumbnailNote=' Thumbnail failed: '+error.message}
    }
    status.textContent=(confirmed?'Visibility: '+confirmed+'. ':'Check visibility in Studio. ')+
      (metadata.status.publishAt?' Scheduled for '+new Date(metadata.status.publishAt).toLocaleString()+'. ':'')+
      'Video ID: '+result.id+'. Episode ID: '+episodeId+'. SHA-256: '+contentHash+'. YouTube may still be processing the video.'+playlistNote+thumbnailNote+
      (result.receiptSaved===false?' Receipt manifest warning: upload succeeded, but the server could not save its manifest. Do not retry without checking Studio.':'')+
      (relatedVideo?' Set the Shorts Related video control manually in Studio.':'');
    status.hidden=false;
    link.href='https://studio.youtube.com/video/'+encodeURIComponent(result.id)+'/edit';
    link.hidden=false;
  }catch(error){
    updateProgress();
    panel.dataset.state='error';
    heading.textContent=error.duplicate?'Duplicate upload blocked':'Upload could not be confirmed';
    status.textContent=error.message;
    status.hidden=false;
  }finally{
    clearInterval(clock);
    busy=false;$('yt-submit').disabled=false;modeChanged();
    void uploadNextAutomaticRender();;
  }
}
$('yt-form').onsubmit=event=>{
  event.preventDefault();save();
  try {
    if(value('mode')==='draft'){say('Draft saved on this device.');return}
    const settings=values(),account=active(),metadata=videoMetadata(settings);
    if(!selected)throw Error('Choose an MP4 or use the latest render.');
    if(!window.confirm('Upload '+selected.name+'?\n\n'+uploadSummary(metadata,account)))return;
    void send(selected,metadata,account,settings.episodeId);
  }catch(error){say(error.message)}
};
$('yt-arm').onclick=()=>{
  try{
    const settings=values(),account=active(),metadata=videoMetadata(settings);
    if(!window.confirm('Automatically upload the next completed render?\n\n'+uploadSummary(metadata,account)))return;
    armed={metadata,episodeId:settings.episodeId,channelId:account.channel.id,account};updateArmed();
    say('Armed for the next completed render in this tab. Keep the tab open.');
  }catch(error){say(error.message)}
};
function removeAutomaticPermission(){
  localStorage.removeItem(automaticKey);
  autoQueue.length=0;
  updateAutomaticPanel();
}
$('yt-auto-enable').onclick=()=>{
  try{
    const account=active();
    if(!account.saved)throw Error('Connect a saved YouTube channel first.');
    if(!confirm('Enable automatic private uploads to '+account.channel.title+'?\n\n'+
      'Future MP4 renders in this browser will upload as Private with the title, description, tags, hashtags and audience currently set on the YouTube page. Turn this off at any time.'))return;
    localStorage.setItem(automaticKey,JSON.stringify({grant:crypto.randomUUID(),channelId:account.channel.id,channelTitle:account.channel.title}));
    $('yt-mode').value='private';
    clearArmed();
    save();
    modeChanged();
    say('Automatic private uploads enabled. The next finished render will upload automatically.');
  }catch(error){say(error.message)}
};
$('yt-auto-off').onclick=()=>{
  try{removeAutomaticPermission();say('Automatic uploads turned off.')}
  catch(error){say('Could not turn off automatic uploads. Check browser storage permissions.')}
};
window.addEventListener('storage',event=>{
  if(event.key!==automaticKey&&event.key!==null)return;
  const permission=automaticPermission();
  // Drop queued work on any change to the grant, including in another tab.
  autoQueue.length=0;
  if(permission&&hostedClient&&!connectionRestore)connectionRestore=refreshSavedChannel();
  updateAutomaticPanel();
});
function automaticNotice(message){
  say(message);
  $('yt-auto-render-state').textContent=message;
}
async function uploadNextAutomaticRender(){
  if(busy||!autoQueue.length)return;
  const permission=automaticPermission();
  const account=credentials;
  if(!permission||!account?.saved||permission.channelId!==account.channel.id||value('mode')!=='private'){
    autoQueue.length=0;
    updateAutomaticPanel();
    return;
  }
  const job=autoQueue.shift();
  updateAutomaticPanel();
  if(job.grant!==permission.grant)return uploadNextAutomaticRender();
  await send(job.source,job.metadata,account,job.episodeId);
}
window.addEventListener('mp4-rendered',async event=>{
  const job=armed;
  const permission=automaticPermission();
  if(!job&&!permission)return;
  if(job){
    clearArmed();
    try{
      select(event.detail.blob,event.detail.name);
      const account=active();
      if(account!==job.account||account.channel.id!==job.channelId)throw Error('The connected channel changed. Review the video before uploading.');
      if(busy)throw Error('Another upload is active. Upload this video after it completes.');
      void send(selected,job.metadata,account,job.episodeId);
    }catch(error){say(error.message)}
    return;
  }
  const {id,blob,name}=event.detail;
  if(!id||seenRenders.has(id))return;
  seenRenders.add(id);
  await connectionRestore;
  // A grant removed while the channel was loading must never start a transfer.
  if(!permission.grant||automaticPermission()?.grant!==permission.grant)return;
  if(value('mode')!=='private'||!credentials?.saved||credentials.channel.id!==permission.channelId){
    updateAutomaticPanel();
    return;
  }
  try{
    const metadata=videoMetadata({...values(),mode:'private'});
    select(blob,name);
    // Automatic renders must derive a fresh episode ID from each MP4 hash;
    // otherwise a previous manual upload's auto-generated ID would block all later renders.
    autoQueue.push({source:selected,metadata,episodeId:'',grant:permission.grant});
    updateAutomaticPanel();
    void uploadNextAutomaticRender();
  }catch(error){automaticNotice('MP4 ready. Automatic upload skipped. '+error.message)}
});
let savedAccount,pendingGoogle,recoveryReceipt;
const oauthStorageKey='yt-connection-in-progress';
const recoveryPrefix='ytb1_';
function serverPanel(channel,ready=true){
  $('yt-persistent').hidden=false;
  $('yt-owner').hidden=ready;
  $('yt-save-channel').hidden=!ready;
  $('yt-save-channel').textContent=channel?'Add or renew saved channel':'Connect for private uploads';
  for(const id of ['yt-forget','yt-key','yt-key-note'])$(id).hidden=!channel;
  $('yt-server-state').textContent=channel
    ? channel.title+' · '+channel.id+' · Private uploads only. Disconnecting revokes saved access and worker keys.'
    : ready?'Save one channel for future uploads. The server encrypts Google access and renews it automatically. Allow channel, upload and playlist permissions during Google sign-in.'
    :'Server setup is incomplete. Temporary YouTube connections are still available below.';
}
const connectionNotes={
  session:'The sign-in cookie was missing or expired. Open the upload page directly in Chrome or Safari, allow cookies and finish sign-in in this browser within 10 minutes.',
  tab:'Google opened a different browser. Paste the recovery code you copied before sign-in, then tap Complete connection.',
  receipt:'The browser dropped the Google return information. Start a new connection from the Chrome or Safari address bar and copy the recovery code before continuing.',
  state:'The sign-in tabs did not match. Close older sign-in tabs and start again in this one.',
  canceled:'Google did not complete consent. Select the account that manages your channel and allow both YouTube permissions.',
  grant:'The Google authorization code expired or was already used. Start a fresh sign-in here.',
  client:'Google rejected the OAuth client. The site owner must check the client ID and matching client secret in Vercel before you retry.',
  exchange:'The server could not exchange the Google authorization code. Check the Google web client settings and redirect URI.',
  offline:'Google did not grant offline access. Choose the correct channel and grant offline access when prompted.',
  permissions:'Google did not grant all permissions. Select channel, upload and playlist permissions.',
  api_disabled:'Enable YouTube Data API v3 in the Google Cloud project that owns this web client.',
  quota:'The YouTube API quota is exhausted. Wait for the quota to reset before reconnecting.',
  no_channel:'Google returned no YouTube channel. Choose the Google account or Brand Account that manages your channel.',
  multiple:'Google returned multiple channels. Select a single YouTube channel in the Google account chooser.',
  channel:'Google sign-in succeeded, but YouTube could not verify the channel. Check channel permissions and YouTube Data API access.',
  storage:'Google verified the channel but Vercel could not save it. The site owner must check the private Blob store and its production token.',
  failed:'Could not finish sign-in. Check the app configuration before trying again.',
  browser:'Google returned successfully but this browser did not retain the saved session. Use the same browser with cookies enabled.',
  read:'The saved connection could not be loaded. Refresh this page in the same browser before signing in again.'
};
function connectionNote(message='',ok=false){
  const note=$('yt-connection-note');
  note.hidden=!message;
  note.dataset.ok=String(ok);
  note.textContent=message;
}
function sharedProof(flowId,tabProof){
  try{
    const attempt=JSON.parse(localStorage.getItem(oauthStorageKey));
    if(!attempt)return;
    const matches=Boolean(flowId&&attempt.state===flowId||tabProof&&attempt.proof===tabProof);
    if(matches||attempt.expires<=Date.now())localStorage.removeItem(oauthStorageKey);
    if(matches&&attempt.expires>Date.now())return attempt.proof;
  }catch{}
}
async function refreshSavedChannel(result,pending=false){
  let issue=Object.hasOwn(connectionNotes,result)?connectionNotes[result]:null;
  try{
    const status=await serverRequest();
    const {ready,outcome,playlistsEnabled:playlistGrant}=status;
    let channel=status.channel;
    let sessionMissing=false;
    if(!channel&&!issue){
      const restored=await restoreCachedSavedChannel();
      if(restored){channel=restored;sessionMissing=true;}
    }
    playlistsEnabled=Boolean(playlistGrant);
    if(!result&&Object.hasOwn(connectionNotes,outcome))issue=connectionNotes[outcome];
    if(!result&&outcome==='resume')issue=connectionNotes.receipt;
    serverPanel(channel,ready);
    $('yt-recover').hidden=!recoveryReceipt;
    if(channel){
      try{localStorage.setItem(savedChannelKey,JSON.stringify(channel))}catch{}
      savedAccount={channel,saved:true,sessionMissing,expires:Infinity};
      accounts.set(channel.id,savedAccount);
      if(!sessionMissing){
        try{
          const roster=await serverRequest({action:'saved_channels'});
          for(const saved of roster.channels||[]){
            if(saved.id===channel.id)continue;
            accounts.set(saved.id,{channel:saved,saved:true,sessionMissing:true,expires:Infinity});
          }
        }catch{}
      }
      if(!credentials||credentials.channel.id===channel.id)credentials=savedAccount;
      showAccount();
    }
    if(issue)connectionNote(issue);
    else if(channel&&!sessionMissing)connectionNote(channel.title+' · Saved for private uploads',true);
    else if(sessionMissing)connectionNote('Saved channel found on server. Select a saved channel to make it the upload target.',true);
    else if((result||outcome)==='saved')connectionNote(connectionNotes.browser);
    else if(pending)connectionNote('Sign-in returned without a saved channel. Start the connection again and copy the recovery code before continuing.');
  }catch(error){
    serverPanel(null); $('yt-recover').hidden=!recoveryReceipt;
    connectionNote(issue||connectionNotes.read);
  }
}
async function restoreChannel(){
  let pending=false,proof;
  try{
    pending=Number(sessionStorage.getItem('yt-consent-until'))>Date.now();
    proof=sessionStorage.getItem('yt-oauth-proof');
    sessionStorage.removeItem('yt-consent-until');
    sessionStorage.removeItem('yt-oauth-proof');
  }catch{}
  const params=new URLSearchParams(location.hash.split('?')[1]);
  let result=params.get('connection');
  const receipt=params.get('receipt');
  if(result||receipt)history.replaceState(null,'','#youtube');
  const fromSameBrowser=sharedProof(params.get('flow'),proof);
  let recoveryError;
  if(result==='resume'){
    recoveryReceipt=receipt;
    const originalProof=fromSameBrowser||proof;
    if(!receipt)result='receipt';
    else if(!originalProof)result='tab';
    else{
      try{
        const resumed=await serverRequest({action:'resume_oauth',proof:originalProof,receipt});
        result=resumed.outcome;
        recoveryReceipt=null;
      }catch(error){
        result='tab';
        recoveryError=error.message;
      }
    }
  }
  await refreshSavedChannel(result,pending);
  if(recoveryError)connectionNote(recoveryError);
  if(result)$('yt-persistent').scrollIntoView({block:'start'});
  updateAutomaticPanel();
}
$('yt-save-channel').onclick=async()=>{
  const button=$('yt-save-channel');
  button.disabled=true;
  recoveryReceipt=null;
  $('yt-recover').hidden=true;
  $('yt-handoff').hidden=true;
  $('yt-code-fallback').hidden=true;
  $('yt-code-value').value='';
  pendingGoogle=null;
  try{
    const {url,proof}=await serverRequest({action:'connect'});
    pendingGoogle={url,proof,expires:Date.now()+600000};
    connectionNote();
    $('yt-handoff').hidden=false;
  }catch(e){connectionNote(e.message)}
  finally{button.disabled=false}
};
$('yt-copy-recovery').onclick=async()=>{
  if(!pendingGoogle||pendingGoogle.expires<=Date.now()){
    connectionNote('This recovery code expired. Tap Connect for private uploads to get a new code.');
    return;
  }
  const code=recoveryPrefix+pendingGoogle.proof;
  try{
    await navigator.clipboard.writeText(code);
    connectionNote('Recovery code copied. Paste it only on this site if Google opens a different browser.',true);
  }catch{
    const field=$('yt-code-value');
    field.value=code;
    $('yt-code-fallback').hidden=false;
    field.focus();
    field.select();
    connectionNote('Copy the selected recovery code before continuing.');
  }
};
$('yt-google-continue').onclick=()=>{
  if(!pendingGoogle||pendingGoogle.expires<=Date.now()){
    connectionNote('This sign-in expired. Tap Connect for private uploads to start again.');
    return;
  }
  if(!confirm('Continue to Google? Download any unsaved render before leaving this page.'))return;
  const {url,proof,expires}=pendingGoogle;
  const state=new URL(url).searchParams.get('state');
  save();
  try{
    sessionStorage.setItem('yt-oauth-proof',proof);
    sessionStorage.setItem('yt-consent-until',String(expires));
  }catch{}
  try{localStorage.setItem(oauthStorageKey,JSON.stringify({state,proof,expires}))}catch{}
  location.assign(url);
};
$('yt-recover').onsubmit=async event=>{
  event.preventDefault();
  const field=$('yt-recovery-code');
  const code=field.value.trim();
  if(!recoveryReceipt||!/^ytb1_[A-Za-z0-9_-]{100,1024}$/.test(code)){
    connectionNote('Paste the recovery code copied from this site before Google sign-in.');
    return;
  }
  const button=$('yt-complete-recovery');
  button.disabled=true;
  try{
    const {outcome}=await serverRequest({action:'resume_oauth',proof:code.slice(recoveryPrefix.length),receipt:recoveryReceipt});
    recoveryReceipt=null;
    field.value='';
    await refreshSavedChannel(outcome);
  }catch(error){connectionNote(error.message)}
  finally{button.disabled=false}
};
$('yt-key').onclick=async()=>{
  if(!confirm('Copy a private upload key for '+savedAccount.channel.title+'? Store it only in a trusted worker’s secret settings.'))return;
  try{
    const {key}=await serverRequest({action:'key',channelId:savedAccount.channel.id});
    await navigator.clipboard.writeText(key);
    say('Private upload key copied. Keep it secret.');
  }catch(e){say('Could not copy key. Check clipboard permissions and saved connection.')}
};
$('yt-forget').onclick=async()=>{
  if(!confirm('Revoke access for '+savedAccount.channel.title+' and invalidate its automation keys? Google may revoke related grants for this app.'))return;
  try{
    await serverRequest({action:'disconnect',channelId:savedAccount.channel.id});
    try{localStorage.removeItem(savedChannelKey)}catch{}
    accounts.delete(savedAccount.channel.id);
    if(automaticPermission()?.channelId===savedAccount.channel.id){
      try{removeAutomaticPermission()}catch{}
    }
    if(credentials===savedAccount)credentials=null;
    savedAccount=null;armed=null;updateArmed();serverPanel(null);showAccount();
    connectionNote();say('Saved connection removed.');
  }catch(e){say(e.message)}
};
function route(){
  const [page,params]=location.hash.split('?');
  $('youtube').hidden=page!=='#youtube';
  if(hostedClient&&!connectionRestore&&(!$('youtube').hidden||automaticPermission())){
    connectionRestore=$('youtube').hidden?refreshSavedChannel():restoreChannel();
  }
  if($('youtube').hidden)return;
  if(hostedClient||value('client'))loadGoogle().catch(()=>{});
  const metadata=new URLSearchParams(params).get('metadata');
  if(!metadata)return;
  try{
    if(metadata.length>12000)throw Error();
    applyMeta(parseMetadata(metadata));say('Review the MCP-supplied metadata before uploading.');
    history.replaceState(null,'','#youtube');
  }catch{say('This metadata link is invalid. Import the metadata file instead.')}
}
window.addEventListener('hashchange',route);
route();
