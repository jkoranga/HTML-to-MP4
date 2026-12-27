const api = 'https://www.googleapis.com/youtube/v3';
const uploadApi = 'https://www.googleapis.com/upload/youtube/v3/videos';

function splitHashtags(text) {
  const lines = String(text ?? '').split(/\r?\n/);
  const hashtagLine = /^\s*(?:#[\p{L}\p{M}\p{N}_]+\s*)+$/u;
  const hashtags = lines.filter(line => hashtagLine.test(line)).join(' ').trim();
  const description = lines.filter(line => !hashtagLine.test(line)).join('\n').trim();
  return { description, hashtags };
}

function detectLanguage(...texts) {
  return texts.some(t => /[\u0900-\u097F]/.test(String(t || ''))) ? 'hi' : undefined;
}

function joinList(value, separator) {
  if (Array.isArray(value)) return value.filter(v => typeof v === 'string' && v.trim()).join(separator);
  return typeof value === 'string' ? value : '';
}

function validMode(value) {
  const mode = String(value || '').trim().toLowerCase();
  return ['private', 'unlisted', 'public', 'scheduled', 'draft'].includes(mode) ? mode : undefined;
}

function validAudience(value) {
  if (value === true) return 'kids';
  if (value === false) return 'general';
  const audience = String(value || '').trim().toLowerCase();
  return ['general', 'kids'].includes(audience) ? audience : undefined;
}

function extractTitles(raw) {
  const list = [];
  if (typeof raw.title === 'string') list.push(raw.title);
  if (Array.isArray(raw.alternateTitles)) list.push(...raw.alternateTitles);
  if (Array.isArray(raw.titles)) {
    list.push(...raw.titles);
  } else if (raw.titles && typeof raw.titles === 'object') {
    list.push(...Object.values(raw.titles));
  }
  return [...new Set(list.filter(t => typeof t === 'string' && t.trim()).map(t => t.trim()))].slice(0, 3);
}

function dedupeHashtags(text) {
  const seen = new Set();
  const out = [];
  for (const token of String(text || '').split(/[\s,]+/)) {
    const clean = token.trim();
    if (!clean) continue;
    const tag = clean.startsWith('#') ? clean : '#' + clean;
    const key = tag.toLocaleLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      out.push(tag);
    }
  }
  return out.join(' ');
}

function appendMissingChapters(description, chapters) {
  if (!Array.isArray(chapters) || !chapters.length) return description;
  const lines = chapters
    .filter(c => c && typeof c.timestamp === 'string' && typeof c.title === 'string' && c.timestamp.trim() && c.title.trim())
    .map(c => c.timestamp.trim() + ' ' + c.title.trim());
  if (!lines.length) return description;
  const firstStamp = chapters.find(c => c && typeof c.timestamp === 'string')?.timestamp?.trim();
  if (firstStamp && description.includes(firstStamp)) return description;
  return [description.trim(), 'Chapters:\n' + lines.join('\n')].filter(Boolean).join('\n\n');
}

function findVariantEntry(parsed, kind) {
  if (!parsed || typeof parsed !== 'object') return undefined;
  const exact = kind === 'short'
    ? ['short', 'short_9x16', 'shorts', 'shorts_9x16', 'short_video', 'vertical']
    : ['long', 'long_16x9', 'long_video', 'full', 'full_video', 'horizontal'];
  for (const key of exact) {
    const val = parsed[key];
    if (val && typeof val === 'object' && !Array.isArray(val)) return val;
  }
  const pattern = kind === 'short' ? /^shorts?(?:_|$)/i : /^long(?:_|$)/i;
  for (const key of Object.keys(parsed)) {
    const val = parsed[key];
    if (pattern.test(key) && val && typeof val === 'object' && !Array.isArray(val)) return val;
  }
  return undefined;
}

function normalizeVariant(raw, shared = {}, kind = undefined) {
  if (!raw || typeof raw !== 'object') return null;
  const compliance = (shared.compliance && typeof shared.compliance === 'object' && !Array.isArray(shared.compliance))
    ? shared.compliance : {};
  const rawCompliance = (raw.compliance && typeof raw.compliance === 'object' && !Array.isArray(raw.compliance))
    ? raw.compliance : {};
  const titles = extractTitles(raw);
  const split = splitHashtags(raw.description);
  const description = appendMissingChapters(split.description, raw.chapters);
  const explicitHashtags = joinList(raw.hashtags ?? shared.hashtags, ' ').trim();
  const uniqueHashtags = dedupeHashtags([split.hashtags, explicitHashtags].filter(Boolean).join(' '));
  const tags = joinList(raw.tags ?? shared.tags, ', ');
  const rawDuration = Number.isFinite(raw.duration_sec) ? raw.duration_sec
    : Number.isFinite(raw.duration_seconds) ? raw.duration_seconds
      : Number.isFinite(raw.durationSec) ? raw.durationSec : undefined;
  const render = raw.render && typeof raw.render === 'object' ? {
    file: typeof raw.render.file === 'string' ? raw.render.file : undefined,
    size_bytes: Number.isFinite(raw.render.size_bytes) ? raw.render.size_bytes : undefined,
    duration_sec: Number.isFinite(raw.render.duration_sec) ? raw.render.duration_sec
      : Number.isFinite(raw.render.duration_seconds) ? raw.render.duration_seconds : rawDuration,
    video: typeof raw.render.video === 'string' ? raw.render.video : undefined,
    audio: typeof raw.render.audio === 'string' ? raw.render.audio : undefined,
    sha256: typeof raw.render.sha256 === 'string' && /^[a-f0-9]{64}$/i.test(raw.render.sha256) ? raw.render.sha256.toLowerCase() : undefined,
    episodeId: typeof raw.render.episodeId === 'string' ? raw.render.episodeId : undefined
  } : undefined;
  const episodeId = (typeof raw.episodeId === 'string' && raw.episodeId.trim()) ||
    render?.episodeId ||
    (typeof shared.episodeId === 'string' ? shared.episodeId.trim() : '');
  const mode = validMode(
    raw.mode ?? raw.visibility ?? rawCompliance.mode ?? rawCompliance.visibility ??
    shared.mode ?? shared.visibility ?? compliance.mode ?? compliance.visibility
  );
  const audience = validAudience(
    raw.audience ?? raw.madeForKids ?? rawCompliance.audience ?? rawCompliance.madeForKids ??
    shared.audience ?? shared.madeForKids ?? compliance.audience ?? compliance.madeForKids
  );
  const synthetic = raw.containsSyntheticMedia ?? raw.syntheticMediaDisclosure ??
    rawCompliance.containsSyntheticMedia ?? rawCompliance.ai_synthetic_media_disclosure ?? rawCompliance.synthetic_media_disclosure ??
    shared.containsSyntheticMedia ?? shared.syntheticMediaDisclosure ??
    compliance.containsSyntheticMedia ?? compliance.ai_synthetic_media_disclosure ?? compliance.synthetic_media_disclosure;
  const explicitLang = raw.defaultLanguage || raw.language || shared.defaultLanguage || shared.language;
  const explicitAudioLang = raw.defaultAudioLanguage || raw.audioLanguage || shared.defaultAudioLanguage || shared.audioLanguage || explicitLang;
  const inferredLang = detectLanguage(titles[0], description);
  const defaultLanguage = typeof explicitLang === 'string' && explicitLang.trim() ? explicitLang.trim() : inferredLang;
  const defaultAudioLanguage = typeof explicitAudioLang === 'string' && explicitAudioLang.trim() ? explicitAudioLang.trim() : defaultLanguage;
  return {
    kind,
    titles,
    description,
    hashtags: uniqueHashtags,
    tags,
    episodeId,
    mode,
    audience,
    containsSyntheticMedia: typeof synthetic === 'boolean' ? synthetic : undefined,
    defaultLanguage,
    defaultAudioLanguage,
    categoryId: raw.categoryId ?? shared.categoryId,
    relatedVideo: raw.relatedVideo ?? shared.relatedVideo,
    voice: typeof raw.voice === 'string' ? raw.voice : (typeof raw.voice_engine === 'string' ? raw.voice_engine : undefined),
    durationSec: rawDuration ?? render?.duration_sec,
    render
  };
}

export function parseMetadata(source) {
  if (source.trimStart().startsWith('{')) {
    const parsed = JSON.parse(source);
    const shortRaw = findVariantEntry(parsed, 'short');
    const longRaw = findVariantEntry(parsed, 'long');
    if (shortRaw || longRaw) {
      const variants = {};
      if (shortRaw) variants.short = normalizeVariant(shortRaw, parsed, 'short');
      if (longRaw) variants.long = normalizeVariant(longRaw, parsed, 'long');
      const defaultVariant = variants.short ? 'short' : 'long';
      const active = variants[defaultVariant];
      const sources = Array.isArray(parsed.scripturalSources)
        ? parsed.scripturalSources.filter(s => typeof s === 'string')
        : (typeof parsed.scriptural_source === 'string' ? [parsed.scriptural_source] : []);
      return {
        ...active,
        bundle: {
          channelName: typeof parsed.channelName === 'string' ? parsed.channelName
            : (typeof parsed.channel === 'string' ? parsed.channel : undefined),
          episode: typeof parsed.episode === 'string' ? parsed.episode : undefined,
          topic: typeof parsed.topic === 'string' ? parsed.topic : undefined,
          scripturalSources: sources,
          generatedAt: typeof parsed.generatedAt === 'string' ? parsed.generatedAt : undefined,
          defaultVariant,
          variants
        }
      };
    }
    const single = normalizeVariant(parsed, {});
    if (!single.titles.length && !single.description && !single.hashtags && !single.tags) {
      throw Error('Unrecognized metadata JSON format. Expected title/description or short/long entries.');
    }
    return single;
  }
  const [top, ...sections] = source.split(/^ *(?:\d+\. )?(?:Description|Tags|Thumbnail(?: concept)?):? *$/im);
  const headers = Array.from(source.matchAll(/^ *(?:\d+\. )?(Description|Tags|Thumbnail(?: concept)?):? *$/gim), m => m[1].toLowerCase());
  const fields = Object.fromEntries(headers.map((name,index) => [name,sections[index]?.trim() ?? '']));
  const [titleBlock,...prose] = top.trim().split(/\r?\n\s*\r?\n/);
  const titles = titleBlock.trim().split(/\r?\n/).map(line=>line.replace(/^\d+[.)]\s*/,'').trim())
    .filter(line => line && !/^title options:?$/i.test(line)).slice(0,3);
  const {description,hashtags} = splitHashtags(fields.description??prose.join('\n\n'));
  return {titles,description,hashtags,tags:fields.tags||''};
}

export function videoMetadata(input) {
  const title=String(input.title||'').trim();
  if(!title||title.length>100||/[<>]/.test(title)) throw Error('Enter a title of up to 100 characters without angle brackets.');
  if(!['private','unlisted','public','scheduled'].includes(input.mode)) throw Error('Choose an upload destination.');
  if(!['kids','general'].includes(input.audience)) throw Error('Select who the video is made for.');
  const categoryId=String(input.categoryId||'28').trim();
  const defaultLanguage=String(input.defaultLanguage||'en').trim();
  const defaultAudioLanguage=String(input.defaultAudioLanguage||defaultLanguage||'en').trim();
  if(!/^\d{1,3}$/.test(categoryId)) throw Error('Choose a valid YouTube category.');
  if(!/^[A-Za-z]{2,8}(?:-[A-Za-z0-9]{2,8})?$/.test(defaultLanguage)) throw Error('Choose a valid title language.');
  if(!/^[A-Za-z]{2,8}(?:-[A-Za-z0-9]{2,8})?$/.test(defaultAudioLanguage)) throw Error('Choose a valid audio language.');
  const rawTags=Array.isArray(input.tags)?input.tags.join(','):String(input.tags||'');
  const tags=[...new Set(rawTags.split(',').map(tag=>tag.trim()).filter(Boolean))];
  const tagLength=tags.map(tag=>/\s/.test(tag)?'"'+tag+'"':tag).join(',').length;
  if(tagLength>500) throw Error('YouTube tags exceed the 500-character limit, including separators and spaces.');
  const rawHashtags=Array.isArray(input.hashtags)?input.hashtags.join(' '):String(input.hashtags||'');
  const hashtags=[...new Set(rawHashtags.split(/[\s,]+/).filter(Boolean).map(tag=>tag.replace(/^#+/,'')).filter(tag=>/^[\p{L}\p{M}\p{N}_]+$/u.test(tag)))];
  if(hashtags.length>60)throw Error('Use 60 hashtags or fewer.');
  const related=String(input.relatedVideo||'').trim();
  if(related&&!/^[-_A-Za-z0-9]{11}$/.test(related))throw Error('Enter an 11-character YouTube video ID for the related link.');
  const description=[String(input.description||'').trim(),related?'Related video: https://www.youtube.com/watch?v='+related:'',hashtags.map(tag=>'#'+tag).join(' ')].filter(Boolean).join('\n\n');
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

