import {serverRequest,uploadPrivate} from './private-upload.mjs';
import {getChannel,parseMetadata,uploadVideo,videoMetadata} from './youtube-data.mjs';

const $ = id => document.getElementById(id);
const value = name => $('yt-'+name).value;
const fields=['title','description','hashtags','tags','mode','audience'];
const draftKey='peeksembly-youtube-draft';
// OAuth web client IDs are public. Only use the shared client on its authorized origin.
const hostedClient = location.origin === 'https://html-to-mp4-pi.vercel.app'
  ? '106490166356-j2n7cuagea0hh431elgnn15tmde8qo1t.apps.googleusercontent.com'
  : '';
const clientKey='peeksembly-google-client';
const scope='https://www.googleapis.com/auth/youtube.upload https://www.googleapis.com/auth/youtube.readonly';
let credentials,selected,armed,busy=false,oauthRequest=0;
const accounts=new Map();
let googleScript, expiryTimer;
const download=$('download');
const say=text=>{$('yt-status').textContent=text};
const config=()=>{
  try{return JSON.parse(localStorage.getItem(draftKey))||{}}catch{return {}}
};
const values=()=>Object.fromEntries(fields.map(name=>[name,value(name)]));
function save(){
  try{localStorage.setItem(draftKey,JSON.stringify(values()))}catch{}
}
function modeChanged(){
  for(const option of $('yt-mode').options){
    if(['public','unlisted'].includes(option.value))option.disabled=!!credentials?.saved;
  }
  if(credentials?.saved&&!['private','draft'].includes(value('mode')))$('yt-mode').value='private';
  for(const id of ['yt-forget','yt-connect','yt-save-channel','yt-disconnect'])$(id).disabled=busy;
  $('yt-submit').textContent={draft:'Save draft',private:'Upload as private',unlisted:'Upload as unlisted',public:'Publish on YouTube'}[value('mode')];
  $('yt-arm').disabled=busy||value('mode')==='draft';
}
for(const name of fields){
  const node=$('yt-'+name);
  const previous=config()[name];
  if(typeof previous==='string')node.value=previous;
  node.addEventListener('input',()=>{save();modeChanged()});
}
if(!['private','draft','unlisted','public'].includes(value('mode')))$('yt-mode').value='private';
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
  $('yt-connect').textContent=accounts.size?'Connect another channel':hostedClient?'Connect for this tab only':'Connect YouTube';
  $('yt-disconnect').hidden=!Array.from(accounts.values()).some(a=>!a.saved);
  $('yt-disconnect').textContent=savedAccount?'Disconnect temporary channels':accounts.size>1?'Disconnect all':'Disconnect';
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
      image.alt='';
      image.referrerPolicy='no-referrer';
      image.onload=()=>avatar.replaceChildren(image);
      image.src=account.channel.logo;
    }
    const name=document.createElement('span');
    name.className='yt-channel-name';
    name.textContent=account.channel.title+(account.saved?' · Saved':'');
    const action=document.createElement('span');
    action.className='yt-channel-action';
    action.textContent=isActive?'Upload target':'Select';
    card.append(avatar,name,action);
    card.disabled=busy;
    card.onclick=()=>{
      if(busy)return;
      if(account.expires<=Date.now()){showAccount();say('Reconnect this channel to renew access.');return}
      if(isActive)return;
      credentials=account;
      armed=null;updateArmed();showAccount();
      Array.from(list.children).find(node=>node.getAttribute('aria-pressed')==='true')?.focus();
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
  modeChanged();
  showChannelList();
  $('yt-account').textContent=credentials
    ? 'Connected to '+credentials.channel.title+(hostedClient?(credentials.saved?' · Saved':' · This tab only'):'')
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
            throw Error('Grant both channel-read and video-upload permissions to continue.');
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
}
$('yt-options').onchange=()=>{if(value('options')){$('yt-title').value=value('options').slice(0,100);save()}};
$('yt-import').onchange=async event=>{
  try{const file=event.target.files[0];if(file&&file.size<=32000){applyMeta(parseMetadata(await file.text()));say('Metadata imported. Review the title and upload settings.')}else if(file)say('Use a metadata file of 32 KB or less.')}catch(error){say('Could not import metadata. '+error.message)}
};
function updateArmed(){$('yt-cancel').hidden=!armed}
$('yt-cancel').onclick=()=>{armed=null;updateArmed();say('Automatic upload disarmed.')};

async function send(source,metadata,account){
  if(busy)return;
  busy=true;
  const progress=$('yt-progress');
  $('yt-submit').disabled=true;modeChanged();
  $('youtube-output').hidden=true;
  progress.hidden=false;progress.value=0;
  say('Uploading '+source.name+' to '+account.channel.title+' as '+metadata.status.privacyStatus+'…');
  try {
    const options={blob:source.blob,metadata,onProgress:percent=>{progress.value=percent}};
    const result=account.saved
      ? await uploadPrivate({...options,channelId:account.channel.id})
      : await uploadVideo({...options,token:account.token});
    progress.value=100;
    const confirmed=result.status?.privacyStatus;
    say('YouTube accepted the upload. '+(confirmed?'Reported visibility: '+confirmed+'.':'Check visibility in Studio.')+' Processing can take a few minutes.');
    $('youtube-output').href='https://studio.youtube.com/video/'+encodeURIComponent(result.id)+'/edit';
    $('youtube-output').hidden=false;
  }catch(error){progress.hidden=true;say(error.message)}
  finally{busy=false;$('yt-submit').disabled=false;modeChanged()}
}
$('yt-form').onsubmit=event=>{
  event.preventDefault();save();
  try {
    if(value('mode')==='draft'){say('Draft saved on this device.');return}
    const account=active(),metadata=videoMetadata(values());
    if(!selected)throw Error('Choose an MP4 or use the latest render.');
    if(!window.confirm('Upload to '+account.channel.title+' as '+metadata.status.privacyStatus+'?'))return;
    void send(selected,metadata,account);
  }catch(error){say(error.message)}
};
$('yt-arm').onclick=()=>{
  try{
    const account=active(),metadata=videoMetadata(values());
    if(!window.confirm('Automatically upload the next completed render to '+account.channel.title+' as '+metadata.status.privacyStatus+'?'))return;
    armed={metadata,channelId:account.channel.id,account};updateArmed();
    say('Armed for the next completed render in this tab. Keep the tab open.');
  }catch(error){say(error.message)}
};
window.addEventListener('mp4-rendered',event=>{
  const job=armed;
  if(!job)return;
  armed=null;updateArmed();
  try{
    select(event.detail.blob,event.detail.name);
    const account=active();
    if(account!==job.account||account.channel.id!==job.channelId)throw Error('The connected channel changed. Review the video before uploading.');
    if(busy)throw Error('Another upload is active. Upload this video after it completes.');
    void send(selected,job.metadata,account);
  }catch(error){say(error.message)}
});
let savedAccount,checked=false;
function serverPanel(channel,ready=true){
  $('yt-persistent').hidden=false;
  $('yt-owner').hidden=ready;
  $('yt-save-channel').hidden=!ready;
  $('yt-save-channel').textContent=channel?'Renew Google access':'Connect for private uploads';
  for(const id of ['yt-forget','yt-key','yt-key-note'])$(id).hidden=!channel;
  $('yt-server-state').textContent=channel
    ? channel.title+' · '+channel.id+' · Private uploads only. Disconnecting revokes saved access and worker keys.'
    : ready?'Save one channel for future private uploads. The server encrypts Google access and renews it automatically. Use the same browser through Google sign-in and allow both YouTube permissions.'
    :'Server setup is incomplete. Temporary YouTube connections are still available below.';
}
const connectionNotes={
  session:'The sign-in cookie was missing or expired. Open the upload page directly in Chrome or Safari, allow cookies and finish sign-in in this browser within 10 minutes.',
  tab:'Google returned in a different tab or browser. Open this page from Chrome or Safari’s address bar and complete sign-in in that tab.',
  state:'The sign-in tabs did not match. Close older sign-in tabs and start again in this one.',
  canceled:'Google did not complete consent. Select the account that manages your channel and allow both YouTube permissions.',
  grant:'The Google authorization code expired or was already used. Start a fresh sign-in here.',
  client:'Google rejected the OAuth client. The site owner must check the client ID and matching client secret in Vercel before you retry.',
  exchange:'The server could not exchange the Google authorization code. Check the Google web client settings and redirect URI.',
  offline:'Google did not grant offline access. Choose the correct channel and grant offline access when prompted.',
  permissions:'Google did not grant both permissions. Select both YouTube permissions for viewing the channel and managing uploads.',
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
  if(result==='resume'){
    if(!proof||!receipt)result='tab';
    else{
      try{
        const resumed=await serverRequest({action:'resume_oauth',proof,receipt});
        result=resumed.outcome;
      }catch{
        result='tab';
      }
    }
  }
  let issue=Object.hasOwn(connectionNotes,result)?connectionNotes[result]:null;
  try{
    const {ready,channel,outcome}=await serverRequest();
    if(!result&&Object.hasOwn(connectionNotes,outcome))issue=connectionNotes[outcome];
    if(!result&&outcome==='resume')issue=connectionNotes.tab;
    serverPanel(channel,ready);
    if(channel){
      savedAccount={channel,saved:true,expires:Infinity};
      accounts.set(channel.id,savedAccount);
      if(!credentials){credentials=savedAccount;$('yt-mode').value='private'}
      showAccount();
    }
    if(issue)connectionNote(issue);
    else if(channel)connectionNote(channel.title+' · Saved for private uploads',true);
    else if((result||outcome)==='saved')connectionNote(connectionNotes.browser);
    else if(pending)connectionNote('Sign-in returned without a saved channel. Open this site directly in Chrome or Safari and stay in that browser through consent.');
  }catch(error){
    serverPanel(null);
    connectionNote(issue||connectionNotes.read);
  }
  if(result)$('yt-persistent').scrollIntoView({block:'start'});
}
$('yt-save-channel').onclick=async()=>{
  if(!confirm('Continue to Google to save a channel for private uploads? This reloads the page. Download any unsaved render first.'))return;
  save();
  const button=$('yt-save-channel');
  button.disabled=true;
  try{
    const {url,proof}=await serverRequest({action:'connect'});
    try{
      sessionStorage.setItem('yt-oauth-proof',proof);
      sessionStorage.setItem('yt-consent-until',String(Date.now()+600000));
    }catch{}
    location.assign(url);
  }catch(e){connectionNote(e.message)}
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
    accounts.delete(savedAccount.channel.id);
    if(credentials===savedAccount)credentials=null;
    savedAccount=null;armed=null;updateArmed();serverPanel(null);showAccount();
    connectionNote();say('Saved connection removed.');
  }catch(e){say(e.message)}
};
function route(){
  const [page,params]=location.hash.split('?');
  $('youtube').hidden=page!=='#youtube';
  if($('youtube').hidden)return;
  if(hostedClient&&!checked){checked=true;void restoreChannel()}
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
