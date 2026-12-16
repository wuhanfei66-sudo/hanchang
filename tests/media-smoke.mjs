import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {WebSocket} from 'ws';
import {OpusDecoder} from 'opus-decoder';
import {pack,unpack} from '../server/audio.mjs';

const base=process.env.TEST_URL||'http://127.0.0.1:3220/';
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
async function api(route,token,body,raw=false){const r=await fetch(new URL('api/'+route,base),{method:body?'POST':'GET',headers:{...(token?{Authorization:'Bearer '+token}:{}),...(body&&!raw?{'Content-Type':'application/json'}:{})},body:body?(raw?body:JSON.stringify(body)):undefined});const d=await r.json();if(!r.ok)throw Error(d.error);return d;}
const a=await api('identity',null,{name:'媒体测试房主'}),s=await api('identity',null,{name:'媒体测试演唱者'}),v=await api('identity',null,{name:'媒体测试观众'});
const p=await api('parties',a.token,{name:'自动媒体验收'});await api('join',s.token,{code:p.code});await api('join',v.token,{code:p.code});
const action=(who,action,data={})=>api(`parties/${p.id}/action`,who.token,{action,...data});
const folder=path.resolve('tests/tmp/media-'+Date.now());fs.mkdirSync(folder,{recursive:true});
const source=path.join(folder,'backing.wav');
assert.equal(spawnSync('ffmpeg',['-nostdin','-y','-v','error','-f','lavfi','-i','sine=frequency=440:sample_rate=48000:duration=12','-ac','2',source]).status,0);
const form=new FormData();form.set('backing',new Blob([fs.readFileSync(source)],{type:'audio/wav'}),'backing.wav');form.set('title','440Hz伴奏与880Hz人声');form.set('lyrics','第一句\n第二句');
const upload=await api(`parties/${p.id}/upload`,s.token,form,true);let state;
for(let i=0;i<60;i++){state=await api(`parties/${p.id}`,s.token);const song=state.songs.find(x=>x.id===upload.id);if(song?.status==='ready')break;if(['failed','needs_key'].includes(song?.status))throw Error(song.detail);await sleep(500);}
assert.equal(state.songs.find(x=>x.id===upload.id)?.status,'ready');
await action(s,'lyrics',{song:upload.id,lines:[{text:'第一句',time:0},{text:'第二句',time:4}]});
await action(s,'queue',{song:upload.id});await action(s,'start');
const singer=new WebSocket(new URL('ws?party='+p.id,base),['han-sing',s.token]);
const audience=new WebSocket(new URL('ws?party='+p.id,base),['han-sing',v.token]);
const opening=Promise.all([singer,audience].map(ws=>new Promise((resolve,reject)=>{ws.once('open',resolve);ws.once('error',reject);})));const decoder=new OpusDecoder({channels:2,sampleRate:48000});await decoder.ready;
const frames=[],errors=[];let totalPackets=0,firstProgrammeAt=0;
audience.on('message',(data,binary)=>{if(binary){const decoded=unpack(data);if(decoded.meta.stream===0){totalPackets++;firstProgrammeAt ||=Date.now();const pcm=decoder.decodeFrame(new Uint8Array(decoded.payload));if(pcm.channelData[0]?.length)frames.push(...pcm.channelData[0]);}}else{const m=JSON.parse(data);if(m.type==='error')errors.push(m.message);}});
singer.on('message',(data,binary)=>{if(!binary){const m=JSON.parse(data);if(m.type==='error')errors.push(m.message);}});
await opening;let perf,summary;
try{
 const response=await action(s,'play');perf=response.state.live;await sleep(Math.max(0,perf.at-Date.now()));
 for(let seq=0;seq<125;seq++){const pcm=Buffer.alloc(1920);for(let i=0;i<960;i++)pcm.writeInt16LE(Math.round(Math.sin(2*Math.PI*880*(seq*960+i)/48000)*3000),i*2);singer.send(pack({kind:'vocal',performance:perf.id,epoch:perf.epoch,seq,pos:seq*.02,at:Date.now(),rate:48000},pcm));await sleep(20);}
 const pausedAt=Date.now();await action(s,'pause');const countAtPause=totalPackets;await sleep(1500);assert(totalPackets>countAtPause+20,'Buffered pre-pause singing must reach audience');assert.equal(errors.length,0,errors.join(';'));
 assert(totalPackets>70,'Audience did not receive real encoded music');
 const block=frames.slice(24000,96000);const energy=frequency=>{let re=0,im=0;for(let i=0;i<block.length;i++){re+=block[i]*Math.cos(2*Math.PI*frequency*i/48000);im+=block[i]*Math.sin(2*Math.PI*frequency*i/48000);}return Math.sqrt(re*re+im*im)/block.length;};const back=energy(440),voice=energy(880);assert(back>.01,'Backing is missing from programme');assert(voice>.01,'Vocal is missing from programme');
 await action(s,'seek',{position:5});await sleep(2100);await action(s,'finish');
 summary=(await api(`parties/${p.id}`,a.token)).performances.find(x=>x.id===perf.id);const m=JSON.parse(summary.manifest);assert(m.packets>=120);assert.equal(m.missing,0);const download=await fetch(new URL(`api/parties/${p.id}/recordings/${perf.id}/vocal-original.flac`,base),{headers:{Authorization:'Bearer '+a.token}});assert(download.ok);const flac=Buffer.from(await download.arrayBuffer());assert.equal(flac.subarray(0,4).toString(),'fLaC');
 const report={ok:true,party:p.id,song:upload.id,performance:perf.id,audiencePackets:totalPackets,backing440:back,vocal880:voice,rawPackets:m.packets,missing:m.missing,firstProgrammeDelayMs:firstProgrammeAt-perf.at,checks:['ordinary WAV uploaded and converted','manual timed lyrics saved','real vocal PCM ingested','libopus encoded and decoded','programme contains backing and vocals','pause drains delayed programme','seek and finish','separate vocal FLAC downloaded'],notTested:['physical microphone','speaker leakage','actual headphone delay','30-person duration']};
 fs.writeFileSync(path.join(folder,'media-report.json'),JSON.stringify(report,null,2));console.log(JSON.stringify(report));
}finally{audience.removeAllListeners('message');singer.close();audience.close();decoder.free();await action(a,'end').catch(()=>{});}
