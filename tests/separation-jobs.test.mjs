import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {Jobs,writeJob,readJob,fileHash} from '../server/jobs.mjs';

function setup(){
 const parent=path.resolve('tests/tmp');
 fs.mkdirSync(parent,{recursive:true});
 const dir=fs.mkdtempSync(path.join(parent,'uvr-jobs-')),song=randomUUID(),folder=path.join(dir,'songs',song),updates=[];
 fs.mkdirSync(folder,{recursive:true});fs.writeFileSync(path.join(folder,'original.mp3'),'synthetic-source');
 const store={run:(...args)=>updates.push(args)},jobs=new Jobs(store,dir,()=>{});clearInterval(jobs.timer);
 jobs.convert=async(input,out,args=[])=>{if(args.includes('--prepare-original'))fs.writeFileSync(path.join(out,'separation-source.wav'),'synthetic-decoded-wave');return {duration:4,sha256:'test'};};
 return {dir,song,folder,updates,jobs,s:{id:song,party:'party',original:path.join(folder,'original.mp3'),source_mode:'original'}};
}
test('分离服务离线时不把上传原唱发布成伴奏',async()=>{
 const x=setup();try{await assert.rejects(x.jobs.prepareSeparation(x.s,x.folder,[]),/分离服务暂未启动/);assert(fs.existsSync(path.join(x.folder,'separation-source.wav')));assert(!fs.existsSync(path.join(x.folder,'backing.s16')));assert.equal(x.updates.filter(u=>u[0].includes('guide_ready=1')).length,0);}finally{x.jobs.close();}
});
test('队列携带真实解码hash，成功后生成两个分轨并用原唱作歌词参考',async()=>{
 const x=setup(),heartbeat=path.join(x.dir,'uvr-jobs/worker.json');writeJob(heartbeat,{state:'idle',updated:Date.now()});
 try{
  const queued=await x.jobs.prepareSeparation(x.s,x.folder,[]);
  assert.equal(queued.state,'queued');
  assert.equal(queued.song,x.song);
  assert.equal(queued.inputSha256,await fileHash(path.join(x.folder,'separation-source.wav')));
  const meta=await x.jobs.finishSeparation(x.s,x.folder,{...queued,state:'ready'});
  assert.equal(meta.sha256,await fileHash(x.s.original));
  assert.equal(x.updates.filter(u=>u[0].includes('guide_ready=1')).length,1);
  assert.equal(x.updates.find(u=>u[0].includes('guide_ready=1'))[1],path.join(x.folder,'separation-source.wav'));
 }finally{x.jobs.close();}
});
test('关闭房间服务只停止等待，不丢弃独立分离队列',async()=>{
 const x=setup();writeJob(path.join(x.dir,'uvr-jobs/worker.json'),{state:'idle',updated:Date.now()});const queued=await x.jobs.prepareSeparation(x.s,x.folder,[]);x.jobs.close();const count=x.updates.length;assert.equal(await x.jobs.finishSeparation(x.s,x.folder,{...queued,state:'ready'}),null);assert.equal(readJob(path.join(x.dir,'uvr-jobs',x.song+'.json')).state,'queued');assert.equal(x.updates.length,count);
});
