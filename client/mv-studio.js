import {layers,movieColors,movieElements,movieRatios,movieScene,normalizeMovieDesign} from '../shared/mv-design.mjs';
import {drawDesignedMovie} from './local-movie.js';

const labels={avatar:'旋转头像',title:'歌名',singer:'演唱者',lyrics:'滚动歌词',wave:'音频波形',progress:'进度条'};
export function movieStudioMarkup(){
 return `<div class="mv-studio">
  <div class="mv-studio-preview">
    <canvas aria-label="MV 画面预览" width="768" height="432"></canvas>
    <div class="mv-hint"><b data-size></b><span data-instruction>画面预览</span></div>
  </div>
  <div class="mv-studio-controls">
   <fieldset><legend>显示内容</legend><div class="mv-element-options">
    ${movieElements.map(k=>'<label class="check"><input type="checkbox" name="'+k+'" checked>'+labels[k]+'</label>').join('')}
   </div></fieldset>
   <div class="mv-basic">
    <label>音频波形<select name="wave"><option value="off">关闭</option><option value="line">线条</option><option selected value="bars">音柱</option></select></label>
    <label class="check"><input name="progress" type="checkbox" checked>进度条</label>
   </div>
   <details class="mv-advanced"><summary>高级设置</summary>
    <div class="mv-more">
     <label>画面比例<select name="ratio">${movieRatios.map(r=>'<option>'+r+'</option>').join('')}<option value="custom">自定义比例</option></select></label>
     <div class="mv-ratio-fields" data-mv-ratio hidden><label>宽<input type="number" name="ratioWidth" value="16" min="1" max="99" inputmode="numeric"></label>
       <span>∶</span><label>高<input type="number" name="ratioHeight" value="9" min="1" max="99" inputmode="numeric"></label></div>
     <div class="mv-position">
      <label>移动与缩放<select aria-label="选择画面元素" data-part>
       ${layers.map(key=>'<option value="'+key+'">'+labels[key]+'</option>').join('')}
      </select></label>
      ${[['scale','大小'],['x','水平'],['y','垂直']].map(([key,label])=>'<label class="mv-track">'+label+'<input type="range" data-coord="'+key+'" min="'+(key==='scale'?35:0)+'" max="'+(key==='scale'?240:100)+'"><output></output></label>').join('')}
      <div class="mv-resets"><button type="button" class="quiet" data-reset="one">还原此项</button><button type="button" class="quiet" data-reset="all">重置布局</button></div>
     </div>
     <label>背景<select name="background"><option value="gradient">双色渐变</option><option value="solid">纯色</option><option value="image">自选图片</option></select></label>
     <label data-mv-image hidden>背景图片<input type="file" name="backgroundFile" accept="image/*"></label>
     <div class="mv-colors">
      ${[['top','背景色','data-mv-top'],['bottom','渐变色','data-mv-bottom'],['accent','歌词高亮',''],['waveColor','波形色','data-mv-wave-color']].map(([k,label,attr])=>'<label '+attr+'>'+label+'<input type="color" name="'+k+'" value="'+movieColors[k]+'"></label>').join('')}
     </div>
    </div>
   </details>
  </div></div>`;
}

function selections(form,placements){
 const data=new FormData(form);
 const entry=Object.fromEntries(data);
 entry.ratio=entry.ratio==='custom'?entry.ratioWidth+':'+entry.ratioHeight:entry.ratio;
 for(const key of movieElements)entry[key]=data.has(key);
 return {...entry,placements,progress:data.has('progress')};
}

async function resizeBackground(file){
 if(file.size>20*1024**2)throw Error('请选用 20 MB 以内的图片');
 let bitmap;
 try{bitmap=await createImageBitmap(file);}
 catch{throw Error('无法读取这张图片，请试试 JPG 或 PNG');}
 try{
  const scale=Math.min(1,1280/Math.max(bitmap.width,bitmap.height));
  const canvas=document.createElement('canvas');
  canvas.width=Math.max(1,Math.round(bitmap.width*scale));
  canvas.height=Math.max(1,Math.round(bitmap.height*scale));
  const ctx=canvas.getContext('2d',{alpha:false});
  ctx.fillStyle='#151225';ctx.fillRect(0,0,canvas.width,canvas.height);
  ctx.drawImage(bitmap,0,0,canvas.width,canvas.height);
  for(const quality of [.85,.72,.55,.40]){
   const jpeg=canvas.toDataURL('image/jpeg',quality);
   if(jpeg.length<=390000)return jpeg;
  }
  throw Error('背景图片细节太多，请尝试缩小后上传');
 }finally{bitmap.close();}
}

export function mountMovieStudio(form,{title,author,avatar,onError}){
 const canvas=form.querySelector('canvas'),file=form.elements.backgroundFile;
 const photo=new Image(),background=new Image();
 const exampleWave=Uint8Array.from({length:512},(_,i)=>128+65*Math.sin(i*.15)*Math.cos(i*.028));
 let photoData=null,uploadPending=false,generation=0,placements={},entry,scene,drag;
 const more=form.querySelector('.mv-advanced'),chooser=form.querySelector('[data-part]');
 const sliders=[...form.querySelectorAll('[data-coord]')];
 const visible=k=>k==='wave'?entry.wave!=='off':entry[k];
 const box=()=>scene?.boxes[chooser.value];
 function adjust(patch){
  const k=chooser.value;
  if(!k)return;
  placements[k]={...placements[k],...patch};update();
 }
 function update(){
  const raw=selections(form,placements);
  const custom=form.elements.ratio.value==='custom';
  form.querySelector('[data-mv-ratio]').hidden=!custom;
  for(const name of ['ratioWidth','ratioHeight'])form.elements[name].disabled=!custom;
  form.querySelector('[data-mv-image]').hidden=raw.background!=='image';
  form.querySelector('[data-mv-top]').hidden=raw.background==='image';
  form.querySelector('[data-mv-bottom]').hidden=raw.background!=='gradient';
  form.querySelector('[data-mv-wave-color]').hidden=raw.wave==='off';
  entry=normalizeMovieDesign(selections(form,placements));
  if(!entry){form.querySelector('[data-size]').textContent='请检查比例';return;}
  scene=movieScene(entry);
  for(const opt of chooser.options)opt.disabled=!visible(opt.value);
  if(!visible(chooser.value))chooser.value=layers.find(visible)||'';
  const rect=box();
  for(const slider of sliders){
   slider.disabled=!rect;
   const key=slider.dataset.coord;
   const value=rect?Math.round(100*(key==='scale'?rect.scale:key==='x'?rect.cx/entry.width:rect.cy/entry.height)):0;
   slider.value=value;slider.nextElementSibling.value=value+'%';
  }
  form.querySelector('[data-size]').textContent=entry.ratio+' · '+entry.width+' × '+entry.height;
  form.querySelector('[data-instruction]').textContent=more.open&&rect?'拖动'+labels[chooser.value]+' · 拉角缩放':'画面预览';
  canvas.classList.toggle('editable',more.open&&!!rect);
  if(canvas.width!==entry.width)canvas.width=entry.width;
  if(canvas.height!==entry.height)canvas.height=entry.height;
  drawDesignedMovie(canvas,{photo,background,plan:{design:entry,scene,title,name:author,duration:10,
    lines:['沿着晚风的方向','走过海边的长街','让歌声飘向远方','星光落在你肩上','和我一起轻轻唱'],intervals:[[0,10,2]]},second:4,waveData:exampleWave});
  if(more.open&&rect){
   const ctx=canvas.getContext('2d'),unit=Math.min(entry.width,entry.height)/360;
   ctx.save();ctx.strokeStyle='#fff';ctx.lineWidth=2*unit;ctx.setLineDash([6*unit,4*unit]);
   ctx.strokeRect(rect.x,rect.y,rect.width,rect.height);
   ctx.beginPath();ctx.arc(rect.x+rect.width,rect.y+rect.height,7*unit,0,2*Math.PI);
   ctx.fillStyle='#fff';ctx.fill();ctx.restore();
  }
 }
 function point(e){
  const r=canvas.getBoundingClientRect();
  return {x:(e.clientX-r.left)*entry.width/r.width,y:(e.clientY-r.top)*entry.height/r.height,slop:14*entry.width/r.width};
 }
 canvas.addEventListener('pointerdown',e=>{
  if(!more.open||!entry||!box()||drag)return;
  const {x,y,slop}=point(e),b=box();
  const resize=Math.hypot(x-b.x-b.width,y-b.y-b.height)<=slop;
  if(!resize){
   const hit=layers.filter(visible).filter(k=>{
    const z=scene.boxes[k];
    return Math.abs(x-z.cx)<=z.width/2+slop*.35&&Math.abs(y-z.cy)<=Math.max(slop,z.height/2);
   }).sort((l,r)=>scene.boxes[l].height-scene.boxes[r].height);
   if(!hit.length)return;
   chooser.value=hit[0];update();
  }
  drag={id:e.pointerId,x,y,resize,b:box()};canvas.setPointerCapture(e.pointerId);e.preventDefault();
 });
 canvas.addEventListener('pointermove',e=>{
  if(!drag||e.pointerId!==drag.id||!entry)return;
  const {x,y}=point(e),{b}=drag;
  if(drag.resize)adjust({scale:Math.min(2.4,Math.max(.35,b.scale*Math.hypot(x-b.cx,y-b.cy)/Math.max(1,Math.hypot(drag.x-b.cx,drag.y-b.cy))))});
  else adjust({x:Math.max(0,Math.min(1,(b.cx+x-drag.x)/entry.width)),y:Math.max(0,Math.min(1,(b.cy+y-drag.y)/entry.height))});
 });
 for(const type of ['pointerup','pointercancel','lostpointercapture'])canvas.addEventListener(type,e=>{if(drag?.id===e.pointerId)drag=null;});
 form.addEventListener('input',e=>{
  const key=e.target.dataset.coord;
  if(key)adjust({[key]:Number(e.target.value)/100});
  else update();
 });
 for(const btn of form.querySelectorAll('[data-reset]'))btn.onclick=()=>{
  if(btn.dataset.reset==='all')placements={};else delete placements[chooser.value];
  update();
 };
 more.addEventListener('toggle',update);
 photo.onload=update;photo.src=avatar||'./icon-512.png';
 background.onload=update;
 file.addEventListener('change',async()=>{
  const id=++generation;
  photoData=null;background.removeAttribute('src');update();
  uploadPending=!!file.files[0];
  if(!uploadPending)return;
  try{
   const jpeg=await resizeBackground(file.files[0]);
   if(generation!==id||!form.isConnected)return;
   photoData=jpeg;background.src=jpeg;
  }catch(error){
   if(generation===id&&form.isConnected){file.value='';onError(error.message);}
  }finally{if(generation===id)uploadPending=false;}
 });
 update();
 return ()=>{
  const design=normalizeMovieDesign(selections(form,placements));
  if(!design)throw Error('请输入 1:3 至 3:1 之间的有效画面比例');
  if(design.background==='image'&&!photoData)throw Error(uploadPending?'背景图正在准备，请稍后再试':'请先选择背景图片');
  return {design,image:design.background==='image'?photoData:undefined};
 };
}
