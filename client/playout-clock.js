// All numbers in milliseconds. Server timestamps describe dispatch, not
// capture. Compare their deltas to the audio clock so a ping correction,
// time-zone change or an unsynchronised wall clock cannot move queued sound.
const FRAME=20;
const clamp=(x,min,max)=>Math.max(min,Math.min(max,x));

export class PlayoutClock {
 constructor(talk=false){
  this.talk=talk;
  this.floor=talk?44:60;
  this.target=talk?52:72;
  this.transit=[];
  this.next=null;
  this.drops=0;
  this.gaps=0;
  this.restarts=0;
 }
 drop(){this.drops++;return null;}
 plan(meta,now,decodeMs=0){
  // Legacy talk seq was a microphone recording counter and could stay at 0.
  const seq=this.talk?meta.talkSeq:meta.seq;
  const ordered=Number.isSafeInteger(seq)&&Number.isSafeInteger(this.seq);
  if(ordered&&seq<=this.seq)return this.drop();
  const delta=now-meta.at;
  const since=this.lastNow===undefined?Infinity:now-this.lastNow;
  if(decodeMs>200)return this.drop();
  const min=Math.min(delta,...this.transit);
  const excess=delta-min;
  // After a stall skip the old part of the burst. Never play it as a new
  // prebuffer, even when every packet eventually arrives in order over TCP.
  if(excess>Math.max(140,this.target+50)){
   if(this.runOfLate===undefined)this.runOfLate=now;
   // A persistent slower route produces regularly spaced frames. Wait
   // 100 ms to confirm it; a stale TCP burst arriving at once cannot pass.
   if(now-this.runOfLate<100)return this.drop();
   this.transit.length=0; // path has changed and stays slower
  }
  this.runOfLate=undefined;
  this.transit.push(delta);
  if(this.transit.length>100)this.transit.shift();
  const sorted=this.transit.slice().sort((a,b)=>a-b);
  const jitter=sorted[Math.floor((sorted.length-1)*.95)]-sorted[0];
  const goal=clamp(jitter+30,this.floor,this.talk?120:180);
  this.target+=clamp(goal-this.target,-.15,4);
  const queueAge=delta-sorted[0];
  const missing=ordered?seq-this.seq-1:0;
  let start=this.next;
  const loss=missing>0&&missing<=2;
  if(loss)start+=missing*FRAME;
  const overdue=start!==null&&start<now+6;
  const reset=start===null||overdue||start>now+225||missing>2||since>400;
  if(reset){
   if(queueAge>this.target-10)return this.drop();
   if(start!==null)this.restarts++;
   start=now+Math.max(12,this.target-queueAge);
  }
  // Follow slow audio-clock drift. Leave steady-state music at exactly 1x.
  // Large discontinuities are dealt with above, outside the rate controller.
  const error=start-now+queueAge-this.target;
  const rate=reset||Math.abs(error)<15?1:1+clamp(error*.0001,-.004,.01);
  const duration=FRAME/rate;
  this.next=start+duration;
  this.seq=seq;
  this.lastNow=now;
  this.gaps+=missing;
  return {start,duration,rate,reset,loss:loss&&!reset,missing,queueAge};
 }
}
