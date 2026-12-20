import {Muxer, ArrayBufferTarget} from './mp4-muxer.mjs';
const $ = id => document.getElementById(id);
const tell = text => $('msg').textContent = text;
const fps = 30, width = 1080, height = 1920, rate = 48000;
const canvas = Object.assign(document.createElement('canvas'), {width,height});
const ctx = canvas.getContext('2d');
let shots = [], audio, index = 0;

function clearOutput() {
  $('result').hidden = true;
  URL.revokeObjectURL($('save').href);
  $('movie').removeAttribute('src');
}
function clearClip(s) {
  if (!s) return;
  URL.revokeObjectURL(s.url);
  URL.revokeObjectURL(s.end);
  delete s.url;
  delete s.end;
}
function show() {
  const s = shots[index], previous = shots[index-1];
  const ready = shots.filter(x=>x.url).length;
  $('summary').textContent = s ? ready+' / '+shots.length+' clips · '+(shots.at(-1).until/fps).toFixed(2)+' s' : '';
  $('work').hidden = !s || !$('checked').checked;
  $('render').disabled = !s || !audio || ready !== shots.length || !$('checked').checked;
  if (!s) return;
  $('scene').selectedIndex = index;
  $('line').textContent = s.hi;
  $('timing').textContent = 'Use at least '+(s.frames/fps).toFixed(2)+' s. '+(s.continue ?
    'Use the saved PNG as the first frame.':'Start a fresh shot without a reference.');
  $('prompt').value = (s.continue?'Continue from the attached first frame, preserving lighting and geometry. ':'')+s.prompt;
  $('start').hidden = !s.continue || !previous?.end;
  $('start').href = previous?.end || '';
  $('start').download = 'start-'+(index+1)+'.png';
  $('last').hidden = $('preview').hidden = !s.url;
  if (s.url) $('preview').src = s.url;
  else $('preview').removeAttribute('src');
  $('last').href = s.end || '';
  $('last').download = 'end-'+(index+1)+'.png';
  $('clip').disabled = $('copy').disabled = !!s.continue && !previous?.end;
  $('next').disabled = !s.url || index === shots.length-1;
  if ($('clip').disabled) tell('Import the previous scene first.');
}
function bind(id, fn) {
  $(id).onchange = async e => {
    const file = e.target.files[0];
    if (!file) return;
    $('editor').disabled = true;
    clearOutput();
    tell('');
    try { await fn(file); }
    catch (error) { tell(error.message); }
    finally { e.target.value=''; $('editor').disabled=false; show(); }
  };
}
bind('plan', async file=>{
  const data = JSON.parse(await file.text());
  if (!Array.isArray(data) || !data.length) throw Error('Choose a nonempty shots.json array.');
  let seconds=0, frame=0;
  const parsed = data.map((s,i)=>{
    if (!(Number.isFinite(s.seconds) && s.seconds>=0.1 && s.seconds<=8) ||
        typeof s.hi!=='string' || !s.hi.trim() || typeof s.prompt!=='string' || !s.prompt.trim())
      throw Error('Check hi, prompt and seconds (0.1–8) in scene '+(i+1));
    seconds+=s.seconds;
    const until=Math.round(seconds*fps), frames=until-frame;
    frame=until;
    return {hi:s.hi,prompt:s.prompt,continue:i>0 && s.continue===true,frames,until};
  });
  if (shots.some(s=>s.url) && !confirm('Replace the current scenes and imported clips?')) return;
  shots.forEach(clearClip);
  shots=parsed;
  index=0;
  $('checked').checked=false;
  $('scene').replaceChildren(...shots.map((s,i)=>new Option((i+1)+' / '+shots.length,i)));
});
bind('voice', async file=>{
  const decoded=await new OfflineAudioContext(2,1,rate).decodeAudioData(await file.arrayBuffer());
  audio=decoded;
  URL.revokeObjectURL($('listen').src);
  $('listen').src=URL.createObjectURL(file);
  $('listen').hidden=false;
});
$('checked').onchange=show;
$('captions').onchange=clearOutput;
$('scene').onchange=()=>{index=$('scene').selectedIndex; tell(''); show();};
$('next').onclick=()=>{index++; tell(''); show();};
$('copy').onclick=async()=>{
  try {await navigator.clipboard.writeText($('prompt').value); tell('Prompt copied.');}
  catch { $('prompt').select(); tell('Copy the selected prompt.'); }
};
function wait(v,event){
  return new Promise((resolve,reject)=>{
    const timer=setTimeout(fail,15000);
    function finish(){clearTimeout(timer);v.removeEventListener(event,done);v.removeEventListener('error',fail);}
    function done(){finish();resolve();}
    function fail(){finish();reject(Error('Cannot read this clip. Try an MP4 with H.264 video.'));}
    v.addEventListener(event,done);
    v.addEventListener('error',fail);
  });
}
async function load(url){
  const v=document.createElement('video');
  v.muted=true; v.playsInline=true; v.preload='auto';
  const ready=wait(v,'loadeddata');
  v.src=url;
  await ready;
  return v;
}
async function draw(v,i){
  const time=(i+.5)/fps;
  if(v.currentTime!==time){
    const ready=wait(v,'seeked');
    v.currentTime=time;
    await ready;
  }
  const scale=Math.max(width/v.videoWidth,height/v.videoHeight);
  const w=v.videoWidth*scale,h=v.videoHeight*scale;
  ctx.drawImage(v,(width-w)/2,(height-h)/2,w,h);
}
bind('clip', async file=>{
  const s=shots[index],url=URL.createObjectURL(file);
  try {
    const v=await load(url);
    if(!v.videoWidth || !(v.duration>=s.frames/fps-.001)) throw Error('Clip too short or missing video.');
    await draw(v,s.frames-1);
    const png=await new Promise(resolve=>canvas.toBlob(resolve));
    if(!png) throw Error('Could not capture ending frame.');
    let j=index+1;
    while(shots[j]?.continue) j++;
    if(shots.slice(index+1,j).some(x=>x.url) && !confirm('Replacing this clip clears dependent scenes. Continue?')) throw Error('Kept existing clips.');
    shots.slice(index,j).forEach(clearClip);
    s.url=url; s.end=URL.createObjectURL(png);
    tell('Clip ready. Clean ending frame captured.');
  } catch(error){URL.revokeObjectURL(url);throw error;}
});
function caption(text){
  ctx.font='bold 54px sans-serif';
  ctx.textAlign='center';
  ctx.lineWidth=10;
  ctx.lineJoin='round';
  ctx.strokeStyle='#071121';
  ctx.fillStyle='white';
  const lines=[];
  for(const row of text.split('\n')){
    let line='';
    for(const word of row.split(/\s+/)){
      if(line && ctx.measureText(line+' '+word).width>910){lines.push(line);line='';}
      line=(line+' '+word).trim();
    }
    lines.push(line);
  }
  lines.forEach((line,i)=>{
    const y=1510-(lines.length-i-1)*76;
    ctx.strokeText(line,510,y,910);
    ctx.fillText(line,510,y,910);
  });
}
async function exportMovie(){
  const total=shots.at(-1).until;
  if(Math.abs(audio.duration-total/fps)>.06) throw Error('Narration length differs from the plan. Load matching files.');
  if(!window.VideoEncoder || !window.AudioEncoder) throw Error('WebCodecs unavailable. Try current Chrome over HTTPS.');
  const video={codec:'avc1.420028',width,height,framerate:fps,bitrate:8000000};
  if(!(await VideoEncoder.isConfigSupported(video)).supported) throw Error('This device cannot encode 1080p H.264. Try desktop Chrome.');
  const sound={codec:'mp4a.40.2',numberOfChannels:1,sampleRate:rate,bitrate:128000};
  if(!(await AudioEncoder.isConfigSupported(sound)).supported) sound.codec='opus';
  const mux=new Muxer({target:new ArrayBufferTarget(),fastStart:'in-memory',firstTimestampBehavior:'offset',
    video:{codec:'avc',width,height,frameRate:fps},
    audio:{codec:sound.codec==='opus'?'opus':'aac',numberOfChannels:1,sampleRate:rate}});
  let failure;
  const error=e=>{failure=e;};
  const ve=new VideoEncoder({error,output:(c,m)=>mux.addVideoChunk(c,m)});
  const ae=new AudioEncoder({error,output:(c,m)=>mux.addAudioChunk(c,m)});
  try{
    ve.configure(video);
    ae.configure(sound);
    let n=0;
    for(const shot of shots){
      const v=await load(shot.url);
      for(let i=0;i<shot.frames;i++,n++){
        if(failure) throw failure;
        await draw(v,i);
        if($('captions').checked) caption(shot.hi);
        const frame=new VideoFrame(canvas,{timestamp:Math.round(n*1e6/fps),duration:Math.round(1e6/fps)});
        try{ve.encode(frame,{keyFrame:i%60===0});}finally{frame.close();}
        if(ve.encodeQueueSize>8) await ve.flush();
        if(n%5===0) tell('Exporting '+Math.floor(100*n/total)+'% · Keep this tab active');
      }
      v.removeAttribute('src'); v.load();
    }
    await ve.flush();
    const mono=new OfflineAudioContext(1,total*rate/fps,rate);
    const source=mono.createBufferSource();
    source.buffer=audio;
    source.connect(mono.destination); source.start();
    const samples=(await mono.startRendering()).getChannelData(0);
    for(let i=0;i<samples.length;i+=960){
      const data=samples.subarray(i,i+960);
      const block=new AudioData({format:'f32',sampleRate:rate,numberOfFrames:data.length,numberOfChannels:1,timestamp:Math.round(i*1e6/rate),data});
      try{ae.encode(block);}finally{block.close();}
    }
    await ae.flush();
    if(failure) throw failure;
    mux.finalize();
    $('movie').src=$('save').href=URL.createObjectURL(new Blob([mux.target.buffer],{type:'video/mp4'}));
    $('result').hidden=false;
    tell('Export complete. Review before saving.');
  }finally{
    for(const encoder of [ve,ae]) if(encoder.state!=='closed') encoder.close();
  }
}
$('render').onclick=async()=>{
  $('editor').disabled=true;
  clearOutput();
  $('listen').pause(); $('preview').pause();
  try{await exportMovie();}catch(e){tell(e.message);}
  finally{$('editor').disabled=false;}
};
