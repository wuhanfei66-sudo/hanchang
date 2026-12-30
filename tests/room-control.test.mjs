import test from 'node:test';
import assert from 'node:assert/strict';
import {closeChatMic,handleTalk,receiveTalk,currentTalkPacket,setVoiceLevel,voiceSnapshot} from '../server/voice.mjs';
import {renderVoice,VoiceMix} from '../server/voice-mix.mjs';

function fakeRoom(){
 const out=[];
 const client={user:{id:'m'}};
 const room={party:'room',talkers:new Map(),talkStreams:new Map(),talkSeq:new Map(),nextStream:1,
  store:{membership(){return {role:'audience',muted:false}},active(){}},
  encoder:{ready:true,write(stream,b,m){out.push({stream,b,m});return true;}}};
 const enable=(leaseId,continuous=true,more={})=>handleTalk(room,client,{enabled:true,continuous,leaseId,...more});
 const input=(leaseId,amp=.25)=>receiveTalk(room,'m',{leaseId,rate:48000,format:'f32le',kind:'talk'},Buffer.from(new Float32Array(960).fill(amp).buffer),client);
 return {room,client,out,enable,input};
}
test('强制闭麦使原续期与排队语音失效，不阻止下一次按住说话或重新开麦',()=>{
 const {room,client,out,enable,input}=fakeRoom();
 assert(enable(1).enabled);input(1);assert(currentTalkPacket(room,out[0].m));
 closeChatMic(room,'m',(who,ack)=>{assert.equal(who,client);assert.equal(ack.leaseId,1);assert.equal(ack.seated,false)});
 assert(!currentTalkPacket(room,out[0].m));assert(!enable(1).enabled);
 assert.equal(voiceSnapshot(room).seats.length,0);
 input(1);assert.equal(out.length,1);
 assert(enable(2,false).enabled);input(2);assert.equal(out.length,2);
 assert(!enable(1).enabled);assert.equal(room.talkers.get('m').leaseId,2);
 assert(enable(3).enabled);input(3);assert.equal(out.length,3);
 assert(!room.store.membership().muted);
});
test('单人音量在发往听众前一次缩放，不改变原声道、其他人或预录音',()=>{
 const {room,enable,input,out}=fakeRoom();
 setVoiceLevel(room,'m',50);enable(1);input(1);
 assert.equal(out[0].b.readFloatLE(),.125);
 setVoiceLevel(room,'m',200);input(1);
 assert.equal(out[1].b.readFloatLE(959*4),.5);
 enable(2,true,{clip:true});input(2);assert.equal(out[2].b.readFloatLE(),.25);
 assert.throws(()=>setVoiceLevel(room,'m',201));
 assert.throws(()=>setVoiceLevel(room,'m',NaN));
});
test('四人混音保留个人音量并排除本人，撤回发言后不传旧混音',()=>{
 const {room,client,enable,input}=fakeRoom();
 const mixer=room.voiceMix=new VoiceMix(room),block=new Map();
 mixer.push=(user,seat,values)=>{block.set(user,{seat,values});return true};
 let buses;room.encoder.writeGroup=list=>{buses=list;return true};
 setVoiceLevel(room,'m',50);enable(1);input(1);
 for(const id of ['b','c','d']){
  const c={user:{id}};
  handleTalk(room,c,{enabled:true,continuous:true,leaseId:1});
  receiveTalk(room,id,{leaseId:1,rate:48000,format:'f32le',kind:'talk'},Buffer.from(new Float32Array(960).fill(.125).buffer),c);
 }
 mixer.combine(block,Date.now());
 assert.equal(buses.length,5);assert.equal(buses[0].pcm.readFloatLE(),.5);
 assert.equal(buses[1].pcm.readFloatLE(),.375);assert(currentTalkPacket(room,buses[0].meta));
 closeChatMic(room,client.user.id,()=>{});assert(!currentTalkPacket(room,buses[0].meta));
});
