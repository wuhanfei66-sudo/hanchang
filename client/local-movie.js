const mp4Types=['video/mp4;codecs=avc1.42001f,mp4a.40.2','video/mp4'];
const fps=24;
const chunkBytes=2*1024**2;

export function movieType(){
 return globalThis.MediaRecorder&&mp4Types.find(type=>MediaRecorder.isTypeSupported(type));
}

function cover(ctx,image,x,y,width,height){
 const w=image.naturalWidth,h=image.naturalHeight;
 const scale=Math.max(width/w,height/h),sw=width/scale,sh=height/scale;
 ctx.drawImage(image,(w-sw)/2,(h-sh)/2,sw,sh,x,y,width,height);
}

export function drawDesignedMovie(canvas,{photo,background,plan,second=0,waveData}){
 const ctx=canvas.getContext('2d',{alpha:false}),{design,scene}=plan,{width,height}=canvas;
 const scale=width/design.width,edge=scene.edge;
 ctx.save();
 ctx.scale(scale,height/design.height);
 if(design.background==='image'&&background?.naturalWidth){
  cover(ctx,background,0,0,design.width,design.height);
  ctx.fillStyle='#0006';ctx.fillRect(0,0,design.width,design.height);
 }else{
  const gradient=ctx.createLinearGradient(0,0,0,design.height);
  gradient.addColorStop(0,design.top);
  gradient.addColorStop(1,design.background==='solid'?design.top:design.bottom);
  ctx.fillStyle=gradient;ctx.fillRect(0,0,design.width,design.height);
 }
 if(design.background==='gradient'){
  const {x,y}=scene.avatar;
  const halo=ctx.createRadialGradient(x,y,0,x,y,design.height);
  for(let i=0;i<=10;i++)halo.addColorStop(i/10,'rgba(235,117,112,'+.21*Math.exp(-.05*i*i)+')');
  ctx.fillStyle=halo;ctx.fillRect(0,0,design.width,design.height);
 }
 const lyrics=scene.lyrics;

 const {x,y,diameter}=scene.avatar;
 if(design.avatar&&photo?.naturalWidth){
  ctx.save();
  ctx.strokeStyle='#d09f9c';ctx.lineWidth=Math.max(1,diameter*.019);
  ctx.beginPath();ctx.arc(x,y,diameter*.491,0,2*Math.PI);ctx.stroke();
  ctx.translate(x,y);ctx.rotate(second*2*Math.PI/16);
  ctx.beginPath();ctx.arc(0,0,diameter*.489,0,2*Math.PI);ctx.arc(0,0,diameter*.055,0,2*Math.PI,true);ctx.clip('evenodd');
  cover(ctx,photo,-diameter/2,-diameter/2,diameter,diameter);
  ctx.restore();
 }
 ctx.textAlign='center';ctx.textBaseline='middle';
 ctx.shadowColor='#000a';ctx.shadowBlur=4;
 const caption=scene.caption,titleSize=caption.size??Math.max(16,Math.round(edge*.049));
 if(design.title){
  ctx.fillStyle='#fff4ee';ctx.font='bold '+titleSize+'px sans-serif';
  ctx.fillText(plan.title,caption.x,caption.y,caption.width);
 }
 if(design.singer){
  const singer=scene.singer||{x:caption.x,y:caption.y+(design.title?Math.max(20,Math.round(titleSize*1.17)):0),width:caption.width,size:Math.max(12,Math.round(edge*.033))};
  ctx.fillStyle=design.accent;ctx.font=singer.size+'px sans-serif';
  ctx.fillText(plan.name,singer.x,singer.y,singer.width);
 }
 const interval=design.lyrics&&(plan.intervals.find(([start,end])=>start<=second&&second<end)
   ||(second<plan.intervals[0]?.[0]&&[-1,plan.intervals[0][0],-1]));
 if(interval){
  const [start,end,active]=interval,stride=scene.stride??Math.max(22,Math.round(edge*.088));
  const shift=stride*Math.max(0,1-(second-start)/Math.min(.28,(end-start)*.36));
  ctx.save();ctx.beginPath();ctx.rect(lyrics.x,lyrics.y,lyrics.width,lyrics.height);ctx.clip();
  for(let i=Math.max(0,active-2);i<Math.min(plan.lines.length,active+3);i++){
   ctx.fillStyle=i===active?design.accent:'#fff4eea0';
   ctx.font=(i===active?'bold ':'')+Math.round((scene.lyricSize||edge*.044)*(i===active?1.2:1))+'px sans-serif';
   ctx.fillText(plan.lines[i],lyrics.x+lyrics.width/2,lyrics.y+lyrics.height/2+(i-active)*stride+shift,lyrics.width*.94);
  }
  ctx.restore();
 }
 if(design.wave!=='off'&&waveData){
  const wave=scene.wave,count=design.wave==='bars'?64:128;
  ctx.strokeStyle=design.waveColor||design.accent;ctx.lineWidth=design.wave==='bars'?wave.width/128:Math.max(1.4,edge/350);
  ctx.shadowBlur=0;ctx.beginPath();
  for(let i=0;i<count;i++){
   const sample=(waveData[Math.floor(i*waveData.length/count)]-128)/128;
   const wx=wave.x+i*wave.width/(count-1),middle=wave.y+wave.height/2;
   const wy=Math.sign(sample)*Math.sqrt(Math.abs(sample))*wave.height*.47;
   if(design.wave==='bars'){
    const amplitude=Math.max(1,Math.abs(wy));
    ctx.moveTo(wx,middle-amplitude);ctx.lineTo(wx,middle+amplitude);
   }else if(i===0)ctx.moveTo(wx,middle+wy);
   else ctx.lineTo(wx,middle+wy);
  }
  ctx.stroke();
 }
 if(design.progress&&scene.progress){
  const {x,y,width,height}=scene.progress;
  ctx.shadowBlur=0;ctx.fillStyle='#ffffff42';ctx.fillRect(x,y,width,height);
  ctx.fillStyle=design.accent;ctx.fillRect(x,y,width*Math.min(1,Math.max(0,second/(plan.duration||1))),height);
 }
 ctx.restore();
}

function drawFrame(canvas,photo,plan,layout,second){
 const wide=layout==='wide',ctx=canvas.getContext('2d',{alpha:false});
 const box=wide?[517,84,711,552]:[36,516,648,680];
 const cx=wide?272:360,cy=wide?321:229,x=wide?895:360,y=wide?377:830;
 ctx.fillStyle='#141122';ctx.fillRect(0,0,canvas.width,canvas.height);
 ctx.fillStyle='#251b32';ctx.fillRect(...box);
 ctx.save();
 ctx.translate(cx,cy);ctx.rotate(second*2*Math.PI/16);
 ctx.beginPath();ctx.arc(0,0,179,0,2*Math.PI);ctx.arc(0,0,19,0,2*Math.PI,true);ctx.clip('evenodd');
 const side=Math.min(photo.naturalWidth,photo.naturalHeight);
 ctx.drawImage(photo,(photo.naturalWidth-side)/2,(photo.naturalHeight-side)/2,side,side,-182,-182,364,364);
 ctx.beginPath();ctx.arc(0,0,171,0,2*Math.PI);ctx.strokeStyle='#d39dc7';ctx.lineWidth=10;ctx.stroke();
 ctx.restore();
 ctx.textAlign='center';ctx.textBaseline='middle';ctx.fillStyle='#fff4ee';
 ctx.font='bold 34px sans-serif';ctx.fillText(plan.title,cx,wide?585:441,400);
 ctx.font='23px sans-serif';ctx.fillStyle='#e3b3ce';ctx.fillText(plan.name,cx,wide?635:491,400);
 const interval=plan.intervals.find(([start,end])=>start<=second&&second<end);
 if(!interval)return;
 const [start,end,active]=interval;
 const shift=74*Math.max(0,1-(second-start)/Math.min(.28,(end-start)*.36));
 ctx.save();ctx.beginPath();ctx.rect(box[0]+9,box[1]+20,box[2]-18,box[3]-40);ctx.clip();
 for(let index=Math.max(0,active-2);index<Math.min(plan.lines.length,active+3);index++){
  ctx.font=index===active?'bold 35px sans-serif':'29px sans-serif';
  ctx.fillStyle=index===active?'#cdcbff':'#f4eceab0';
  ctx.fillText(plan.lines[index],x,y+(index-active)*74+shift,box[2]-38);
 }
 ctx.restore();
}

export async function renderLocalMovie({plan,layout,audioURL,photoURL,backgroundURL,context,signal,upload,progress}){
 const type=movieType();
 if(!type)throw Error('这台设备无法录制 MP4，可交回服务器生成');
 if(document.hidden)throw Error('请保持憨唱在前台');
 const picture=new Image();picture.src=photoURL;
 const background=backgroundURL?new Image():null;
 if(background)background.src=backgroundURL;
 await Promise.all([picture.decode(),background?.decode()]);
 signal.throwIfAborted();
 const canvas=document.createElement('canvas');
 canvas.width=plan.design?.width??(layout==='wide'?1280:720);
 canvas.height=plan.design?.height??(layout==='wide'?720:1280);
 const sound=new Audio(audioURL);
 sound.preload='auto';
 const dest=context.createMediaStreamDestination();
 const node=context.createMediaElementSource(sound);
 const analyser=plan.design&&plan.design.wave!=='off'?context.createAnalyser():null;
 const waveData=analyser?new Uint8Array(analyser.fftSize):null;
 if(analyser){node.connect(analyser);analyser.connect(dest);}
 else node.connect(dest);
 const paint=()=>{
  analyser?.getByteTimeDomainData(waveData);
  if(plan.design)drawDesignedMovie(canvas,{photo:picture,background,plan,second:sound.currentTime,waveData});
  else drawFrame(canvas,picture,plan,layout,sound.currentTime);
 };
 paint();
 const stream=canvas.captureStream(fps);
 for(const track of dest.stream.getAudioTracks())stream.addTrack(track);
 const recorder=new MediaRecorder(stream,{mimeType:type,videoBitsPerSecond:1800000,audioBitsPerSecond:192000});
 let frame=0, offset=0, pending=[],size=0, backlog=0,write=Promise.resolve();
 let fail;
 const finished=new Promise((resolve,reject)=>{
  fail=reject;
  recorder.onstop=resolve;
  recorder.onerror=()=>reject(Error('本机视频编码失败'));
  sound.addEventListener('error',()=>reject(Error('本机无法读取混音')));
 });
 finished.catch(()=>{});
 function flush(force=false){
  if(size<chunkBytes&&!force)return;
  if(!size)return;
  const blob=new Blob(pending,{type:'application/octet-stream'});
  pending=[];size=0;
  for(let pos=0;pos<blob.size;pos+=chunkBytes){
   const part=blob.slice(pos,pos+chunkBytes,'application/octet-stream');
   backlog+=part.size;
   write=write.then(async()=>{
    signal.throwIfAborted();await upload(part,offset);
    offset+=part.size;backlog-=part.size;
   });
   write.catch(fail);
  }
 }
 recorder.ondataavailable=event=>{
  if(event.data.size){pending.push(event.data);size+=event.data.size;flush();
   if(backlog>24*1024**2)fail(Error('网络上传速度过慢，任务已交回服务器'));}
 };
 const stop=()=>{if(recorder.state!=='inactive')recorder.stop();};
 const cancel=()=>{fail(signal.reason||Error('已取消'));stop();};
 const show=()=>{if(document.hidden){fail(Error('憨唱切到后台，任务已交回服务器'));stop();}};
 const tick=()=>{
  paint();
  progress(Math.min(99,100*sound.currentTime/plan.duration));
  frame=requestAnimationFrame(tick);
 };
 signal.addEventListener('abort',cancel,{once:true});
 document.addEventListener('visibilitychange',show);
 sound.addEventListener('ended',stop,{once:true});
 try{
  recorder.start(1500);
  frame=requestAnimationFrame(tick);
  await sound.play();
  await finished;
  signal.throwIfAborted();
  flush(true);await write;
 }finally{
  cancelAnimationFrame(frame);
  signal.removeEventListener('abort',cancel);
  document.removeEventListener('visibilitychange',show);
  recorder.ondataavailable=null;
  stop();sound.pause();sound.removeAttribute('src');sound.load();node.disconnect();analyser?.disconnect();
  for(const track of stream.getTracks())track.stop();
 }
}
