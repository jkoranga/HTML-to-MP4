const $ = id => document.getElementById(id);
const movie=$('movie'), stage=$('stage'), status=$('media-status'), download=$('download');
let file, localURL, pending;
function clear(){
  movie.pause();
  movie.removeAttribute('src');
  movie.load();
  stage.removeAttribute('srcdoc');
  if(localURL) URL.revokeObjectURL(localURL);
  localURL=file=null;
  movie.hidden=stage.hidden=$('to-export').hidden=true;
  $('empty').hidden=false;
}
function video(url,name){
  clear();
  $('empty').hidden=true;
  movie.hidden=false;
  movie.src=url;
  status.textContent=name;
}
movie.onerror=()=>{if(movie.hasAttribute('src'))status.textContent='Could not play this video. Try an MP4 with H.264 and AAC.'};
function showHTML(src,name){
  clear();
  file=new File([src],name,{type:'text/html'});
  $('empty').hidden=true;
  stage.hidden=$('to-export').hidden=false;
  status.textContent=name+' · Use the animation’s own playback controls.';
  const policy="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; media-src data: blob:; font-src data:; base-uri 'none'; form-action 'none'";
  stage.srcdoc='<!doctype html><meta http-equiv="Content-Security-Policy" content="'+policy+'">'+src;
}
function convert(source,options={}){
  const transfer=new DataTransfer();
  transfer.items.add(source);
  const input=$('studio-html');
  input.files=transfer.files;
  input.dispatchEvent(new Event('change',{bubbles:true}));
  for(const [key,values] of Object.entries({resolution:['480','720','1080'],fps:['30','60'],aspectRatio:['auto','9:16','16:9']})){
    if(values.includes(options[key])) $('converter').elements[key].value=options[key];
  }
  location.hash='home';
}
$('to-export').onclick=()=>convert(file);
$('preview-file').onchange=async e=>{
  const f=e.target.files[0];
  if(!f)return;
  if(/\.html?$/i.test(f.name))showHTML(await f.text(),f.name);
  else {const url=URL.createObjectURL(f);video(url,f.name);localURL=url}
  e.target.value='';
};
function latest(){if(!download.hidden && download.href.startsWith('blob:'))video(download.href,download.download)}
$('last-render').onclick=latest;
$('watch').onclick=latest;
new MutationObserver(()=>{$('last-render').hidden=$('watch').hidden=download.hidden||!download.hasAttribute('href')})
.observe(download,{attributes:true,attributeFilter:['hidden','href']});
$('copy-endpoint').onclick=async()=>{
  try{await navigator.clipboard.writeText($('endpoint').value);$('copy-endpoint').textContent='Copied'}
  catch{$('endpoint').select()}
};
async function decode(data){
  if(data.length>24000)throw Error();
  const bytes=Uint8Array.from(atob(data.replaceAll('-','+').replaceAll('_','/')),c=>c.charCodeAt(0));
  const stream=new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
  let size=0;
  const chunks=[];
  for await(const chunk of stream){
    if((size+=chunk.length)>800000)throw Error();
    chunks.push(chunk);
  }
  const obj=JSON.parse(await new Blob(chunks).text());
  if(typeof obj.html!=='string'||!obj.html||!['preview','export'].includes(obj.mode))throw Error();
  return obj;
}
async function route(){
  const hash=location.hash, [section,params]=hash.split('?');
  const shared=hash.startsWith('#project=')||hash.startsWith('#preview?video=');
  $('connect').hidden=section!=='#connect';
  $('preview').hidden=shared||section!=='#preview';
  $('incoming').hidden=!shared;
  if($('preview').hidden)clear();
  pending=null;
  $('accept-project').disabled=true;
  $('source-review').textContent='';
  if(!shared)return;
  try{
    let item;
    if(section==='#preview'){
      const url=new URL(new URLSearchParams(params).get('video'));
      if(url.protocol!=='https:'||url.username||url.password||url.search||url.hash||!/[.](mp4|webm)$/i.test(url.pathname))throw Error();
      item={video:url.href};
    }else item=await decode(hash.slice(9));
    if(hash!==location.hash)return;
    pending=item;
    $('source-review').textContent=item.video||item.html;
    $('shared-note').textContent=item.video?'Load a video from '+new URL(item.video).host+'?':'Open only trusted HTML. Scripts run inside a sandbox.';
    $('accept-project').textContent=item.mode==='export'?'Open in converter':'Open preview';
    $('accept-project').disabled=false;
  }catch{$('shared-note').textContent='Invalid or unsupported link. Choose a local file instead.'}
}
$('accept-project').onclick=()=>{
  if(!pending)return;
  const item=pending;
  if(item.mode==='export')return convert(new File([item.html],'Studio.html',{type:'text/html'}),item);
  location.hash='preview';
  if(item.video)video(item.video,'Linked video');
  else showHTML(item.html,'Studio.html');
};
window.addEventListener('hashchange',route);
route();
