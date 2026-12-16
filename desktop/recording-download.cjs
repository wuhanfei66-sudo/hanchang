const path=require('node:path');
const fs=require('node:fs');
const fsp=require('node:fs/promises');
const {Readable,Transform}=require('node:stream');
const {pipeline}=require('node:stream/promises');
const {randomUUID}=require('node:crypto');
const ORIGIN='https://47.100.163.186';
function validate({url,token,filename}){
 const u=new URL(url);
 if(u.origin!==ORIGIN||u.username||u.password||u.search||u.hash||!/^\/sing\/api\/recordings\/[a-f0-9-]{36}\/(?:mix\.(?:mp3|flac)|vocal-(?:original\.(?:flac|wav)|aligned\.flac)|backing\.flac|mv-(?:wide|portrait|design-[a-f0-9]{24})\.mp4)$/.test(u.pathname)||!/^[A-Za-z0-9_-]{20,200}$/.test(token)||typeof filename!=='string')throw Error('下载请求无效');
 return path.basename(filename).slice(0,180);
}
function install({ipcMain,window,dialog,session}){
 ipcMain.handle('download-recording',async(event,input)=>{
  if(event.sender!==window.webContents||!event.senderFrame.url.startsWith(ORIGIN+'/sing/'))throw Error('Untrusted recording request');
  const filename=validate(input),destination=await dialog.showSaveDialog(window,{defaultPath:filename});if(destination.canceled)return {canceled:true};
  const temporary=destination.filePath+'.partial-'+randomUUID();
  try{
   const response=await session.defaultSession.fetch(input.url,{headers:{Authorization:'Bearer '+input.token},redirect:'error',cache:'no-store',signal:AbortSignal.timeout(300000)});
   if(!response.ok){let data;try{data=await response.json();}catch{}throw Error(data?.error||'录音保存失败，请稍后重试');}
   let bytes=0;const bound=new Transform({transform(chunk,encoding,done){bytes+=chunk.length;if(bytes>1024**3)return done(Error('录音文件超过1GB限制'));done(null,chunk);}});
   await pipeline(Readable.fromWeb(response.body),bound,fs.createWriteStream(temporary,{flags:'wx'}));if(!bytes)throw Error('录音文件为空');await fsp.rename(temporary,destination.filePath);return {saved:true,bytes};
  }catch(error){await fsp.unlink(temporary).catch(()=>{});throw Error(error.message||'录音保存失败');}
 });
}
module.exports={install,validate};
