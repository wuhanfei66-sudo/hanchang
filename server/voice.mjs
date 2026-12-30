import {check} from './store.mjs';
import {VoiceMix,voiceRoute} from './voice-mix.mjs';
import {decodeInput} from './pcm.mjs';

// Voice never enters the programme mixer, performance tape or backup path.
// The stream number survives repeated push-to-talk, but the lease (and any
// packets still queued in the encoder) belongs to exactly one WS connection.
const STREAM_CACHE = 64;
// The room itself still admits 60 connections. Older webviews need a numeric
// display hint or they silently restore their old six-seat join restriction.
const LEGACY_ROOM_SIZE = 60;
const HOLD_MS = 350, FRAME_MS = 20, BURST = 10;
const lease = Symbol('voice lease');

function performer(room, user) {
 return room.live?.user === user || room.live?.duet?.partner === user;
}

function allowed(room, user, seat, now) {
 return seat.until > now && !(performer(room, user) &&
  (seat.continuous || seat.clip || room.live.playing));
}

export function voiceSnapshot(room, now = Date.now()) {
 const seats = [];
 for (const [user, seat] of room?.talkers ?? []) {
  if (allowed(room, user, seat, now)) {
   seats.push({user, muted: seat.muted, speaking: seat.speakingUntil > now,
    continuous: seat.continuous, clip: seat.clip});
  }
 }
 return {unlimited: true, limit: LEGACY_ROOM_SIZE, seats,...(room?.voiceLevels?.size?{levels:Object.fromEntries(room.voiceLevels)}:{})};
}

function remove(room, user, client) {
 if (client && room?.talkers?.get(user)?.client !== client) return;
 if (room?.talkers?.delete(user)) room.voiceDirty = true;
}

export function releaseVoice(room, client) {
 remove(room, client.user.id, client);
}

// Revocation is scoped to a single socket lease. An in-flight renewal must
// not reclaim it. The next explicit click issues a fresh serial.
export function closeChatMic(room,user,send,now=Date.now()) {
 const seat=room?.talkers.get(user);
 check(seat && allowed(room,user,seat,now),'该成员已关闭聊天麦克风',409);
 const client=seat.client;
 if(client){
  client.closedVoiceId=seat.leaseId;
  client.closedLegacy=seat.leaseId===undefined;
 }
 remove(room,user);
 if(client)send(client,{type:'talk',enabled:false,seated:false,muted:false,clip:false,
   leaseId:seat.leaseId,error:'管理员已关闭你的聊天麦克风，可以重新开麦或按住说话'});
}

export function setVoiceLevel(room,user,level){
 check(Number.isInteger(level)&&level>=0&&level<=200,'语音音量需在 0～200% 之间');
 check(room,'语音服务不可用',503);
 room.voiceLevels??=new Map();
 if(level===100)room.voiceLevels.delete(user);else room.voiceLevels.set(user,level);
 room.voiceDirty=true;
}

export function clearVoice(room) {
 room?.voiceMix?.clear();
 if (!room?.talkers?.size) return;
 room.talkers.clear();
 room.voiceDirty = true;
}

function expire(room, now) {
 for (const [user, seat] of room.talkers) {
  if (!allowed(room, user, seat, now)) remove(room, user);
  else if (seat.speakingUntil && seat.speakingUntil <= now) {
   seat.speakingUntil = 0;
   room.voiceDirty = true;
  }
 }
}

// Reuse the room's existing clock. Coalesce bursts of changes and never
// rebuild a catalogue, DB snapshot or full room state for speech activity.
export function tickVoice(room, now) {
 if (room.talkers?.size) expire(room, now);
 if (!room.voiceDirty || now < room.nextVoiceAt) return;
 room.voiceDirty = false;
 room.nextVoiceAt = now + 100;
 room.emit('voice', voiceSnapshot(room, now));
}

function streamFor(room, user) {
 const streams = room.talkStreams;
 const stream = streams.get(user) ?? room.nextStream++;
 streams.delete(user);
 streams.set(user, stream);
 if (streams.size > STREAM_CACHE) {
  for (const [old, id] of streams) {
   if (room.talkers.has(old)) continue;
   streams.delete(old);
   room.talkSeq.delete(id);
   break;
  }
 }
 return stream;
}

// Continuous microphones have no separate admission limit. Keep the
// ordinary push-to-talk rule independent of open mics and other rooms.
function checkPushToTalk(room, user, privileged, continuous) {
 if (continuous || privileged) return;
 let temporary = 0;
 for (const [id, seat] of room.talkers) {
  if (id !== user && !seat.privileged && !seat.continuous) temporary++;
 }
 check(temporary < 2, '当前已有两人按住讲话', 409);
}

export function setTalk(room, user, enabled, continuous = false, options = {}) {
 const {client, leaseId} = options;
 const now = Date.now();
 if (!enabled) {
  remove(room, user, client);
  return false;
 }
 expire(room, now);
 const previous = room.talkers.get(user);
 check(!client || !previous?.client || previous.client === client, '已在其他设备打开麦克风', 409);
 const member = room.store.membership(room.party, user);
 check(!member.muted, '已被禁言', 403);
 const muted = continuous && options.muted === true;
 const clip = !muted && options.clip === true;
 if (performer(room, user) && (continuous || clip || room.live.playing)) {
  remove(room, user, client);
  return false;
 }
 const until = now + (continuous ? 15000 : 2500);
 if (previous && previous.continuous === continuous && previous.muted === muted &&
     previous.clip === clip && previous.client === client && previous.leaseId === leaseId) {
  previous.until = until;
  return true;
 }
 const privileged = ['host', 'admin'].includes(member.role) || room.live?.user === user;
 checkPushToTalk(room, user, privileged, continuous);
 room.talkers.set(user, {stream: streamFor(room, user), client, leaseId, privileged, continuous,
  muted, clip, until, speakingUntil: 0, refill: now, tokens: BURST});
 room.voiceDirty = true;
 return true;
}

export function handleTalk(room, client, input, rooms) {
 const reply = {type: 'talk', enabled: false, seated: false, muted: false, clip: false};
 if (Number.isSafeInteger(input.leaseId)) reply.leaseId = input.leaseId;
 if (!input.enabled) {
  client.closedLegacy=false;
  releaseVoice(room, client);
  return reply;
 }
 if ((client.closedVoiceId!==undefined && (reply.leaseId===undefined||reply.leaseId<=client.closedVoiceId)) ||
     (client.closedLegacy && reply.leaseId===undefined)) return reply;
 try {
  check(room && room.encoder.ready, '声音服务暂不可用', 503);
  room.store.active(room.party);
  const user = client.user.id;
  const seated = setTalk(room, user, true, input.continuous === true, {
   client, rooms, leaseId: reply.leaseId, muted: input.muted, clip: input.clip
  });
  check(seated, '演唱期间不能同时打开聊天麦克风', 409);
  const {muted, clip} = room.talkers.get(user);
  return {...reply, enabled: !muted, seated, muted, clip};
 } catch (error) {
  releaseVoice(room, client);
  return {...reply, error: error.message};
 }
}

export function receiveTalk(room, user, meta, data, client) {
 const now = Date.now(), seat = room.talkers.get(user);
 // Late binary packets after mute, leave or a connection handoff are normal.
 if (!seat || seat.client !== client || seat.muted || !allowed(room, user, seat, now)) return;
 if (seat.leaseId !== undefined && meta.leaseId !== seat.leaseId) return;
 const elapsed = Math.max(0, now - seat.refill);
 seat.refill = now;
 seat.tokens = Math.min(BURST, seat.tokens + elapsed / FRAME_MS);
 if (seat.tokens < 1) return;
 seat.tokens--;
 check(meta.channels === undefined || meta.channels === 1, '讲话音频需为单声道');
 const {values} = decodeInput(meta, data);
 let power = 0;
 for (let i = 0; i < values.length; i++) power += values[i] * values[i];
 const sound = power > values.length * 1e-6;
 // Keep quiet pauses in a recording intact. Close the gate on an idle mic
 // after a short hangover, preserving quiet consonants at the end of words.
 if (!seat.clip && !sound && now >= seat.speakingUntil) return;
 const member = room.store.membership(room.party, user);
 if (member.muted) {
  remove(room, user);
  return;
 }
 // Apply once before fan-out or sum-minus-self. Smooth over one packet,
 // after speech detection. Never touch performance, tape or clip data.
 if(!seat.clip){
  const gain=(room.voiceLevels?.get(user)??100)/100, prior=seat.levelGain??gain;
  if(gain!==1||prior!==1){
   for(let i=0;i<values.length;i++){
    const x=values[i]*(prior+(gain-prior)*(i+1)/values.length);
    values[i]=Math.min(1,Math.max(-1,x));
   }
  }
  seat.levelGain=gain;
 }
 // Keep private clip playback and sparse conversations in the original
 // path. Only admitted microphone input may participate in a room mix.
 if (!seat.clip && process.env.HAN_VOICE_MIX !== '0' && room.encoder.writeGroup) {
  const mixer = room.voiceMix ??= new VoiceMix(room);
  if (mixer.push(user,seat,values,now)) {
   if (sound) {
    if (!seat.speakingUntil) room.voiceDirty = true;
    seat.speakingUntil = now + HOLD_MS;
   }
   return;
  }
 }
 const stream = seat.stream, seq = (room.talkSeq.get(stream) || 0) + 1;
 const packet = {stream, user, at: now, seq, talkSeq: seq, epoch: 0, kind: 'talk', [lease]: seat};
 const pcm = Buffer.from(values.buffer, values.byteOffset, values.byteLength);
 if (!room.encoder.write(stream, pcm, packet)) return;
 room.talkSeq.set(stream, seq);
 if (sound) {
  if (!seat.speakingUntil) room.voiceDirty = true;
  seat.speakingUntil = now + HOLD_MS;
 }
}

export function currentTalkPacket(room, packet) {
 const route = packet[voiceRoute];
 if (route) {
  // A revoked lease invalidates every queued mix containing that microphone.
  for (const [user,source] of route.sources) {
   if (room.talkers.get(user)!==source || source.muted || !allowed(room,user,source,Date.now())) return false;
  }
  return true;
 }
 const seat = room.talkers.get(packet.user);
 return seat && seat === packet[lease] && !seat.muted && allowed(room, packet.user, seat, Date.now());
}
