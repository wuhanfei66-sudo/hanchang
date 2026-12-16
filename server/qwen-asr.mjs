import fs from 'node:fs';
import path from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {ASR_MODELS,PRIMARY_ASR} from './asr-models.mjs';
export const QWEN_MODEL=PRIMARY_ASR;
export function asrPayload(model,url,lyrics='',language=''){
 const spec=ASR_MODELS[model];if(!spec)throw Error('未支持的语音识别模型');const hint=language==='yue'?'zh':spec.languages.includes(language)?language:'';
 if(spec.protocol==='audio31'){
  const text=[...lyrics.trim()].slice(0,368).join('');
  return {model,input:{file_urls:[url],...(text?{context:[
   {role:'user',content:[{type:'input_text',text}]},
   {role:'assistant',content:[{type:'text',text:'已收到歌词参考。'}]}
  ]}:{})},parameters:{channel_id:[0],keep_dialect:true,...(hint?{language_hints:[hint]}:{})}};
 }
 return {model,input:{file_url:url},parameters:{channel_id:[0],enable_itn:false,enable_words:true,...(hint?{language:hint}:{}),...(lyrics?{corpus:{text:lyrics.slice(0,6000)}}:{})}};
}
function cloudURL(url,upgrade=false){const u=new URL(url);if(upgrade&&u.protocol==='http:')u.protocol='https:';if(u.protocol!=='https:'||u.username||u.password||u.port||!(/(^|\.)(aliyuncs\.com|aliyuncs\.com\.cn)$/.test(u.hostname)))throw Error('音频服务返回了无效地址');return u;}
export function qwenBaseURL(endpoint){const u=cloudURL(endpoint);if(!(/^(dashscope(?:-intl)?\.aliyuncs\.com|[a-z0-9-]+\.(cn-beijing|ap-southeast-1)\.maas\.aliyuncs\.com)$/.test(u.hostname))||u.pathname.replace(/\/$/,'')!=='/api/v1'||u.search||u.hash)throw Error('Qwen接口请使用阿里云官方API地址');return u.href.replace(/\/$/,'');}
function read(file){try{return JSON.parse(fs.readFileSync(file,'utf8'));}catch{return {};}}
function save(file,value){const tmp=file+'.next';fs.writeFileSync(tmp,JSON.stringify(value),{mode:0o600});fs.renameSync(tmp,file);}
export function qwenWords(data){
 const words=[];for(const transcript of data.transcripts||[]){if(transcript.channel_id!==undefined&&transcript.channel_id!==0)continue;for(const sentence of transcript.sentences||[])for(const w of sentence.words||[]){if(typeof w.text==='string'&&Number.isFinite(w.begin_time)&&Number.isFinite(w.end_time)&&w.begin_time>=0&&w.end_time>w.begin_time&&w.end_time<=1800000)words.push({word:w.text,start:w.begin_time/1000,end:w.end_time/1000});}}
 words.sort((a,b)=>a.start-b.start);if(!words.length)throw Error('语音服务未返回字级时间戳，请检查 enable_words 和音频内容');return words;
}
export async function transcribeQwen({file,folder,key,keys=[],model=QWEN_MODEL,endpoint='https://dashscope.aliyuncs.com/api/v1',lyrics='',language='',profile='lyrics-v2',onSubmit=()=>{},onProgress=()=>{},signal,fetcher=fetch,pause=ms=>new Promise(r=>setTimeout(r,ms))}){
 if(!ASR_MODELS[model])throw Error('未支持的语音识别模型');
 const api=qwenBaseURL(endpoint);if(language&&!/^[a-z]{2,3}$/.test(language))throw Error('语音识别语言无效');
 const suffix=path.extname(file).toLowerCase(),format=({'.wav':['wav','audio/wav'],'.flac':['flac','audio/flac'],'.mp3':['mp3','audio/mpeg']})[suffix];if(!format)throw Error('语音识别音频格式无效');
 fs.mkdirSync(folder,{recursive:true,mode:0o700});
 const sha=createHash('sha256').update(fs.readFileSync(file)).update(JSON.stringify({model,lyrics:lyrics.slice(0,6000),language,profile})).digest('hex'),cacheFile=path.join(folder,'qwen-words.json'),cache=read(cacheFile);
 if(cache.sha===sha&&cache.words?.length)return {words:cache.words,cached:true,model};
 const taskFile=path.join(folder,'qwen-task.json');let task=read(taskFile);
 const fingerprint=value=>createHash('sha256').update(value||'').digest('hex').slice(0,16),pool=[...new Set([key,...keys].filter(Boolean))];
 if(task.sha===sha&&task.keyFingerprint){const prior=pool.find(value=>fingerprint(value)===task.keyFingerprint);if(prior)key=prior;}
 if(task.sha===sha&&task.status==='FAILED'&&task.failureCode==='SUCCESS_WITH_NO_VALID_FRAGMENT')throw Object.assign(new Error('该片段未识别到有效人声'),{code:task.failureCode});
 async function request(url,options={},auth=true){
  if(signal?.aborted)throw Error('歌词任务已停止');const candidates=auth?[...new Set([key,...pool].filter(Boolean))]:[null];
  for(let i=0;i<candidates.length;i++){
   const credential=candidates[i],r=await fetcher(cloudURL(url,!auth),{...options,headers:{...(auth?{Authorization:'Bearer '+credential}:{}),...options.headers},redirect:'error',signal:signal?AbortSignal.any([signal,AbortSignal.timeout(60000)]):AbortSignal.timeout(60000)});
   if(r.ok){if(auth)key=credential;return r.json();}let code='';try{const v=await r.json();code=/^[A-Za-z0-9_.-]{1,80}$/.test(v.code||'')?v.code:'';}catch{}
   if(auth&&[401,403].includes(r.status)&&!/FreeTierOnly|FreeQuotaExhausted/.test(code)&&i+1<candidates.length)continue;
   throw Object.assign(new Error(`阿里云语音服务请求失败（${r.status}${code?' / '+code:''}）`),{code,status:r.status,model});
  }
  throw Error('未配置可用的识别凭据');
 }
 if(task.sha!==sha||!task.id||task.status==='FAILED'){
  onProgress('正在上传原唱人声');const policy=(await request(api+'/uploads?action=getPolicy&model='+encodeURIComponent(model))).data;if(!policy?.policy)throw Error('未取得音频上传凭证');
  const object=policy.upload_dir+'/'+randomUUID()+'.'+format[0],form=new FormData();for(const [field,value]of Object.entries({OSSAccessKeyId:policy.oss_access_key_id,Signature:policy.signature,policy:policy.policy,'x-oss-object-acl':policy.x_oss_object_acl,'x-oss-forbid-overwrite':policy.x_oss_forbid_overwrite,key:object,success_action_status:'200'}))form.set(field,String(value));form.set('file',new Blob([fs.readFileSync(file)],{type:format[1]}),'reference.'+format[0]);
  const upload=await fetcher(cloudURL(policy.upload_host),{method:'POST',body:form,redirect:'error',signal:signal?AbortSignal.any([signal,AbortSignal.timeout(120000)]):AbortSignal.timeout(120000)});if(!upload.ok)throw Error('原唱人声上传失败，请重试');
  onSubmit({model});onProgress('正在请求字级时间戳');const response=await request(api+'/services/audio/asr/transcription',{method:'POST',headers:{'Content-Type':'application/json','X-DashScope-Async':'enable','X-DashScope-OssResourceResolve':'enable'},body:JSON.stringify(asrPayload(model,'oss://'+object,lyrics,language))});
  if(!/^[\w-]{8,100}$/.test(response.output?.task_id||''))throw Object.assign(Error('语音服务未返回任务编号'),{code:response.code||'ASR_TASK_MISSING',model});task={sha,model,keyFingerprint:fingerprint(key),id:response.output.task_id,status:response.output.task_status,created:Date.now()};save(taskFile,task);
 }
 const deadline=Date.now()+15*60*1000;
 while(Date.now()<deadline){const response=await request(api+'/tasks/'+task.id),output=response.output||{};task.status=output.task_status;save(taskFile,task);
  const subtask=output.results?.[0];if(task.status==='FAILED'||subtask?.subtask_status==='FAILED'){
   const rawCode=output.code||subtask?.code||'',code=/^[A-Za-z0-9_.-]{1,100}$/.test(rawCode)?rawCode:'';task.failureCode=code;task.status='FAILED';save(taskFile,task);
   throw Object.assign(new Error(code==='SUCCESS_WITH_NO_VALID_FRAGMENT'?'该片段未识别到有效人声':'阿里云转写任务失败'+(code?'（'+code+'）':'')),{code:code||'ASR_FAILED',model});
  }
  if(task.status==='SUCCEEDED'){const url=output.result?.transcription_url||output.results?.[0]?.transcription_url;if(!url)throw Error('转写完成但缺少时间戳结果');const data=await request(url,{},false),words=qwenWords(data);save(path.join(folder,'alignment-source.json'),data);save(cacheFile,{sha,model,words,usage:response.usage||{},created:Date.now()});return {words,cached:false,model,usage:response.usage||{}};}
  if(!['PENDING','RUNNING'].includes(task.status))throw Error('转写任务状态异常，请稍后重试');onProgress(task.status==='PENDING'?'字级时间戳排队中':'正在识别歌词时间戳');await pause(2000);
 }
 throw Object.assign(Error('歌词时间戳仍在处理中，稍后重试会继续查询原任务'),{code:'ASR_PENDING',model});
}
