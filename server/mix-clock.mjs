// Each playing segment has a sample clock (at, +20 ms exactly) and a separate
// dispatch deadline (at + delay). Only the latter adapts to input arrival.
const FRAME=20, COLD=260, MAX=3400;
const clamp=(x,min,max)=>Math.max(min,Math.min(max,x));
const advance=offset=>clamp(Number(offset)||0,0,1000);

class ArrivalWindow {
 constructor(){this.samples=[];this.sequences=new Set();}
 add(seq,lag,now){
  if(this.sequences.has(seq)||!Number.isFinite(lag)||lag< -100||lag>3000)return;
  // Socket callbacks can drain dozens of old packets in a single tick.
  // Keep only the freshest observation in that burst.
  const previous=this.samples.at(-1);
  if(previous&&now-previous.now<8){
   if(previous.lag<=lag)return;
   this.sequences.delete(previous.seq);this.samples.pop();
  }
  this.sequences.add(seq);
  this.samples.push({seq,lag,now});
  if(this.samples.length>100)this.sequences.delete(this.samples.shift().seq);
  const sorted=this.samples.map(s=>s.lag).sort((a,b)=>a-b);
  // Disregard a few exceptionally late frames. A growing queue must not
  // add seconds of delay to the whole room after a brief transport stall.
  this.lag=sorted[Math.floor((sorted.length-1)*.96)];
 }
}

export class MixClock {
 constructor(){this.segment=null;this.delay=COLD;}
 begin(segment,offset){
  // A new epoch invalidates the receiver's old schedule too. A pause alone
  // still drains through end(), but a seek must never queue behind that tail.
  const next={epoch:segment.epoch,origin:segment.at,position:segment.position,
   at:segment.at,desktop:!!segment.desktop,until:Infinity,started:false,
   advance:advance(offset),partner:segment.duet?new ArrivalWindow():null,vocal:new ArrivalWindow(),backing:new ArrivalWindow()};
  next.delay=this.target(next);
  this.segment=next;
  this.delay=next.delay;
 }
 setAdvance(offset){
  const segment=this.segment;
  if(segment&&segment.until===Infinity)segment.advance=advance(offset);
 }
 end(epoch,at){
  const part=this.segment;
  if(part?.epoch===epoch)part.until=Math.min(part.until,at);
 }
 observe(meta,now,partner=false){
  const part=this.segment;
  if(!part||part.until!==Infinity||part.epoch!==meta.epoch)return;
  const origin=part.origin+(meta.pos-part.position)*1000;
  // pos was compensated at capture. This includes device time, packetisation,
  // and uplink already, including frames sent before the accompaniment starts.
  const input=meta.kind==='backing'?part.backing:partner&&part.partner?part.partner:part.vocal;
  input.add(meta.seq,now-origin,now);
 }
 target(part){
  // A block can straddle two input packets. Reserve one whole packet
  // plus timer/scheduling margin, and round conservatively to 10 ms.
  const budget=input=>input.samples.length>=4?Math.max(100,Math.ceil((input.lag+40)/10)*10)
   :Math.max(COLD,(input.lag||0)+40);
  const voice=Math.max(budget(part.vocal),part.partner?budget(part.partner):0)+part.advance;
  return Math.min(MAX,Math.max(voice,part.desktop?budget(part.backing):0));
 }
 drain(now,emit){
  while(this.segment){
   const part=this.segment;
   if(part.at>=part.until){this.segment=null;break;}
   const goal=this.target(part);
   if(!part.started)part.delay=goal;
   else if(part.until===Infinity&&goal>part.delay+20)part.delay=goal;
   this.delay=Math.ceil(part.delay);
   if(now<part.at+part.delay)break;
   // A long event-loop stall cannot be repaired by flooding the decoder.
   // Skip complete frames and expose the discontinuity in the outgoing seq.
   const late=now-part.at-part.delay;
   const skip=late>180?Math.floor(late/FRAME):0;
   part.at+=skip*FRAME;
   if(part.at>=part.until){this.segment=null;break;}
   const at=part.at;
   part.at+=FRAME;
   part.started=true;
   // Preserve contiguous samples, letting the receiver smoothly shed surplus.
   if(part.until===Infinity&&goal<part.delay-10)part.delay-=.2;
   emit(at,skip);
  }
 }
}

// Keep audio queues bounded independently of reliable room state messages.
export function canSendLive(client,now){
 const queued=client.ws.bufferedAmount;
 if(queued>(client.audioBlocked?4096:12288)){
  if(!client.audioBlocked||now-client.gapAt>=1000){
   client.gapAt=now;
   client.ws.send(JSON.stringify({type:'audioGap'}));
  }
  client.audioBlocked=true;
  return false;
 }
 client.audioBlocked=false;
 return true;
}
