import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {Store,id} from '../server/store.mjs';
import {Tape} from '../server/tape.mjs';
import {LivePosition,writeSamples} from '../server/live-position.mjs';
import {covered,RecordingBackups} from '../client/recording-backup.js';
import {masterRevision} from '../server/record-cache.mjs';
import {PitchTracks,songAudioDir} from '../server/pitch.mjs';

function scratch(t){
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'han-candidate-'));
 t.after(()=>fs.rmSync(dir,{force:true,recursive:true,maxRetries:3}));
 return dir;
}

test('only one room server owns recovery, opening a worker preserves in-flight jobs',t=>{
 const dir=scratch(t),main=new Store(dir);
 main.claimRoomServer();
 const user=main.identity('测试房主'),party=main.createParty(user.id,'本地房间'),song=id(),take=id();
 main.run("INSERT INTO songs(id,party,owner,title,status,filename,duration,created) VALUES(?,?,?,'验证','processing','test.wav',20,?)",song,party.id,user.id,Date.now());
 main.run("INSERT INTO performances(id,party,user,song,status,started) VALUES(?,?,?,?,'singing',?)",take,party.id,user.id,song,Date.now());
 const worker=new Store(dir);
 try{
  assert.throws(()=>worker.claimRoomServer(),/重复启动/);
  main.claimRoomServer();
  assert.equal(worker.get("SELECT status FROM songs").status,'processing');
  assert.equal(worker.get("SELECT status FROM performances").status,'singing');
 }finally{main.close();}
 try{
  worker.claimRoomServer();
  assert.equal(worker.get("SELECT status FROM songs").status,'queued');
  assert.equal(worker.get("SELECT status FROM performances").status,'interrupted');
 }finally{worker.close();}
});

test('receipts stop before holes, waiting for both tracks before removing the backup',t=>{
 const tape=new Tape(scratch(t),id()),receipts=[];
 tape.onDurable=counts=>receipts.push(counts);
 const record=(seq,kind='vocal')=>tape.writePacket(kind,{seq,kind,rate:48000},Buffer.alloc(1920,1));
 try{
  record(0);record(2);record(0,'backing');
  assert.deepEqual(receipts,[]);
  tape.flush();
  assert.deepEqual(receipts.at(-1),{vocal:1,backing:1});
  const item={expected:3,expectedBacking:2};
  assert.equal(covered(item,tape.durable),false);
  record(1);tape.flush();
  assert.equal(covered(item,tape.durable),false);
  record(1,'backing');tape.flush();
  assert.equal(covered(item,tape.durable),true);
  assert.equal(covered({expected:4},tape.durable),false);
  assert.equal(covered({},tape.durable),false);
 }finally{tape.close();}
});

test('a blocked recording or one in backoff does not stop other songs',()=>{
 const items=new Map([['a',{at:1,performance:'old',blocked:410}],
  ['b',{at:2,performance:'delayed',retryAt:99999}],
  ['c',{at:3,performance:'current',final:true}]]);
 const q={items,acks:new Map(),lastUpload:0};
 assert.equal(RecordingBackups.prototype.next.call(q,5000).item.performance,'current');
});

test('live capture follows continuous samples even with 1 ms of alternating jitter',()=>{
 const clock=new LivePosition(),blocks=new Map(),decoded={channels:1,values:new Float32Array(960).fill(.25)};
 for(let seq=0;seq<150;seq++)writeSamples(blocks,clock,{seq,kind:'vocal',epoch:1,captureFrame:seq*960,pos:seq/50+(seq%2?.001:-.001)},{position:0},decoded);
 assert.equal(blocks.size,150);
 for(const block of blocks.values())assert.ok(block.every(x=>x===.25));
});

test('lost frames remain holes, seeks and new epochs reset position, legacy uses timestamps',()=>{
 const clock=new LivePosition();
 const at=(seq,pos,epoch=1)=>clock.place({seq,pos,epoch,captureFrame:seq*960},{position:0}).start;
 assert.equal(at(0,0),0);
 assert.equal(at(2,.04),1920);
 assert.equal(at(3,.6),28800);
 assert.equal(at(4,.03,2),1440);
 assert.equal(clock.place({seq:5,pos:.075,epoch:2},{position:0}).start,3600);
});

test('revision reflects timing, alignment and late partner material without watching rendered media',t=>{
 const base=scratch(t),take={id:id(),song:id(),duration:1,ended:100};
 const dir=path.join(base,'recordings',take.id);
 fs.mkdirSync(dir,{recursive:true});
 const states=new Set([masterRevision(base,take)]);
 fs.writeFileSync(path.join(dir,'timing.jsonl'),'{}\n');states.add(masterRevision(base,take));
 fs.writeFileSync(path.join(dir,'alignment-settings.json'),'{"offset":120}');states.add(masterRevision(base,take));
 fs.mkdirSync(path.join(dir,'partner'));
 fs.writeFileSync(path.join(dir,'partner','capture-format.json'),'{}');states.add(masterRevision(base,take));
 fs.writeFileSync(path.join(dir,'finished.mp4'),'derived');states.add(masterRevision(base,take));
 assert.equal(states.size,4);
});

test('a zero-length pitch asset triggers one repair, then a cache hit',async t=>{
 const base=scratch(t),song={id:id(),duration:1},directory=songAudioDir(base,song.id,2);
 let calls=0;
 const pitch=new PitchTracks(base,async(_bin,args)=>{
  const file=args.at(-1);calls++;
  fs.writeFileSync(file,file.endsWith('.s16')?Buffer.alloc(192000):'media');
 });
 await pitch.prepare(song,2);
 const file=path.join(directory,'backing.m4a');
 fs.truncateSync(file);
 await Promise.all([pitch.prepare(song,2),pitch.prepare(song,2)]);
 await pitch.prepare(song,2);
 assert.equal(calls,6);
 assert.equal(fs.statSync(file).size,5);
});
