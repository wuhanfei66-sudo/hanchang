import test from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs';import os from 'node:os';import path from 'node:path';
import {alignWithRecovery,lyricQuality,recognitionPlan,repairWindows,mergeAlignment,validateWords,languageFor,alignmentDetail} from '../server/lyric-alignment.mjs';
import {hasUntimedLyrics} from '../client/lyrics.js';
import {saneWordTimes} from '../server/lyric-windows.mjs';
const row=(text,time,coverage=1,end=time===null?null:time+1)=>({text,time,end,coverage,review:coverage<1||time===null,segments:time===null?[]:[{text,start:time,end}]});

test('缺句、缺首字和识别范围均检查，非演唱署名不计入漏句',()=>{
 const rows=[row('作词：甲',null,0),row('你好',1),row('世界',null,0)];assert.equal(lyricQuality(rows).missing,1);assert.equal(hasUntimedLyrics(rows),true);assert.equal(hasUntimedLyrics(rows.slice(0,2)),false);
 const missingStart={...row('春天你好',2,.9),segments:[{text:'春',start:null,end:null},{text:'天你好',start:2,end:4}]};assert.equal(lyricQuality([missingStart]).repair,1);
 assert.equal(validateWords([{word:'错',start:9,end:11},{word:'对',start:1,end:2},{word:'坏',start:-1,end:2}],10).length,1);
 assert.equal(languageFor('你好，世界'),'zh');assert.equal(languageFor('你好 hello'),'');assert.match(alignmentDetail(rows),/1句正在补齐/);
});
test('缺漏补识别使用相邻句的实际边界和参考偏移，不按字数分配整句时间',()=>{
 const rows=[row('你好',null,0),row('第二句',null,0),row('世界',42,1,46)];const windows=repairWindows(rows,{duration:100,words:[{word:'啊',start:15,end:16}],offset:2});assert.equal(windows[0].start,13);assert.equal(windows[0].end,40.4);assert.equal(windows[0].lo,0);assert.equal(windows[0].hi,1);assert(windows.some(w=>w.single));
 const bounded=repairWindows([row('甲',1),row('没识别',null,0),row('乙',120)],{duration:130});assert(bounded.every(w=>w.end-w.start<=48));
});
test('更好的文字命中不能跨过邻句或覆盖手动校正',()=>{
 const base=[row('第一句',1),row('第二句',null,0),row('第三句',8)];assert.equal(mergeAlignment(base,[row('第二句',9)],1).improved,0);assert.equal(mergeAlignment(base,[row('第二句',4)],1).improved,1);
 const manual={...row('第二句',4,.7),manual:true};assert.equal(mergeAlignment([manual],[row('第二句',2)]).rows[0].time,4);
});
function fixture(){const folder=fs.mkdtempSync(path.join(os.tmpdir(),'han-repair-'));const file=path.join(folder,'guide.flac');fs.writeFileSync(file,'synthetic-audio');return {folder,sources:[{name:'vocal',file}],lyrics:'你好\n世界\n再见',duration:15,prepare:async()=>{},onSubmit:()=>{}};}
test('自动补识别缺漏并回写字级时间，完成后重试不产生新请求',async()=>{
 const f=fixture();let calls=0;const checkpoints=[];
 const transcribe=async args=>{calls++;if(calls===1)return {words:[{word:'你好',start:1,end:2},{word:'再见',start:10,end:11}]};assert.equal(args.language,'zh');assert.equal(args.lyrics,'世界');return {words:[{word:'世界',start:1,end:2}]};};
 const match=async data=>data.lyrics.split('\n').map(text=>{const word=data.words.find(w=>w.word===text);return word?row(text,word.start+data.offset,1,word.end+data.offset):row(text,null,0);});
 const result=await alignWithRecovery({...f,transcribe,match,onBest:rows=>checkpoints.push(rows)});assert.equal(result.quality.missing,0);assert.equal(calls,2);assert(result.rows[1].time>2&&result.rows[1].time<10);assert(checkpoints.some(rows=>rows[1].time===null));
 assert((await alignWithRecovery({...f,transcribe,match})).cached);assert.equal(calls,2);
});
test('额度中断保留已获得的时间，剩余句子补上明确标记的估算时间',async()=>{
 const f=fixture();let calls=0;const match=async data=>data.lyrics.split('\n').map((text,i)=>i===0?row(text,1):row(text,null,0));
 const result=await alignWithRecovery({...f,match,transcribe:async()=>{if(++calls>1)throw Error('本场AI调用次数已到上限');return {words:[{word:'你好',start:1,end:2}]};}});
 assert.equal(result.complete,true);assert.equal(result.rows[0].time,1);assert(Number.isFinite(result.rows[1].time));assert(result.rows[1].estimated);assert.match(result.warning,/上限/);
});
test('识别仍不清楚时有限重试，最终所有句子和字都有可用时间',async()=>{
 const f=fixture();let calls=0;const result=await alignWithRecovery({...f,maxRepairs:3,transcribe:async()=>{calls++;return {words:[{word:'啊',start:1,end:2}]};},match:async data=>data.lyrics.split('\n').map(text=>row(text,null,0))});
 assert(calls<=4);assert.equal(result.quality.missing,0);assert.deepEqual(result.rows.map(r=>r.text),['你好','世界','再见']);assert(result.rows.every(r=>Number.isFinite(r.time)&&r.estimated));assert(result.rows.every(r=>r.segments.every(s=>Number.isFinite(s.start)&&Number.isFinite(s.end))));assert.match(alignmentDetail(result.rows),/3句为估算/);
});
test('整首人声没有有效识别结果时自动改用完整原唱',async()=>{
 const f=fixture();const original=path.join(f.folder,'original.wav');fs.writeFileSync(original,'synthetic-original');f.sources.push({name:'original',file:original});let calls=0;
 const result=await alignWithRecovery({...f,transcribe:async args=>{calls++;if(args.folder.includes('vocal'))throw Object.assign(Error('该片段未识别到有效人声'),{code:'SUCCESS_WITH_NO_VALID_FRAGMENT'});return {words:[{word:'你好世界再见',start:1,end:6}]};},match:async()=>['你好','世界','再见'].map((text,i)=>row(text,1+i*2))});assert.equal(calls,2);assert.equal(result.quality.missing,0);
});

test('按人声间隙切割、前后音频重叠、补识别换音轨和边界',()=>{
 const activity={source:'separated-vocal',confidence:.75,intervals:[[2,27],[31,57],[61,85]]};
 const sources=[{name:'vocal'},{name:'original'}],rows=[row('开始唱歌',null,0)];
 const initial=recognitionPlan(rows,{duration:89,sources,activity});
 assert.equal(initial[0].ownEnd,29);
 assert.equal(initial[1].ownStart,29);
 assert(initial[0].end>29&&initial[1].start<29);
 assert(initial.every(clip=>clip.source==='vocal'));
 const missing=[row('第一句',12),row('这一句尚无时间',null,0),row('第三句',42)];
 const second=recognitionPlan(missing,{duration:89,sources,activity,round:2});
 const third=recognitionPlan(missing,{duration:89,sources,activity,round:3});
 assert.equal(second[0].source,'original');
 assert.equal(third[0].source,'vocal');
 assert.notEqual(second[0].start,third[0].start);
});

test('拒绝密集的毫秒级假字，可靠行和手动行保持原位',()=>{
 const small=Array.from({length:12},(_,i)=>({word:'唱',start:103.3+i*.004,end:103.302+i*.004}));
 const good=[{word:'唱',start:140,end:140.4}];
 assert.deepEqual(saneWordTimes([...small,...good]),good);
 const base=[row('一整句被挤进不到一秒',null,0)];
 assert.equal(mergeAlignment(base,[row(base[0].text,103.3,1,103.35)]).improved,0);
});

test('长曲把重叠音频的字放回全曲，只在整组汇总后匹配重复段落',async()=>{
 const f={...fixture(),duration:89};
 const activity={source:'separated-vocal',confidence:.75,intervals:[[2,27],[31,57],[61,85]]};
 let matches=0,decoded=[];
 const result=await alignWithRecovery({...f,getActivity:async()=>activity,
  prepare:async({start,end})=>{decoded={start,end};},
  transcribe:async()=>{
   const good=[{word:'你好',start:5,end:6},{word:'世界',start:30,end:31},{word:'再见',start:73,end:74}];
   return {words:good.filter(w=>w.start>=decoded.start&&w.end<=decoded.end)
    .map(w=>({...w,start:w.start-decoded.start,end:w.end-decoded.start}))};
  },
  match:async({lyrics,words,offset})=>{
   matches++;
   assert.equal(words.length,3);
   return lyrics.split('\n').map((text,i)=>row(text,words[i].start+offset));
  }
 });
 assert.equal(matches,1);
 assert.deepEqual(result.rows.map(r=>r.time),[5,30,73]);
});
