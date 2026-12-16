import test from 'node:test';
import assert from 'node:assert/strict';
import {parseLrc} from '../shared/lrc.mjs';
import {anchorLyrics,lyricEvidence} from '../server/lyric-anchors.mjs';
import {finishImportedLyrics} from '../server/lyric-timing.mjs';
test('制作信息不参与歌词，重叠与重复副歌限定到自己的时间段',()=>{
 const lrc='{"t":0,"c":[{"tx":"和声编写：人名"}]}\n[00:01]琵琶：乐手\n[00:05][00:12]啊，你好\n[00:17]再见';
 const base=finishImportedLyrics(parseLrc(lrc),20);
 const words=[{word:'你好',start:12.3,end:12.9},{word:'啊',start:5.2,end:5.6},{word:'不匹配',start:16.3,end:16.8}];
 const enriched=anchorLyrics(base,words,{duration:20});
 assert.deepEqual(enriched.map(r=>r.time),[5,12,17]);
 assert.deepEqual(enriched.map(r=>r.segments.map(s=>s.text).join('')),base.map(r=>r.text));
 assert.deepEqual(lyricEvidence(enriched),{lines:3,timed:3,characters:8,asr:1,word:2,estimate:5,manual:0,missing:0,fullLines:0});
 assert.equal(enriched[0].segments[0].start,5.2);
 assert.equal(enriched[1].segments[2].start,12.3);
});
test('补识别保留原有逐字、手调及可信命中，人声间歇不均摊，时间不得倒退',()=>{
 const rows=finishImportedLyrics(parseLrc('[00:01]甲<00:02>乙\n[00:04]丙丁戊己\n[00:20]庚'),27);
 rows[2]={text:'庚',time:20,end:20.8,manual:true,segments:[{text:'庚',start:20,end:20.8}]};
 const opts={duration:27,activity:{source:'separated-vocal',confidence:.8,intervals:[[4,4.7],[6,7]]}};
 const a=anchorLyrics(rows,[{word:'丙',start:4.1,end:4.3}],opts);
 const b=anchorLyrics(a,[{word:'己',start:6.8,end:7}],opts);
 assert.deepEqual(b[0],rows[0]);assert.deepEqual(b[2],rows[2]);
 assert.equal(b[1].segments[0].start,4.1);assert.equal(b[1].segments[3].start,6.8);
 assert(b[1].segments.every((s,i,list)=>s.end>s.start&&s.start>=(list[i-1]?.end??4)&&s.end<=7));
 assert(b[1].segments.every(s=>s.start<4.7||s.start>=6));
});
test('乱序或过密的模型输出不能造成倒序、负时长和越界',()=>{
 const rows=finishImportedLyrics(parseLrc('[00:00]人人人来\n[00:01]你回来'),2);
 for(let i=0;i<90;i++){
  const words=Array.from({length:28},(_,j)=>({word:[...'人你回来'][j%4],start:(i*j%199)/100,end:(i*j%199)/100+.092}));
  const out=anchorLyrics(rows,words,{duration:2});
  for(const row of out)for(const [j,s] of row.segments.entries()){
   assert(s.start>=(row.segments[j-1]?.end??row.time)-1e-8&&s.end>s.start&&s.end<=row.end+.000001);
  }
 }
});
