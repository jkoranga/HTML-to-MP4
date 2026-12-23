// Shared by the website and the local MCP worker. No Google credentials here.
function bytesToBase64(bytes){
  if(typeof bytes.toBase64==='function')return bytes.toBase64();
  let data='';
  // Use multiples of three so only the final block gets padding.
  for(let i=0;i<bytes.length;i+=24576)data+=btoa(String.fromCharCode(...bytes.subarray(i,i+24576)));
  return data;
}

export async function serverRequest(body,key){
  const headers={};
  if(key)headers.Authorization='Bearer '+key;
  if(body)headers['Content-Type']='application/json';
  const url=key?'https://html-to-mp4-pi.vercel.app/api/youtube':'/api/youtube';
  const response=await fetch(url,{method:body?'POST':'GET',headers,body:body?JSON.stringify(body):undefined,
    redirect:'error',cache:'no-store',signal:AbortSignal.timeout(65000)});
  const result=await response.json();
  if(!response.ok)throw Error(result.error||'The server could not complete this request.');
  return result;
}

export async function uploadPrivate({blob,metadata,channelId,episodeId,contentHash,key,onProgress=()=>{}}){
  const {session,chunkSize}=await serverRequest({action:'start',channelId,metadata,size:blob.size,episodeId,contentHash},key);
  let offset=0;
  while(offset<blob.size){
    const bytes=new Uint8Array(await blob.slice(offset,offset+chunkSize).arrayBuffer());
    const data=bytesToBase64(bytes);
    let result;
    try{result=await serverRequest({action:'chunk',session,offset,data},key)}
    catch(e){throw Error('Upload interrupted. '+e.message+' Check Studio before starting another upload.')}
    if(result.id&&result.status?.privacyStatus===metadata.status.privacyStatus)return result;
    if(!(result.next>offset&&result.next<=offset+bytes.length))break;
    offset=result.next;
    onProgress(100*offset/blob.size);
  }
  throw Error('Upload unconfirmed. Check Studio before retrying.');
}

export async function uploadThumbnail({videoId,blob,channelId,key}){
  if(!/^[-_A-Za-z0-9]{6,}$/.test(videoId))throw Error('Invalid YouTube video ID.');
  if(!(blob instanceof Blob)||!blob.size||blob.size>2*1024*1024)throw Error('Thumbnail must be a non-empty image up to 2 MiB.');
  if(!['image/jpeg','image/png'].includes(blob.type))throw Error('Thumbnail must be JPG or PNG.');
  const bytes=new Uint8Array(await blob.arrayBuffer());
  const data=bytesToBase64(bytes);
  return await serverRequest({action:'thumbnail',videoId,mimeType:blob.type,data,...(channelId?{channelId}:{})},key);
}
