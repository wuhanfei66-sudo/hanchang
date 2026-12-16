// Keep the original on-device schema so an update or rollback can read
// unfinished recordings. Never keep an entire offline session in RAM.
const DB='han-sing-recordings';
const MAX_BATCHES=5;
function openDatabase(){
 return new Promise((resolve,reject)=>{
  const request=indexedDB.open(DB,1);
  request.onupgradeneeded=()=>request.result.createObjectStore('chunks',{keyPath:'id'});
  request.onsuccess=()=>resolve(request.result);
  request.onerror=()=>reject(request.error);
 });
}
async function transact(mode,operation){
 const db=await openDatabase();
 try{
  return await new Promise((resolve,reject)=>{
   const tx=db.transaction('chunks',mode);
   const request=operation(tx.objectStore('chunks'));
   tx.oncomplete=()=>resolve(request?.result);
   tx.onabort=()=>reject(tx.error||new Error('录音备份失败'));
  });
 }finally{db.close();}
}
const write=item=>transact('readwrite',store=>store.put(item));
const read=id=>transact('readonly',store=>store.get(id));
const remove=id=>transact('readwrite',store=>store.delete(id));
function metadata(item){
 const {id,user,party,performance,expected,expectedBacking,at,final,blocked}=item;
 return {id,user,party,performance,expected,expectedBacking,at,final,blocked,bytes:item.data.byteLength};
}
export function covered(item,ack){
 return !!ack&&Number.isInteger(item.expected)&&ack.vocal>=item.expected&&
  (item.expectedBacking==null||ack.backing>=item.expectedBacking);
}
export class RecordingBackups{
 constructor({base,user,token,notify,onChange}){
  Object.assign(this,{base,user,token,notify,onChange});
  this.items=new Map();
  this.acks=new Map();
  this.lastUpload=0;
  this.online=()=>this.schedule(0);
  globalThis.addEventListener?.('online',this.online);
  this.ready=this.restore().then(()=>{this.changed();this.schedule(0);});
 }
 async restore(){
  if(!this.token)return;
  try{
   await transact('readonly',store=>{
    const cursor=store.openCursor();
    cursor.onsuccess=()=>{
     const c=cursor.result;
     if(!c)return;
     const item=c.value;
     if(item?.user===this.user.id&&item.data instanceof ArrayBuffer&&!this.items.has(item.id))
      this.items.set(item.id,metadata(item));
     c.continue();
    };
   });
  }catch{this.unavailable=true;}
 }
 status(){
  let blocked=0,pending=0,bytes=0,unprotected=0;
  for(const item of this.items.values()){
   if(item.blocked)blocked++;else pending++;
   if(item.volatile)unprotected++;
   bytes+=item.bytes;
  }
  return {pending,blocked,bytes,unprotected,unavailable:this.unavailable};
 }
 changed(){if(!this.stopped)this.onChange?.(this.status());}
 enqueue(item){
  const meta=metadata(item);
  this.items.set(meta.id,meta);
  meta.writing=write(item).catch(()=>{
   // Continue online repair if the storage quota is exhausted.
   meta.volatile=item;
   if(!this.warned){this.warned=true;this.notify('本机备份空间不足，请保持联网并等待同步');}
  }).finally(()=>{this.changed();this.schedule(item.final?0:350);});
  this.changed();
 }
 acknowledge(performance,ack){
  if(!Number.isSafeInteger(ack?.vocal)||!Number.isSafeInteger(ack?.backing))return;
  const prior=this.acks.get(performance);
  this.acks.set(performance,{vocal:Math.max(prior?.vocal||0,ack.vocal),backing:Math.max(prior?.backing||0,ack.backing)});
  this.schedule(0);
 }
 schedule(delay){
  if(this.stopped||!this.token||!this.items.size)return;
  const when=Date.now()+delay;
  if(this.timer&&this.due<=when)return;
  clearTimeout(this.timer);this.due=when;
  this.timer=setTimeout(()=>{this.timer=null;this.drain();},delay);
 }
 // Oldest eligible item per recording, rotating across recordings. A bad
 // upload must not indefinitely block the next performance.
 next(now,force){
  const heads=new Map(),ending=new Set();
  for(const m of this.items.values()){
   if(m.blocked)continue;
   if(m.final)ending.add(m.performance);
   const head=heads.get(m.performance);
   if(!head||m.at<head.at||m.at===head.at&&head.final&&!m.final)heads.set(m.performance,m);
  }
  let delay=Infinity,first;
  for(const m of heads.values()){
   const ack=covered(m,this.acks.get(m.performance));
   const until=Math.max(m.retryAt||0,ack||ending.has(m.performance)?0:m.at+1600,
    ack&&!m.final?0:this.lastUpload+300);
   if(!force&&until>now){delay=Math.min(delay,until-now);continue;}
   if(m.performance!==this.previous)return {item:m};
   first=m;
  }
  return {item:first,delay};
 }
 drain(force=false){
  if(!this.flushing)this.flushing=this.run(force).finally(()=>{this.flushing=null;});
  return this.flushing;
 }
 async run(force){
  await this.ready;
  if(this.stopped||!this.token)return;
  for(let n=0;n<MAX_BATCHES;n++){
   const {item:m,delay}=this.next(Date.now(),force);
   if(!m){if(Number.isFinite(delay))this.schedule(delay);return;}
   this.previous=m.performance;
   try{
    await m.writing;
    if(this.stopped)return;
    const ack=covered(m,this.acks.get(m.performance));
    if(!ack||m.final){
     const item=m.volatile||await read(m.id);
     if(this.stopped)return;
     if(item&&item.user===this.user.id){
      this.lastUpload=Date.now();
      const headers={Authorization:'Bearer '+this.token,'Content-Type':'application/octet-stream'};
      if(Number.isInteger(item.expected)){
       headers['X-Recording-Expected']=String(item.expected);
       headers['X-Recording-Final']=item.final?'1':'0';
       if(Number.isInteger(item.expectedBacking))headers['X-Backing-Expected']=String(item.expectedBacking);
      }
      const url=new URL('api/parties/'+item.party+'/performances/'+item.performance+'/backup',this.base);
      const response=await fetch(url,{method:'POST',headers,body:ack?new ArrayBuffer(0):item.data,signal:AbortSignal.timeout(15000)});
      if([400,403,404,410,413,422].includes(response.status)){
       m.blocked=response.status;
       item.blocked=m.blocked;
       if(!m.volatile)await write(item);
       this.changed();continue;
      }
      if(!response.ok)throw new Error('等待重新连接');
      const result=await response.json();
      if(!result?.ok)throw new Error('未确认收件');
      if(result.durable)this.acknowledge(m.performance,result.durable);
     }else if(item)throw new Error('录音身份已变更');
    }
    if(!m.volatile)await remove(m.id);
    this.items.delete(m.id);
   }catch{
    m.failures=(m.failures||0)+1;
    m.retryAt=Date.now()+Math.min(60000,1000*2**Math.min(m.failures,6));
   }
   this.changed();
  }
  this.schedule(100);
 }
 async retry(){
  await this.ready;
  for(const m of this.items.values()){
   m.blocked=0;m.retryAt=0;m.failures=0;
  }
  this.changed();this.schedule(0);
 }
 stop(){
  this.stopped=true;clearTimeout(this.timer);
  globalThis.removeEventListener?.('online',this.online);
 }
}
