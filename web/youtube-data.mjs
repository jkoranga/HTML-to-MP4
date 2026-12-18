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
  if(!['private','unlisted','public'].includes(input.mode)) throw Error('Choose an upload destination.');
  if(!['kids','general'].includes(input.audience)) throw Error('Select who the video is made for.');
  const tags=[...new Set(input.tags.split(',').map(tag=>tag.trim()).filter(Boolean))];
  const tagLength=tags.map(tag=>/\s/.test(tag)?'"'+tag+'"':tag).join(',').length;
  if(tagLength>500) throw Error('YouTube tags exceed the 500-character limit, including separators and spaces.');
  const hashtags=[...new Set(input.hashtags.split(/[\s,]+/).filter(Boolean).map(tag=>tag.replace(/^#+/,'')).filter(tag=>/^[\p{L}\p{N}_]+$/u.test(tag)))];
  if(hashtags.length>60)throw Error('Use 60 hashtags or fewer.');
  const description=[input.description.trim(),hashtags.map(tag=>'#'+tag).join(' ')].filter(Boolean).join('\n\n');
  if(new TextEncoder().encode(description).length>5000||/[<>]/.test(description))
    throw Error('Shorten the description to 5,000 UTF-8 bytes or less, without angle brackets.');
  return {snippet:{title,description,tags,categoryId:'28',defaultLanguage:'en'},
    status:{privacyStatus:input.mode,selfDeclaredMadeForKids:input.audience==='kids'}};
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
