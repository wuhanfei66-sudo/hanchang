import test from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs';import os from 'node:os';import path from 'node:path';
import {PRIMARY_ASR,ASR_MODELS,AUDIO31} from '../server/asr-models.mjs';import {asrPayload,transcribeQwen} from '../server/qwen-asr.mjs';import {alignWithRecovery} from '../server/lyric-alignment.mjs';
function fixture(lyrics='你好\n世界'){const folder=fs.mkdtempSync(path.join(os.tmpdir(),'han-three-')),file=path.join(folder,'guide.wav');fs.writeFileSync(file,'synthetic');return {folder,lyrics,duration:30,sources:[{name:'vocal',file}],prepare:async()=>{},match:async({lyrics})=>lyrics.split('\n').map(text=>({text,time:null,segments:[]}))};}
test('千问3保留逐字参数，Audio 3.1 单独按新版接口发送歌词上下文',()=>{
 assert.deepEqual(Object.keys(ASR_MODELS).sort(),[PRIMARY_ASR,AUDIO31].sort());
 const newer=asrPayload(AUDIO31,'oss://x','字'.repeat(700),'zh');
 assert.deepEqual(newer.input.file_urls,['oss://x']);
 assert(newer.input.context[0].content[0].text.length<400);
 assert.equal(newer.parameters.language_hints[0],'zh');
 const p=asrPayload(PRIMARY_ASR,'oss://x','你好','ja');assert.equal(p.parameters.enable_words,true);assert.equal(p.parameters.language,'ja');assert.equal(p.input.file_url,'oss://x');assert.equal(asrPayload(PRIMARY_ASR,'oss://x','','nl').parameters.language,undefined);assert.throws(()=>asrPayload('fun-asr','oss://x'),/未支持/);
});
test('整首失败恰好尝试三遍，只调用原模型，然后才估算',async()=>{
 const f=fixture(),seen=[],snapshots=[];const result=await alignWithRecovery({...f,onBest:rows=>snapshots.push(structuredClone(rows)),transcribe:async args=>{seen.push({model:args.model,profile:args.profile});throw Object.assign(Error('temporary'),{status:503});}});
 assert.equal(seen.length,3);assert(seen.every(a=>a.model===PRIMARY_ASR));assert.equal(new Set(seen.map(a=>a.profile)).size,3);assert.equal(result.roundsCompleted,3);assert(result.rows.every(r=>r.estimated&&Number.isFinite(r.time)));assert(snapshots.slice(0,-1).every(rows=>rows.every(r=>!r.estimated)));assert.equal(result.maxPasses,3);
});
test('识别完整即停止，不为了低置信度或免费额度状态额外调用',async()=>{
 const f=fixture('你好');let count=0;const result=await alignWithRecovery({...f,routerState:{models:{[PRIMARY_ASR]:{exhausted:true}}},transcribe:async()=>{count++;return {words:[{word:'你好',start:1,end:3}]};},match:async()=>[{text:'你好',time:1,end:3,coverage:.5,review:true,segments:[{text:'你',start:1,end:2},{text:'好',start:2,end:3}]}]});assert.equal(count,1);assert.equal(result.rows[0].time,1);assert(!result.rows[0].estimated);
});
test('额度错误不切模型、不永久标记耗尽；下一次手动重识别仍可调用原模型',async()=>{
 const f=fixture('你好'),models=[];let failing=true;const args={...f,transcribe:async a=>{models.push(a.model);if(failing)throw Object.assign(Error('quota'),{code:'AllocationQuota.FreeTierOnly',status:403});return {words:[{word:'你好',start:2,end:4}]};},match:async()=>[{text:'你好',time:2,end:4,segments:[{text:'你',start:2,end:3},{text:'好',start:3,end:4}]}]};
 const failed=await alignWithRecovery(args);assert.equal(failed.attempts.length,3);failing=false;const recovered=await alignWithRecovery({...args,retry:true,manualRows:failed.rows});assert.equal(models.length,4);assert(models.every(m=>m===PRIMARY_ASR));assert.equal(recovered.rows[0].time,2);assert(!recovered.rows[0].estimated);
});
test('仅缺失的句子进入第二三遍，第三遍结果仍可替代估算，手动时间不变',async()=>{
 const f=fixture('甲\n乙\n丙'),seen=[];const result=await alignWithRecovery({...f,manualRows:[{text:'甲',time:1,end:2,manual:true,segments:[{text:'甲',start:1,end:2}]},{text:'乙',time:null,segments:[]},{text:'丙',time:12,end:13,segments:[{text:'丙',start:12,end:13}]}],transcribe:async a=>{seen.push(a.lyrics);return {words:[{word:seen.length===3?'乙':'错',start:2,end:3}]};},match:async({words,offset})=>[{text:'乙',time:words[0].word==='乙'?offset+2:null,end:words[0].word==='乙'?offset+3:null,segments:words[0].word==='乙'?[{text:'乙',start:offset+2,end:offset+3}]:[]}]});
 assert.deepEqual(seen,['乙','乙','乙']);assert.equal(result.rows[0].time,1);assert.equal(result.rows[2].time,12);assert(!result.rows[1].estimated);assert.equal(result.roundsCompleted,3);
});
test('排队中的任务保留当前遍次，恢复查询不消耗新的一遍',async()=>{
 const f=fixture('你好');let pending=true,count=0,profiles=[];const args={...f,transcribe:async a=>{count++;profiles.push(a.profile);if(pending)throw Object.assign(Error('still running'),{code:'ASR_PENDING'});return {words:[{word:'你好',start:2,end:4}]};},match:async()=>[{text:'你好',time:2,end:4,segments:[{text:'你',start:2,end:3},{text:'好',start:3,end:4}]}]};
 await assert.rejects(alignWithRecovery(args),e=>e.code==='ASR_PENDING');pending=false;const result=await alignWithRecovery(args);assert.equal(count,2);assert.equal(profiles[0],profiles[1]);assert.equal(result.attempts.length,1);assert.equal(result.roundsCompleted,1);
});
test('任务取消不会估算或继续调用',async()=>{
 const f=fixture(),abort=new AbortController();abort.abort();let calls=0;await assert.rejects(alignWithRecovery({...f,signal:abort.signal,transcribe:async()=>{calls++;}}));assert.equal(calls,0);
});
