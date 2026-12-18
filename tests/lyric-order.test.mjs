import test from 'node:test';
import assert from 'node:assert/strict';
import {createLyricLookup,searchTerms,titleBeforeArtist} from '../server/lyric-lookup.mjs';
test('只凭本地相符标签纠正歌名在前的上传，歌手在前或信息冲突时保持原顺序',()=>{
 const title='西湖短歌 - 试唱甲',artist='';
 assert(titleBeforeArtist(title,artist,{title:'西湖短歌'}));
 assert(titleBeforeArtist(title,artist,{artist:'试唱甲'}));
 assert(!titleBeforeArtist(title,artist,{title:'试唱甲',artist:'西湖短歌'}));
 assert(!titleBeforeArtist(title,artist,{title:'试唱甲',artist:'试唱甲'}));
 assert(!titleBeforeArtist(title,artist,{}));
 assert(!titleBeforeArtist(title,'已填写',{artist:'试唱甲'}));
 assert.deepEqual(searchTerms({title,artist,titleFirst:true}),{track:'西湖短歌',artist:'试唱甲'});
 assert.deepEqual(searchTerms({title:'试唱甲 - 片段',artist:''}),{artist:'试唱甲',track:'片段'});
 assert.deepEqual(searchTerms({title:'片段 - 后篇 - 试唱乙',titleFirst:true}),{track:'片段 - 后篇',artist:'试唱乙'});
 assert(!searchTerms({title:'C:\\记录 - 试唱乙',titleFirst:true}));
});
test('联网匹配只组装原有歌名歌手，时长偏差、其他歌手、只有伴奏都不采用',async t=>{
 const before=process.env.HAN_LYRICS_LOOKUP;
 process.env.HAN_LYRICS_LOOKUP='1';
 t.after(()=>{if(before==null)delete process.env.HAN_LYRICS_LOOKUP;else process.env.HAN_LYRICS_LOOKUP=before});
 const args={title:'西湖短歌 - 演示歌手',artist:'',titleFirst:true,duration:206};
 const hit={trackName:'西湖短歌',artistName:'演示歌手',duration:205.7,syncedLyrics:'[00:01.10]甲\n[00:08.11]乙'};
 const run=async records=>{
  let calls=0;
  const lookup=createLyricLookup({request:async(url,options)=>{
   calls++;assert.deepEqual([...url.searchParams],[['track_name','西湖短歌'],['artist_name','演示歌手']]);
   assert.equal(options.body,undefined);
   return new Response(JSON.stringify(records));
  }});
  const data=await lookup(args);assert.equal(calls,1);return data;
 };
 assert.equal(await run([{...hit,duration:210},{...hit,artistName:'其他'},{...hit,instrumental:true}]),null);
 const reply=await run([hit]);assert.equal(reply.timed.length,2);assert(reply.detail.includes('LRCLIB'));
});
