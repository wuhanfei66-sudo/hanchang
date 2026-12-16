import {anchorLyrics} from './lyric-anchors.mjs';
import {AUDIO31} from './asr-models.mjs';
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {transcribeQwen,QWEN_MODEL} from './qwen-asr.mjs';

import {ensureLyricTiming,recognitionRows,timingSummary,needsLrcWords,importedLyricDetail} from './lyric-timing.mjs';
import {detectLyricLanguage} from '../shared/lyric-languages.mjs';
import {compressedLine,placeClipWords,recognitionClips,saneWordTimes} from './lyric-windows.mjs';

export const ALIGNMENT_VERSION='lyric-8-anchored';
const finite=Number.isFinite;
const chars=text=>[...String(text).normalize('NFKC')].filter(c=>/[\p{L}\p{N}]/u.test(c));
export const lyricCredit=text=>/^\s*(?:作词|作曲|编曲|词曲|词|曲|制作人|制作|混音|母带|录音|和声|吉他|贝斯|鼓|监制|发行|出品|演唱|原唱|翻唱|词作者|曲作者)\s*[:：/／]/u.test(text);
function coverage(row){if(finite(row.coverage))return row.coverage;const meaningful=(row.segments||[]).filter(s=>chars(s.text).length);return meaningful.length?meaningful.filter(s=>finite(s.start)).length/meaningful.length:finite(row.time)?1:0;}
function firstMissing(row){const first=row.segments?.find(s=>chars(s.text).length);return !!first&&!finite(first.start);}
function bad(row){
 if(lyricCredit(row.text))return false;
 if(needsLrcWords(row)||row.lrcWordAugmented&&row.estimatedCharacters>0)return true;
 if(row.manual)return false;
 const words=(row.segments||[]).filter(s=>chars(s.text).length);
 return !finite(row.time)||row.estimated||compressedLine(row)||!words.length||words.some(s=>!finite(s.start)||!finite(s.end));
}
export function lyricQuality(rows){const sung=rows.filter(r=>!lyricCredit(r.text)),missing=sung.filter(r=>!finite(r.time)).length;return {lines:sung.length,missing,repair:sung.filter(bad).length,review:sung.filter(r=>r.review||!finite(r.time)).length,coverage:sung.length?sung.reduce((n,r)=>n+coverage(r),0)/sung.length:1};}
export function alignmentDetail(rows,{referenceReview=false,interrupted=''}={}){const q=lyricQuality(rows),approx=timingSummary(rows);const summary=rows.some(r=>r.timingSource==='lrc')?importedLyricDetail(rows):q.missing?`${q.missing}句正在补齐`:approx.estimatedLines?`歌词时间已齐，${approx.estimatedLines}句为估算`:approx.estimatedCharacters?'歌词时间已齐，部分字为估算':q.review?`歌词已对齐，${q.review}句可试听微调`:'逐字歌词已就绪';return [summary,referenceReview?'原唱与伴奏版本需核对':'',interrupted].filter(Boolean).join(' · ');}

// Bound each retry by already recognised neighbours; never spread an unknown verse evenly.
export function repairWindows(rows,{duration,words=[],offset=0,maxSeconds=48}={}){
 const groups=[];for(let i=0;i<rows.length;i++){if(!bad(rows[i]))continue;const lo=i;while(i+1<rows.length&&bad(rows[i+1]))i++;groups.push({lo,hi:i});}
 const windows=[];
 const evidence=r=>{if(finite(r.time))return {time:r.time,end:r.end??r.time};const s=(r.segments||[]).filter(s=>finite(s.start));return s.length>=2&&s.at(-1).end-s[0].start<14?{time:s[0].start,end:s.at(-1).end}:null;};
 const candidates=groups.flatMap(g=>[g,...(g.hi>g.lo?Array.from({length:g.hi-g.lo+1},(_,i)=>({lo:g.lo+i,hi:g.lo+i,single:true})):[])]);
 for(const g of candidates){
  const previous=rows.slice(0,g.lo).map(evidence).findLast(Boolean),next=rows.slice(g.hi+1).map(evidence).find(Boolean);
  let start=Math.max(0,(previous?.end??previous?.time??offset)-offset-.5),end=Math.min(duration,(next?.time??duration+offset)-offset+.4);
  if(!previous&&words.length)start=Math.max(start,Math.min(end-1,Math.max(0,words[0].start-2)));
  if(!next&&words.length)end=Math.min(end,Math.max(start+1,words.at(-1).end+2));
  if(end-start<.5)continue;
  if(end-start<6){const centre=(start+end)/2;start=Math.max(0,centre-3);end=Math.min(duration,start+6);start=Math.max(0,end-6);}
  for(let at=start;at<end-.4;at+=maxSeconds-2){const stop=Math.min(end,at+maxSeconds);windows.push({...g,start:Math.round(at*100)/100,end:Math.round(stop*100)/100,priority:rows.slice(g.lo,g.hi+1).filter(r=>!finite(r.time)).length*100+g.hi-g.lo-(g.single?1:0)});if(stop===end)break;}
 }
 return windows.sort((a,b)=>b.priority-a.priority||a.start-b.start);
}
function rowScore(row){return (finite(row.time)?20:0)+100*coverage(row)-(firstMissing(row)?8:0);}
function addLrcWords(line,candidate){
 const segments=candidate.segments||[],words=segments.filter(segment=>chars(segment.text).length);
 // Keep the imported line anchor even when the recognizer returns a good word match.
 if(!words.length||segments.map(s=>s.text).join('')!==line.text||words.some(s=>!finite(s.start)||!finite(s.end)||s.end<s.start||s.timingSource==='estimate'||s.start<line.time-.45||s.end>line.end+.45))return null;
 const clamp=t=>Math.max(line.time,Math.min(line.end,t));
 if(clamp(words.at(-1).end)<=clamp(words[0].start))return null;
 return {...line,lineOnly:false,lrcWordAugmented:true,segments:segments.map(s=>({...s,start:finite(s.start)?clamp(s.start):null,end:finite(s.end)?clamp(s.end):null}))};
}

export function mergeAlignment(base,candidate,lo=0){
 const output=base.map(r=>({...r})),changed=new Set();
 for(let i=0;i<candidate.length;i++){const j=lo+i,before=output[j],after=candidate[i];if(!before||before.text!==after.text||!finite(after.time)||compressedLine(after))continue;
  if(needsLrcWords(before)){
   const enriched=addLrcWords(before,after);
   if(enriched){output[j]=enriched;changed.add(j);}
  }else if(!before.manual&&rowScore(after)>rowScore(before)+.01){output[j]=after;changed.add(j);}
 }
 // A better text match in another refrain is still the wrong timestamp.
 for(let pass=0;pass<2;pass++){let previous=-1;for(let i=0;i<output.length;i++){if(!finite(output[i].time))continue;if(previous>=0&&output[i].time<output[previous].time){const j=changed.has(i)?i:changed.has(previous)?previous:-1;if(j>=0){output[j]=base[j];changed.delete(j);}}if(finite(output[i].time))previous=i;}}
 return {rows:output,improved:changed.size};
}
function read(file){try{return JSON.parse(fs.readFileSync(file,'utf8'));}catch{return null;}}
function save(file,value){const temp=file+'.next';fs.writeFileSync(temp,JSON.stringify(value),{mode:0o600});fs.renameSync(temp,file);}
export function validateWords(words,duration){return (words||[]).filter(w=>typeof w.word==='string'&&finite(w.start)&&finite(w.end)&&w.start>=0&&w.end>w.start&&w.end<=duration+.08).sort((a,b)=>a.start-b.start);}
export function languageFor(lyrics,requested='auto'){return detectLyricLanguage(lyrics,requested);}

export function recognitionPlan(rows,{duration,offset=0,round=1,sources,activity}){
 const pending=rows.map((r,i)=>bad(r)?i:-1).filter(i=>i>=0);if(!pending.length)return [];
 const source=sources[Math.min(round===2?1:0,sources.length-1)];
 const cut=(lo,hi,start,end)=>recognitionClips(start,end,duration,activity,round).map(clip=>({...clip,lo,hi,source:source.name}));
 const hasTiming=rows.some(r=>finite(r.time)&&!r.estimated&&!compressedLine(r));
 if(!hasTiming)return cut(0,rows.length-1,0,duration);
 const trusted=r=>finite(r.time)&&!r.estimated&&!compressedLine(r)&&(r.manual||coverage(r)>=.8);
 const padding=round===3?2.6:.8;
 const plan=[];for(let i=0;i<rows.length;i++){
  if(!bad(rows[i]))continue;const lo=i;while(i+1<rows.length&&bad(rows[i+1]))i++;const hi=i;
  const previous=rows.slice(0,lo).findLast(trusted),next=rows.slice(hi+1).find(trusted);
  let start=Math.max(0,(previous?.end??previous?.time??offset)-offset-padding),end=Math.min(duration,(next?.time??duration+offset)-offset+padding);
  const units=rows.slice(lo,hi+1).reduce((total,row)=>total+chars(row.text).length,0);
  if(end-start<units*.12){
   const before=rows.slice(0,lo).findLast(r=>r.manual&&finite(r.time)),after=rows.slice(hi+1).find(r=>r.manual&&finite(r.time));
   const missing=units*.22-Math.max(0,end-start);
   start=Math.max(0,(before?.end??before?.time??offset)-offset,start-missing/2);
   end=Math.min(duration,(after?.time??duration+offset)-offset,end+missing/2);
  }
  if(end-start<1){start=Math.max(0,start-2);end=Math.min(duration,Math.max(end,start+4));}
  if(end>start)plan.push(...cut(lo,hi,start,end));
 }
 return plan;
}

export async function alignWithRecovery({folder,lyrics,duration,referenceDuration=duration,offset=0,sources,manualRows=[],language:requested='auto',models=[QWEN_MODEL],retry=false,match,prepare,getActivity=async()=>null,reviewSentences,onProgress=()=>{},onBest=()=>{},transcribe=transcribeQwen,signal,key,keys=[],endpoint,onSubmit}){
 const lines=lyrics.split(/\r?\n/).map(s=>s.trim()).filter(Boolean),language=languageFor(lyrics,requested),workspace=path.join(folder,'lyric-v2');fs.mkdirSync(workspace,{recursive:true,mode:0o700});
 if(!sources?.length)throw Error('缺少原唱参考');
 const fingerprints=sources.map(s=>{const stat=fs.statSync(s.file);return {name:s.name,file:path.basename(s.file),size:stat.size,modified:stat.mtimeMs};});
 const anchors=manualRows.filter(r=>r.manual).map(r=>needsLrcWords(r)||r.lrcWordAugmented?{text:r.text,time:r.time,end:r.end,timingSource:'lrc'}:r);
 const schedule=models.slice(0,3).map(m=>m===AUDIO31?m:QWEN_MODEL);
 const identity=createHash('sha256').update(JSON.stringify({version:ALIGNMENT_VERSION,schedule,lyrics,language,duration,referenceDuration,offset,fingerprints,review:!!reviewSentences,manualRows:anchors})).digest('hex');
 const checkpoint=path.join(workspace,'alignment.json'),previous=read(checkpoint),same=previous?.identity===identity;
 if(same&&previous.complete&&!retry){const rows=ensureLyricTiming(previous.rows,duration);onBest(rows);return {...previous,rows,cached:true};}
 const resume=same&&!previous.complete,run=same?(previous.run||0)+(retry&&!resume?1:0):0;
 const oldRows=same?previous.rows||[]:previous?.version?[]:manualRows;
 let rows=lines.map((text,index)=>{
  const manual=manualRows[index],old=oldRows[index];
  if(manual?.manual&&manual.text===text)return {...manual};
  if(old?.text===text&&!compressedLine(old))return recognitionRows([old])[0];
  return {text,time:null,coverage:0,review:true,segments:[]};
 });
 let state=resume?{...previous,rows,complete:false,pending:false}:{identity,version:ALIGNMENT_VERSION,model:schedule[0],policy:'anchored-three-passes',maxPasses:3,rows,run,round:1,roundsCompleted:0,plan:null,next:0,attempts:[],words:[],clipWords:[],complete:false,pending:false};
 let activity=null,activityWarning='';
 try{activity=await getActivity();}catch{activityWarning='人声位置分析暂不可用';}
 const stopped=error=>signal?.aborted||['LYRIC_EDIT_CONFLICT','LYRIC_STOPPED'].includes(error.code);
 const limited=error=>/本场AI调用|本轮.*调用.*上限/.test(error.message);
 const saveProgress=()=>{onBest(rows);state={...state,rows,created:Date.now()};save(checkpoint,state);};
 const mergeClipGroup=async task=>{
  if(!state.clipWords.length)return 0;
  const subset=rows.slice(task.lo,task.hi+1);
  if(subset.every(r=>r.manual&&r.timingSource==='lrc')){
   const anchored=anchorLyrics(subset,state.words,{duration,offset,activity,final:false});
   const improved=anchored.filter((r,i)=>!bad(r)&&bad(subset[i])).length;
   rows.splice(task.lo,subset.length,...anchored);
   state.clipWords=[];
   return improved;
  }
  const context=lines.slice(task.lo,task.hi+1).join('\n');
  const matched=await match({lyrics:context,words:state.clipWords,duration,offset});
  const merged=mergeAlignment(rows,matched,task.lo);
  rows=merged.rows;
  state.clipWords=[];
  return merged.improved;
 };
 const finish=async(warning='')=>{
  if(state.clipWords.length&&state.plan?.[state.next])await mergeClipGroup(state.plan[state.next]);
  rows=anchorLyrics(rows,state.words,{duration,offset,activity});
  const recognized=lyricQuality(rows);
  let reviewSummary;
  if(reviewSentences&&rows.some(r=>!r.manual&&bad(r))){
   const targets=rows.map((row,i)=>!row.manual&&bad(row)?i:-1).filter(i=>i>=0);
   const checked=await reviewSentences({rows,targets,activity,offset,duration,referenceDuration,sources,signal,onProgress});
   rows=checked.rows;
   reviewSummary=checked.summary;
   if(checked.warning)warning=[warning,checked.warning].filter(Boolean).join(' · ');
  }
  warning=[warning,activityWarning].filter(Boolean).join(' · ');
  rows=ensureLyricTiming(rows,duration,{activity,offset});onBest(rows);
  const result={...state,rows,quality:lyricQuality(rows),recognition:recognized,timing:timingSummary(rows),reviewSummary,models:[...new Set(state.attempts.map(a=>a.model))],complete:true,pending:false,warning,created:Date.now()};save(checkpoint,result);return result;
 };
 try{
  while(state.round<=3&&lyricQuality(rows).repair){
   if(signal?.aborted)throw Object.assign(Error('歌词任务已停止'),{code:'LYRIC_STOPPED'});
   if(!state.plan){
    const lrcOnly=rows.every(r=>r.manual&&r.timingSource==='lrc');
    // Preserve full-song context for anchored recordings. One request per
    // pass, avoiding a fresh upload for every short missing interjection.
    if(lrcOnly&&schedule.length>1&&referenceDuration<=600){
     const source=state.round===3?sources.at(-1):sources[0];
     state.plan=[{lo:0,hi:rows.length-1,start:0,end:referenceDuration,ownStart:0,ownEnd:referenceDuration,clip:0,last:true,source:source.name}];
    }else state.plan=recognitionPlan(rows,{duration:referenceDuration,offset,round:state.round,sources,activity});
    state.next=0;saveProgress();
   }
   if(!state.plan.length)break;
   while(state.next<state.plan.length){
    const task=state.plan[state.next],source=sources.find(s=>s.name===task.source)||sources[0],context=lines.slice(task.lo,task.hi+1).join('\n');
    const base=path.join(workspace,`pauses-${run}-round-${state.round}-${task.source}-${task.lo}-${task.hi}-${task.clip}`);fs.mkdirSync(base,{recursive:true,mode:0o700});const file=path.join(base,'reference.wav');
    onProgress(`正在识别歌词 · 第${state.round}/3遍${state.plan.length>1?' · '+(state.next+1)+'/'+state.plan.length+'段':''}`);
    const model=schedule[state.round-1]||QWEN_MODEL;
    const attempt={round:state.round,model,source:task.source,lo:task.lo,hi:task.hi,start:task.start,end:task.end,clip:task.clip};
    try{
     await prepare({source:source.file,file,start:task.start,end:task.end});
     const response=await transcribe({file,folder:base,model,key,keys,endpoint,lyrics:context,language,profile:`${ALIGNMENT_VERSION}-run-${run}-round-${state.round}`,signal,onSubmit,onProgress:message=>onProgress(`第${state.round}/3遍 · ${message}`)});
     const words=validateWords(response.words,task.end-task.start),sane=saneWordTimes(words);
     attempt.rejectedWords=words.length-sane.length;
     const placed=placeClipWords(sane,task).map(w=>({...w,pass:state.round}));if(!placed.length)throw Object.assign(Error('该片段未返回有效时间戳'),{code:'ASR_NO_TIMESTAMPS'});
     state.clipWords.push(...placed);
     state.words.push(...placed);
    }catch(error){
     if(stopped(error)||limited(error))throw error;
     if(error.code==='ASR_PENDING'){state.pending=true;saveProgress();throw error;}
     attempt.code=error.code||'ASR_FAILED';
     if(schedule.length>1&&/Quota|InvalidApiKey|AccessDenied/i.test(attempt.code)){
      state.attempts.push(attempt);
      return await finish('语音服务权限或额度不足，缺失字已标记估算');
     }
    }
    if(task.last)attempt.improved=await mergeClipGroup(task);
    state.attempts.push(attempt);
    state.next++;saveProgress();
   }
   state.roundsCompleted=state.round;state.round++;state.plan=null;state.next=0;saveProgress();
  }
  return await finish();
 }catch(error){
  if(stopped(error)||error.code==='ASR_PENDING')throw error;
  if(!limited(error))throw error;
  return await finish('本场识别调用已到上限，未完成部分已补估算时间');
 }
}
