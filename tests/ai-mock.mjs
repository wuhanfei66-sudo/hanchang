import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {Store,id} from '../server/store.mjs';
import {Jobs} from '../server/jobs.mjs';

const dir=path.resolve('tests/tmp/ai-'+Date.now());fs.mkdirSync(dir,{recursive:true});const store=new Store(dir),owner=store.identity('模拟AI验收'),party=store.createParty(owner.id,'模拟API流程'),song=id(),folder=path.join(dir,'songs',song);fs.mkdirSync(folder,{recursive:true});
const reference=path.join(folder,'reference.wav');assert.equal(spawnSync('ffmpeg',['-nostdin','-y','-v','error','-f','lavfi','-i','sine=frequency=400:duration=8:sample_rate=48000','-ac','2','-f','s16le',path.join(folder,'backing.s16')]).status,0);assert.equal(spawnSync('ffmpeg',['-nostdin','-y','-v','error','-f','s16le','-ar','48000','-ac','2','-i',path.join(folder,'backing.s16'),reference]).status,0);
store.run("INSERT INTO songs(id,party,owner,title,status,reference,lyrics,duration,created) VALUES(?,?,?,?,'ready',?,?,8,?)",song,party.id,owner.id,'纯合成API测试',reference,'第一句\n第二句',Date.now());
store.set('ai:'+party.id,{endpoint:'https://api.openai.com/v1/audio/transcriptions',key:'synthetic-no-network-call',model:'whisper-1',maxCalls:3,referenceOffset:0});
let calls=0,malformed=false;const realFetch=globalThis.fetch;globalThis.fetch=async(url,options)=>{assert.equal(url.hostname,'api.openai.com');assert.equal(options.body.get('response_format'),'verbose_json');assert.equal(options.body.get('timestamp_granularities[]'),'word');calls++;return {ok:true,json:async()=>({words:malformed?[{word:'第一句',start:'invalid',end:2}]:[{word:'第一句',start:1,end:2},{word:'第二句',start:4,end:5}]})};};
const jobs=new Jobs(store,dir,()=>{});
try{await jobs.align(song);let current=store.get('SELECT * FROM songs WHERE id=?',song);assert.equal(JSON.parse(current.timed)[0].time,1);await jobs.align(song);assert.equal(calls,1,'Repeated alignment should use cached result');store.set('ai:'+party.id,{...store.setting('ai:'+party.id),referenceOffset:.5});await jobs.align(song);current=store.get('SELECT * FROM songs WHERE id=?',song);assert.equal(JSON.parse(current.timed)[0].time,1.5);assert.equal(calls,2);malformed=true;store.set('ai:'+party.id,{...store.setting('ai:'+party.id),referenceOffset:1});await jobs.align(song);current=store.get('SELECT * FROM songs WHERE id=?',song);assert.equal(current.status,'ready');assert(current.detail.includes('时间戳'));console.log(JSON.stringify({ok:true,calls,checks:['multipart word timestamps','line mapping','result caching','offset invalidates cache','bad timestamps retain playable backing'],boundary:'Mock API response and synthetic audio; no real API Key or paid request used.'}));}finally{globalThis.fetch=realFetch;jobs.close();store.close();}
