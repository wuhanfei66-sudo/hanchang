const fs=require('node:fs/promises');
const {createWriteStream}=require('node:fs');
const {createHash}=require('node:crypto');
const path=require('node:path');
const {spawn,execFile}=require('node:child_process');
const {promisify}=require('node:util');
const {Readable,Transform}=require('node:stream');
const {pipeline}=require('node:stream/promises');
const execute=promisify(execFile);
const origin='https://47.100.163.186/sing/';
const runtimeFile='HanSing-Separation-Helper-1.1-Windows-x64.zip';
const runtimeDigest='4a04e0b0338431cde6277cc817b7ba32963b795f6a60347999d7ae4c1ba8a7ff';
const runtimeSize=126022709;

function install({ipcMain,window,app,session}){
 let busy=false,child=null,cancellation=null;
 const root=path.join(app.getPath('userData'),'compute');
 const send=(message)=>{if(!window.isDestroyed())window.webContents.send('compute-status',String(message).slice(0,160));};
 function validate(event){
  if(event.sender!==window.webContents||event.senderFrame!==window.webContents.mainFrame||
    !event.senderFrame.url.startsWith(origin))throw Error('分离请求来源无效');
 }
 async function provision(signal){
  const installed=path.join(root,'uvr-1.0'),python=path.join(installed,'runtime','python.exe');
  if(await fs.stat(python).catch(()=>null))return installed;
  await fs.mkdir(root,{recursive:true});
  const work=await fs.mkdtemp(path.join(root,'.download-'));
  try {
   const target=path.join(work,'runtime.zip');
   send('首次使用正在下载分离组件');
   const response=await session.defaultSession.fetch(origin+'api/downloads/'+runtimeFile,
    {redirect:'error',cache:'no-store',signal:AbortSignal.any([signal,AbortSignal.timeout(600000)])});
   if(!response.ok||!response.body)throw Error('分离组件下载失败');
   let size=0;
   const digest=createHash('sha256');
   await pipeline(Readable.fromWeb(response.body),new Transform({
    transform(chunk,encoding,done){size+=chunk.length;digest.update(chunk);
     done(size>runtimeSize?Error('分离组件大小异常'):null,chunk);}
   }),createWriteStream(target,{flags:'wx'}),{signal});
   if(size!==runtimeSize||digest.digest('hex')!==runtimeDigest)throw Error('分离组件校验失败');
   send('正在安装分离组件');
   await execute(path.join(process.env.SystemRoot,'System32','tar.exe'),['-xf',target,'-C',work],
    {windowsHide:true,timeout:180000,signal,maxBuffer:1024*1024});
   const unpacked=path.join(work,'HanSing-Separation-Helper');
   await fs.access(path.join(unpacked,'runtime','python.exe'));
   await fs.rename(unpacked,installed);
   return installed;
  }finally{await fs.rm(work,{recursive:true,force:true}).catch(()=>{});}
 }
 function stop(){
  cancellation?.abort();
  if(child?.stdin.writable)child.stdin.write('stop\n',()=>{});
 }
 ipcMain.handle('compute-separate',async(event,{token,cpu=false}={})=>{
  validate(event);
  if(!/^[A-Za-z0-9_-]{43}$/.test(token||'')||process.platform!=='win32')throw Error('分离请求无效');
  if(busy)throw Error('本机正在处理另一首歌');
  busy=true;
  cancellation=new AbortController();
  try{
   const installed=await provision(cancellation.signal);
   cancellation.signal.throwIfAborted();
   const script=path.join(installed,'han-sing-task.py');
   await fs.copyFile(path.join(__dirname,'compute','helper.py'),script);
   const executable=path.join(installed,'runtime','python.exe');
   await new Promise((resolve,reject)=>{
    child=spawn(executable,['-u',script,'--once'],{cwd:installed,windowsHide:true,stdio:['pipe','pipe','pipe']});
    let pending='',last='';
    child.stdin.on('error',()=>{});
    child.stdout.setEncoding('utf8').on('data',chunk=>{
     pending+=chunk;
     const lines=pending.split('\n');
     pending=lines.pop().slice(-16000);
     for(const line of lines){
      try{const state=JSON.parse(line);last=state.message;send(last);}
      catch{}
     }
    });
    child.stderr.resume();
    child.once('error',reject);
    child.once('close',code=>{
     if(code===0&&!cancellation.signal.aborted)resolve();
     else reject(Error(cancellation.signal.aborted?'已停止本机分离':last||'分离组件运行失败'));
    });
    child.stdin.write(JSON.stringify({taskToken:token,cpu:cpu===true})+'\n');
   });
   return {ok:true};
  }finally{busy=false;child=null;cancellation=null;}
 });
 ipcMain.handle('compute-stop',event=>{validate(event);stop();});
 window.once('closed',stop);
}

module.exports={install};
