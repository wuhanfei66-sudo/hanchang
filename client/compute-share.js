const defaultSleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));

export function pickComputeTask(songs){
 if(!Array.isArray(songs))return null;
 const available=songs.filter(song=>song&&song.id&&song.claimable!==false&&song.assigned!=='device');
 return available.find(song=>!song.assigned)||available.find(song=>song.assigned==='server')||null;
}

export class ComputeSharing{
 constructor({tasks,claim,run,stop,blocked=()=>'',onState=()=>{},sleep=defaultSleep,idleMs=5000,retryMs=8000}){
  if(typeof tasks!=='function'||typeof claim!=='function'||typeof run!=='function')throw Error('持续共享参数不完整');
  this.tasks=tasks;this.claim=claim;this.run=run;this.stopCurrent=stop;this.blocked=blocked;this.onState=onState;
  this.sleep=sleep;this.idleMs=idleMs;this.retryMs=retryMs;
  this.running=false;this.phase='idle';this.message='';this.song=null;this.error=null;this.failures=0;this.generation=0;this.done=null;
 }
 state(){return {running:this.running,phase:this.phase,message:this.message,song:this.song,error:this.error};}
 emit(){this.onState(this.state());}
 alive(generation){return this.running&&generation===this.generation;}
 start(){
  if(this.running)return;
  this.running=true;this.failures=0;this.error=null;this.song=null;
  this.phase='starting';this.message='正在开启持续共享';this.generation++;
  const generation=this.generation;
  this.emit();
  this.done=this.loop(generation).catch(error=>{
   if(generation!==this.generation)return;
   this.running=false;this.error=error;this.phase='error';this.message='持续共享已停止：'+(error?.message||error);
   this.emit();
  });
 }
 stop(){
  if(!this.running)return;
  this.running=false;this.generation++;this.phase='stopped';this.message='持续共享已停止';this.song=null;this.error=null;
  this.emit();
  try{const result=this.stopCurrent?.();result?.catch?.(()=>{});}catch{}
 }
 async loop(generation){
  while(this.alive(generation)){
   try{
    const reason=this.blocked?.();
    if(reason){
     this.failures=0;this.phase='blocked';this.message=reason;this.song=null;this.emit();
     await this.sleep(this.idleMs);
     continue;
    }
    const songs=await this.tasks();
    if(!this.alive(generation))break;
    const song=pickComputeTask(songs);
    if(!song){
     this.failures=0;this.phase='waiting';this.message='持续共享中，正在等待新的分离任务';this.song=null;this.emit();
     await this.sleep(this.idleMs);
     continue;
    }
    this.phase='claiming';this.song=song;this.message='正在接取《'+song.title+'》';this.emit();
    let token;
    try{
     ({token}=await this.claim(song));
    }catch(error){
     if(!this.alive(generation))break;
     await this.retry(error,generation);
     continue;
    }
    if(!this.alive(generation))break;
    if(!token)throw Error('服务器没有返回任务凭证');
    this.failures=0;this.phase='running';this.message='正在分离《'+song.title+'》';this.emit();
    try{
     await this.run(token,song);
    }catch(error){
     if(!this.alive(generation))break;
     await this.retry(error,generation);
     continue;
    }
    if(!this.alive(generation))break;
    this.phase='waiting';this.message='《'+song.title+'》已完成，继续等待下一首';this.song=null;this.emit();
    await this.sleep(300);
   }catch(error){
    if(!this.alive(generation))break;
    await this.retry(error,generation);
   }
  }
 }
 async retry(error,generation){
  if(!this.alive(generation))return;
  this.failures++;this.error=error;this.phase='retrying';this.song=null;
  const seconds=Math.min(60,Math.max(1,Math.round((this.retryMs*2**Math.min(this.failures-1,4))/1000)));
  this.message='持续共享暂时中断：'+(error?.message||error)+'；'+seconds+' 秒后重试';
  this.emit();
  await this.sleep(seconds*1000);
 }
}
