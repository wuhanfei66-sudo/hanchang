import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {reviewLyricsWithDeepSeek, transcribeDeepSeek} from '../server/deepseek-lyric-review.mjs';

test('DeepSeek confirms the sung sentence using the clip, the audio supplies its boundaries', async t => {
 const folder=fs.mkdtempSync(path.join(os.tmpdir(),'han-deepseek-lyric-'));
 t.after(()=>{
  assert.equal(path.dirname(folder),path.resolve(os.tmpdir()));
  fs.rmSync(folder,{recursive:true,force:true});
 });
 const rows=[{text:'前面一句话',time:1,end:4},{text:'这一句找回声音',time:null},{text:'下一句歌词',time:10,end:12,manual:true}];
 let recorded;
 const plan={rows,targets:[1,2],duration:16,referenceDuration:16,offset:0,sources:[{file:'lead.wav'}],
  activity:{source:'separated-vocal',confidence:.75,intervals:[[1,4],[5,8],[10,12]]},
  folder,key:'synthetic',onProgress:()=>{},
  prepare:async input=>{recorded=input;await fs.promises.writeFile(input.file,Buffer.from('sample'));},
  transcribe:async()=> '这一句找回声音'
 };
 const result=await reviewLyricsWithDeepSeek(plan);
 assert.equal(recorded.source,'lead.wav');
 assert.deepEqual(result.summary,{attempts:1,confirmed:1,localized:1,failures:0});
 assert.equal(result.rows[1].time,5);
 assert.equal(result.rows[1].end,8);
 assert.equal(result.rows[1].estimated,true);
 assert.deepEqual(result.rows[2],rows[2]);
 const unrelated=await reviewLyricsWithDeepSeek({...plan,transcribe:async()=> '完全对不上这段内容'});
 assert.equal(unrelated.rows[1].time,null);
});

test('DeepSeek uses the speech endpoint and reuses the same clip transcript without a second request',async t=>{
 const folder=fs.mkdtempSync(path.join(os.tmpdir(),'han-deepseek-request-'));
 t.after(()=>{
  assert.equal(path.dirname(folder),path.resolve(os.tmpdir()));
  fs.rmSync(folder,{recursive:true,force:true});
 });
 const file=path.join(folder,'reference.wav');
 fs.writeFileSync(file,'sample');
 let requests=0;
 const fetcher=async(url,input)=>{
  requests++;
  assert.equal(url,'https://api.deepseek.com/v1/tools/asr');
  assert.equal(input.headers.Authorization,'Bearer synthetic');
  assert.equal(input.body.get('file').type,'audio/wav');
  return new Response(JSON.stringify({text:'测试句子',duration_ms:1550}));
 };
 assert.equal(await transcribeDeepSeek({file,key:'synthetic',fetcher}),'测试句子');
 assert.equal(await transcribeDeepSeek({file,key:'synthetic',fetcher}),'测试句子');
 assert.equal(requests,1);
});
