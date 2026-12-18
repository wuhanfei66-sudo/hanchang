// 48 kHz mono conversation only. Never feed the programme, tape or duet monitor.
// Symbols are local routing instructions. No user ids, leases or target list on wire.
export const voiceRoute = Symbol('voice route');
const N = 960, PERIOD = 20, ACTIVE = 350, HOLD = 20, TAIL = 550;
const MIN_TALKERS = 4, MIX_ID = 0x40000000;

// The source sum is double precision so subtraction cannot leave an audible
// copy of the listener's own input. Limit after subtraction, separately on
// each bus. Look only inside the current block. Do not add a lookahead frame.
export function renderVoice(sum, self, bus) {
 const pcm = bus.pcm ??= new Float32Array(N);
 let peak = 0;
 for (let j = 0; j < N; j++) {
  const v = sum[j] - (self ? self[j] : 0);
  pcm[j] = v;
  peak = Math.max(peak, Math.abs(v));
 }
 const target = peak > .9 ? .9 / peak : 1;
 let gain = bus.gain;
 if (gain !== 1 || target < 1) {
  const next = target < gain ? target : Math.min(target,gain + .12*(1-gain));
  const length = next < gain ? 96 : N;
  const step = (next-gain)/length;
  for (let j = 0; j < N; j++) {
   if (j < length) gain = step < 0 ? Math.max(next,gain + step) : gain + step;
   gain = Math.min(gain, .9 / Math.max(Math.abs(pcm[j]),1e-12));
   pcm[j] *= gain;
  }
  bus.gain = gain > .99995 ? 1 : Math.min(gain,next);
 }
 return bus.bytes ??= Buffer.from(pcm.buffer);
}

export class VoiceMix {
 constructor(room) {
  this.room = room;
  this.queues = new Map();
  this.privateBuses = new Map();
  this.started = false;
  this.startAfter = 0;
  this.lastOut = this.nextDeadline = 0;
  this.sum = new Float64Array(N);
 }
 bus() {
  return {stream:MIX_ID + this.room.nextStream++,seq:0,gain:1};
 }
 recent(now) {
  let active = 0;
  for (const s of this.room.talkers.values()) {
   if (!s.muted && !s.clip && s.until > now && now-s.lastVoiceAt < ACTIVE) active++;
  }
  return active;
 }
 push(user, seat, values, now) {
  if (this.lastOut && now-this.lastOut>TAIL) this.clear();
  seat.lastVoiceAt = now;
  if (!this.started || now-this.lastCheck>=PERIOD) {
   this.want=this.recent(now);
   this.lastCheck=now;
   if (this.want<MIN_TALKERS) {
    if (this.started) this.drain(now,true);
    this.started=false;
    this.startAfter=0;
    return false;
   }
   if (!this.started) {
    if (!this.startAfter) this.startAfter=now+10;
    if (now<this.startAfter) return false;
    this.started=true;
   }
  }
  let q=this.queues.get(user);
  if (!q || q.seat!==seat) {
   q={seat,frames:[]};
   this.queues.set(user,q);
  }
  if(q.frames.length===10) q.frames.shift();
  q.frames.push({now,values});
  // One timer per slot, not per input. Let the socket loop finish a burst
  // before consuming a partial slot. Never revert to N*N on a short stall.
  if (this.queues.size>=this.want && now-this.lastOut>=5) {
   this.want=this.recent(now);
   if (this.queues.size>=this.want) this.drain(now,false);
  }
  if (this.queues.size && !this.timer) this.schedule(now);
  return true;
 }
 schedule(now) {
  let first=Infinity;
  for(const q of this.queues.values())first=Math.min(first,q.frames[0].now);
  const due=Math.min(first+3*PERIOD,Math.max(first+HOLD,this.nextDeadline||0));
  const complete=this.queues.size>=this.want;
  let delay=Math.max(1,this.lastOut+5-now,complete?0:due-now);
  this.timer=setTimeout(()=>{this.timer=null; this.drain(Date.now(),false);},delay);
  this.timer.unref?.();
 }
 drain(now,force=false) {
  if (this.timer){clearTimeout(this.timer);this.timer=null}
  while(this.queues.size){
   let first=Infinity;
   for(const [user,q] of this.queues){
    if(!this.valid(user,q.seat,now)){this.queues.delete(user);continue}
    while(q.frames.length && now-q.frames[0].now>180)q.frames.shift();
    if(!q.frames.length)this.queues.delete(user);
    else first=Math.min(first,q.frames[0].now);
   }
   if(!this.queues.size)return;
   this.want=this.recent(now);
   const due=Math.min(first+3*PERIOD,Math.max(first+HOLD,this.nextDeadline||0));
   if(!force && (now-this.lastOut<5 || (this.queues.size<this.want && now<due))){
    this.schedule(now);
    return;
   }
   // Accept at most one burst frame per turn. Leave other sockets, heartbeats
   // and the codec pipe time to drain instead of issuing an entire late batch.
   const block=new Map();
   for(const [user,q] of this.queues){
    block.set(user,{seat:q.seat,values:q.frames.shift().values});
    if(!q.frames.length)this.queues.delete(user);
   }
   this.combine(block,now);
   this.lastOut=now;
   this.nextDeadline=due+PERIOD;
   if(!force){
    if(this.queues.size)this.schedule(now);
    return;
   }
  }
 }
 valid(user,seat,now) {
  const r = this.room, p = r.live;
  return r.talkers.get(user)===seat && !seat.muted && !seat.clip && seat.until>now &&
   !(p && (p.user===user || p.duet?.partner===user) && (seat.continuous || p.playing));
 }
 combine(block,now) {
  const sum = this.sum;
  sum.fill(0);
  const sources = [];
  for (const [user,{seat,values}] of block) {
   sources.push([user,seat]);
   for (let j=0;j<N;j++) sum[j]+=values[j];
   let bus=this.privateBuses.get(user);
   if (!bus) this.privateBuses.set(user,bus=this.bus());
   bus.last=now;
  }
  // Keep each recent speaker on their own encoder for a short tail, even
  // when they stop talking. No residual self signal from the shared codec.
  for (const [user,b] of this.privateBuses) {
   if (now-b.last>TAIL) this.privateBuses.delete(user);
  }
  const omit = new Set(this.privateBuses.keys());
  const audio = [];
  const put = (bus,to,self) => {
   if (self && block.size===1) return;
   const seq = bus.seq+1, stream=bus.stream;
   const meta={stream,kind:'talk',seq,talkSeq:seq,epoch:0,at:now,
    [voiceRoute]:{to,omit,sources}};
   audio.push({stream,pcm:renderVoice(sum,self,bus),meta,bus});
  };
  put(this.shared ??= this.bus(),null,null);
  for (const [user,bus] of this.privateBuses) put(bus,user,block.get(user)?.values);
  const enc=this.room.encoder;
  if (enc.writeGroup(audio)) for (const x of audio) x.bus.seq++;
 }
 clear() {
  clearTimeout(this.timer);
  this.timer=null;
  this.queues.clear();
  this.privateBuses.clear();
  this.shared=null;
  this.started=false;
  this.startAfter=0;
  this.lastOut=this.nextDeadline=0;
  this.sum.fill(0);
 }
}
