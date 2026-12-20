const api = 'https://www.googleapis.com/youtube/v3';
const uploadApi = 'https://www.googleapis.com/upload/youtube/v3/videos';

export function parseMetadata(source) {
  if (source.trimStart().startsWith('{')) {
    const {title,titles,description,hashtags,tags} = JSON.parse(source);
    return {titles: Array.isArray(titles) ? titles : [title], description, hashtags, tags};
  }
  const [top, ...sections] = source.split(/^ *(?:\d+\. )?(?:Description|Tags|Thumbnail(?: concept)?):? *$/im);
  const headers = Array.from(source.matchAll(/^ *(?:\d+\. )?(Description|Tags|Thumbnail(?: concept)?):? *$/gim), m => m[1].toLowerCase());
  const fields = Object.fromEntries(headers.map((name,index) => [name,sections[index]?.trim() ?? '']));
  const [titleBlock,...prose] = top.trim().split(/\r?\n\s*\r?\n/);
  const titles = titleBlock.trim().split(/\r?\n/).map(line=>line.replace(/^\d+[.)]\s*/,'').trim())
    .filter(line => line && !/^title options:?$/i.test(line)).slice(0,3);
  const lines=(fields.description??prose.join('\n\n')).split(/\r?\n/);
  const hashtags=lines.filter(line=>/^\s*(?:#[\p{L}\p{N}_]+\s*)+$/u.test(line)).join(' ');
  const description=lines.filter(line=>!/^\s*(?:#[\p{L}\p{N}_]+\s*)+$/u.test(line)).join('\n').trim();
  return {titles,description,hashtags,tags:fields.tags||''};
}

export function videoMetadata(input) {
  const title=input.title.trim();
  if(!title||title.length>100||/[<>]/.test(title)) throw Error('Enter a title of up to 100 characters without angle brackets.');
  if(!['private','unlisted','public','scheduled'].includes(input.mode)) throw Error('Choose an upload destination.');
  if(!['kids','general'].includes(input.audience)) throw Error('Select who the video is made for.');
  const categoryId=String(input.categoryId||'28').trim();
  const defaultLanguage=String(input.defaultLanguage||'en').trim();
  const defaultAudioLanguage=String(input.defaultAudioLanguage||defaultLanguage||'en').trim();
  if(!/^\d{1,3}$/.test(categoryId)) throw Error('Choose a valid YouTube category.');
  if(!/^[A-Za-z]{2,8}(?:-[A-Za-z0-9]{2,8})?$/.test(defaultLanguage)) throw Error('Choose a valid title language.');
  if(!/^[A-Za-z]{2,8}(?:-[A-Za-z0-9]{2,8})?$/.test(defaultAudioLanguage)) throw Error('Choose a valid audio language.');
  const tags=[...new Set(input.tags.split(',').map(tag=>tag.trim()).filter(Boolean))];
  const tagLength=tags.map(tag=>/\s/.test(tag)?'"'+tag+'"':tag).join(',').length;
  if(tagLength>500) throw Error('YouTube tags exceed the 500-character limit, including separators and spaces.');
  const hashtags=[...new Set(input.hashtags.split(/[\s,]+/).filter(Boolean).map(tag=>tag.replace(/^#+/,'')).filter(tag=>/^[\p{L}\p{N}_]+$/u.test(tag)))];
  if(hashtags.length>60)throw Error('Use 60 hashtags or fewer.');
  const related=String(input.relatedVideo||'').trim();
  if(related&&!/^[-_A-Za-z0-9]{11}$/.test(related))throw Error('Enter an 11-character YouTube video ID for the related link.');
  const description=[input.description.trim(),related?'Related video: https://www.youtube.com/watch?v='+related:'',hashtags.map(tag=>'#'+tag).join(' ')].filter(Boolean).join('\n\n');
  if(new TextEncoder().encode(description).length>5000||/[<>]/.test(description))
    throw Error('Shorten the description to 5,000 UTF-8 bytes or less, without angle brackets.');
  const bool=(value,fallback=true)=>value===undefined||value===''?fallback:value===true||value==='true';
  let publishAt;
  if(input.mode==='scheduled'){
    publishAt=new Date(input.publishAt);
    if(!input.publishAt||!Number.isFinite(publishAt.getTime())||publishAt.getTime()<=Date.now()+60000)
      throw Error('Choose a future publishing date and time.');
  }
  return {snippet:{title,description,tags,categoryId,defaultLanguage,defaultAudioLanguage},
    status:{privacyStatus:input.mode==='scheduled'?'private':input.mode,selfDeclaredMadeForKids:input.audience==='kids',
      ...(publishAt?{publishAt:publishAt.toISOString()}:{}),
      containsSyntheticMedia:bool(input.containsSyntheticMedia,false),
      license:input.license==='creativeCommon'?'creativeCommon':'youtube',
      embeddable:bool(input.embeddable,true),publicStatsViewable:bool(input.publicStatsViewable,true)}};
}

async function apiError(response){
  const data=await response.json().catch(()=>null);
  return Error(data?.error?.message||'YouTube returned HTTP '+response.status);
}

export async function getChannel(token) {
  const response=await fetch(api+'/channels?part=snippet&mine=true',{headers:{Authorization:'Bearer '+token}});
  if(!response.ok)throw await apiError(response);
  const {items, nextPageToken}=await response.json();
  if(!items?.length)throw Error('The signed-in account did not return a YouTube channel.');
  if(items.length!==1||nextPageToken)throw Error('Google returned more than one channel for this sign-in. Use YouTube’s account chooser to authorize a specific channel before uploading.');
  const {id,snippet}=items[0];
  const logo=snippet.thumbnails?.medium?.url || snippet.thumbnails?.default?.url;
  return {id,title:snippet.title,logo};
}

export async function uploadVideo({token,blob,metadata,onProgress}) {
  const start=await fetch(uploadApi+'?part=snippet,status&uploadType=resumable&notifySubscribers=false',{
    method:'POST',headers:{
      Authorization:'Bearer '+token,'Content-Type':'application/json',
      'X-Upload-Content-Length':String(blob.size),'X-Upload-Content-Type':'video/mp4'
    },body:JSON.stringify(metadata)
  });
  if(!start.ok)throw await apiError(start);
  const session=start.headers.get('Location');
  if(!session)throw Error('YouTube did not expose an upload session URL.');
  const url=new URL(session);
  if(url.protocol!=='https:'||url.hostname!=='www.googleapis.com'||url.pathname!=='/upload/youtube/v3/videos')
    throw Error('Unexpected upload destination.');
  return await new Promise((resolve,reject)=>{
    const request=new XMLHttpRequest();
    request.open('PUT',url.href);
    request.setRequestHeader('Content-Type','video/mp4');
    request.setRequestHeader('Authorization','Bearer '+token);
    request.setRequestHeader('Content-Range','bytes 0-'+(blob.size-1)+'/'+blob.size);
    request.responseType='json';
    request.upload.onprogress=event=>{if(event.lengthComputable)onProgress(event.loaded/event.total*100)};
    request.onload=()=>{
      if(request.status>=200&&request.status<300&&request.response?.id)resolve(request.response);
      else reject(Error(request.response?.error?.message||'YouTube upload ended with HTTP '+request.status+'. Check Studio before retrying.'));
    };
    request.onerror=()=>reject(Error('Connection lost during upload. Check YouTube Studio before retrying.'));
    request.send(blob);
  });
}

export async function uploadThumbnail({token,videoId,blob}) {
  if(!/^[-_A-Za-z0-9]{6,}$/.test(videoId)) throw Error('Invalid YouTube video ID.');
  if(!(blob instanceof Blob)||!blob.size||blob.size>2*1024*1024) throw Error('Thumbnail must be a non-empty image up to 2 MiB.');
  const mime=blob.type==='image/png'?'image/png':'image/jpeg';
  if(!['image/jpeg','image/png'].includes(blob.type)) throw Error('Thumbnail must be JPG or PNG.');
  const response=await fetch('https://www.googleapis.com/upload/youtube/v3/thumbnails/set?uploadType=media&videoId='+encodeURIComponent(videoId),{
    method:'POST',headers:{Authorization:'Bearer '+token,'Content-Type':mime},body:blob
  });
  if(!response.ok)throw await apiError(response);
  return await response.json();
}

