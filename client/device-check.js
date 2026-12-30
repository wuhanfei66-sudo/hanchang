// We can measure a known signal through the same output bus and input
// that will be used on stage. Never try to infer a clock from a singer.
export function routeKey(mic){
 return 'han-device-loop-v1:'+JSON.stringify([mic.id,mic.outputKey||'']);
}
export function readMeasurement(value){
 let profile;
 try{profile=JSON.parse(value);}catch{return null;}
 if(!profile||!Number.isInteger(profile.milliseconds)||profile.milliseconds<0||profile.milliseconds>2000||
    !Number.isFinite(profile.confidence)||profile.confidence<.28||profile.confidence>1.001||
    !Number.isFinite(profile.spreadMs)||profile.spreadMs<0||profile.spreadMs>40)return null;
 return profile;
}
export function requireMeasurement(engine){
 if(engine.measurement)return Promise.resolve();
 if(engine.checkDialog)return engine.checkDialog;
 engine.checkDialog=new Promise((resolve,reject)=>{
  const dialog=document.createElement('dialog');
  dialog.className='device-check';
  dialog.setAttribute('aria-labelledby','check-title');
  dialog.innerHTML='<h2 id="check-title">首次演唱前，校准这套设备</h2>'+
    '<p>摘下耳机，把一侧耳机靠近正在用的麦克风。用外放时，保持麦克风能听见扬声器。</p>'+
    '<p>保持安静，约 7 秒内会播放三声短音。同一套设备只需测一次。测试声音只在本机处理。</p>'+
    '<p role="status" aria-live="polite"></p><div class="button-row">'+
    '<button type="button" class="secondary" id="cancel-check">取消</button>'+
    '<button type="button" class="primary" id="measure-device">开始校准</button></div>';
  const status=dialog.querySelector('[role=status]'),button=dialog.querySelector('#measure-device');
  const cancel=dialog.querySelector('#cancel-check');
  let done=false;
  const finish=success=>{
   if(done)return;
   done=true;
   engine.cancelCheck=null;
   dialog.close();dialog.remove();
   if(success)resolve();else reject(new Error('尚未校准，已取消本次演唱操作'));
  };
  engine.cancelCheck=()=>{
   engine.interruptCalibration?.();
   finish(false);
  };
  cancel.onclick=engine.cancelCheck;
  dialog.oncancel=e=>{e.preventDefault();engine.cancelCheck?.();};
  button.onclick=async()=>{
   if(button.disabled)return;
   if(engine.measurement){finish(true);return;}
   button.disabled=true;
   status.textContent='正在测量，请保持安静…';
   try{
    const result=await engine.calibrate();
    if(done)return;
    status.textContent='已测得 '+result.milliseconds+' 毫秒。现在可以戴回耳机。';
    button.textContent='继续';
   }catch(e){
    status.textContent=e.message||'未测到测试音，请重试';
    button.textContent='重新校准';
   }finally{button.disabled=false;}
  };
  document.body.append(dialog);dialog.showModal();
 }).finally(()=>{engine.checkDialog=null;});
 return engine.checkDialog;
}
