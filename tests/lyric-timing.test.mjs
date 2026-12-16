import test from 'node:test';import assert from 'node:assert/strict';import {ensureLyricTiming,recognitionRows,timingSummary} from '../server/lyric-timing.mjs';
function valid(rows,duration){let last=-1;for(const r of rows){assert(Number.isFinite(r.time)&&r.time>=last&&r.time>=0&&r.time<=duration);last=r.time;assert.equal(r.segments.map(s=>s.text).join(''),r.text);for(const s of r.segments){assert(Number.isFinite(s.start)&&Number.isFinite(s.end));assert(s.start>=0&&s.end>=s.start&&s.end<=duration);}}}
test('开头、中间和结尾缺句都得到有序时间，已知的手动时间保留',()=>{
 const input=[{text:'开头一句',time:null},{text:'已知一句',time:10,end:12,manual:true},{text:'中间一句',time:null},{text:'另一句',time:20,end:22},{text:'末尾一句',time:null}];const rows=ensureLyricTiming(input,30);valid(rows,30);assert.equal(rows[1].time,10);assert.equal(rows[1].manual,true);assert(rows[0].time<10&&rows[2].time>=12&&rows[2].time<20&&rows[4].time>=22);assert.equal(timingSummary(rows).estimatedLines,3);assert.equal(recognitionRows(rows)[0].time,null);
});
test('模型完全失败仍可使用全部歌词，包含日语、韩语和英文',()=>{
 const rows=ensureLyricTiming(['こんにちは世界','함께 노래해요','Hello everyone'].map(text=>({text,time:null})),90);valid(rows,90);assert(rows.every(r=>r.estimated&&r.review));assert.equal(rows[0].time,0);assert(rows[2].time>rows[1].time);
});
test('缺字补齐有来源标记，真实的字时间不改变，反复完成不漂移',()=>{
 const input=[{text:'你，好呀',time:1,end:5,segments:[{text:'你',start:1,end:2},{text:'，',start:null,end:null},{text:'好',start:3,end:4},{text:'呀',start:null,end:null}]}];const rows=ensureLyricTiming(input,8);valid(rows,8);assert.equal(rows[0].segments[2].start,3);assert.equal(rows[0].segments[1].start,2);assert.equal(rows[0].segments[3].end,5);assert.deepEqual(ensureLyricTiming(rows,8),rows);assert.equal(timingSummary(rows).estimatedCharacters,1);assert.equal(recognitionRows(rows)[0].segments[1].start,null);
});
test('损坏的旧时间和零空间边界仍保持范围合法',()=>{
 const rows=ensureLyricTiming([{text:'甲',time:0,end:2},{text:'乙',time:null},{text:'丙',time:0},{text:'丁',time:999},{text:'戊',time:-1}],2);valid(rows,2);assert.throws(()=>ensureLyricTiming([{text:'甲',time:null}],0),/处理完成/);
});
test('相邻真实音节重叠时，补入的标点时间仍保持顺序',()=>{
 const rows=ensureLyricTiming([{text:'你，好',time:1,end:4,segments:[{text:'你',start:1,end:3},{text:'，',start:null,end:null},{text:'好',start:2,end:4}]}],8);valid(rows,8);assert(rows[0].segments[1].start<=rows[0].segments[2].start);assert.equal(rows[0].segments[0].end,3);
});
test('分离人声证据避开前奏间奏尾奏，跨长间奏的两句分别落在人声区间',()=>{
 const rows=ensureLyricTiming([{text:'你好',time:null},{text:'世界',time:null}],60,{activity:{source:'separated-vocal',confidence:.8,intervals:[[10,14],[35,39]]}});valid(rows,60);assert.equal(rows[0].time,10);assert.equal(rows[0].end,14);assert.equal(rows[1].time,35);assert.equal(rows[1].end,39);assert(rows.every(r=>r.estimateMethod==='vocal-activity'));assert.deepEqual(ensureLyricTiming(rows,60),rows);
});
test('很长的片头片尾采用已知唱速，不让一句歌词覆盖几十秒无声区',()=>{
 const rows=ensureLyricTiming([{text:'你好',time:null},{text:'已知',time:30,end:32},{text:'再见',time:null}],90);valid(rows,90);assert.equal(rows[0].time,28);assert.equal(rows[2].time,32);assert.equal(rows[2].end,34);
});
test('缺句内部零散识别到的真字时间约束估算，安静人声没有被能量阈值抹掉',()=>{
 const input=[{text:'春天好',time:null,segments:[{text:'春',start:null,end:null},{text:'天',start:15,end:16},{text:'好',start:null,end:null}]},{text:'下一句',time:30,end:32,manual:true}];
 const rows=ensureLyricTiming(input,40,{activity:{source:'separated-vocal',confidence:.8,intervals:[[18,21]]}});valid(rows,40);assert.equal(rows[0].segments[1].start,15);assert.equal(rows[0].segments[1].end,16);assert(rows[0].time<=15);assert.equal(rows[1].time,30);
});
test('只有下一句作锚点也保留遗漏段中的真实字时间',()=>{
 const rows=ensureLyricTiming([{text:'春天好',time:null,segments:[{text:'春',start:null,end:null},{text:'天',start:15,end:16},{text:'好',start:null,end:null}]},{text:'下一句',time:30,end:32}],40);valid(rows,40);assert.equal(rows[0].segments[1].start,15);assert.equal(rows[0].segments[1].end,16);
});
test('普通原唱伴奏能量不会被误当成人声区间',()=>{
 const input=[{text:'你好',time:null},{text:'下一句',time:30,end:32}];const rows=ensureLyricTiming(input,60,{activity:{source:'reference-energy',confidence:.8,intervals:[[0,2],[50,60]]}});assert(rows[0].time>20);assert.notEqual(rows[0].estimateMethod,'vocal-activity');
});
