const RATE=48000, PACKET=960;

// Match the exporter's sample clock without delaying live playback. Maintain
// separate clocks for backing and each singer. A hole is never filled by
// pulling a later packet forward over a missing capture.
export class LivePosition {
 place(meta,segment){
  const measured=Math.round(meta.pos*RATE);
  if(!Number.isSafeInteger(meta.captureFrame)) {
   this.epoch=null;
   return {start:measured,length:PACKET};
  }
  const continuous=meta.epoch===this.epoch && meta.seq===this.seq+1 &&
   meta.captureFrame===this.frame+PACKET && Math.abs(measured-this.next)<=RATE*.08;
  let start,length=PACKET;
  if(!continuous){
   const origin=Math.round((segment.position||0)*RATE);
   start=Math.abs(measured-origin)<=96?origin:measured;
   this.error=0;
  }else{
   start=this.next;
   // Track persistent clock drift only. Moving an entire packet creates
   // clicks. Change its duration by at most one interpolated sample instead.
   this.error+=.05*((measured-start)-this.error);
   if(Math.abs(this.error)>144)length+=Math.sign(this.error);
  }
  this.next=start+length;
  this.seq=meta.seq;this.frame=meta.captureFrame;this.epoch=meta.epoch;
  return {start,length};
 }
}

export function writeSamples(blocks,clock,meta,segment,decoded){
 const {start,length}=clock.place(meta,segment);
 const channels=meta.kind==='backing'?2:1;
 const values=decoded.values;
 let index=Math.max(0,-start);
 while(index<length){
  const pos=start+index, key=meta.epoch+':'+Math.floor(pos/PACKET);
  const at=pos%PACKET, n=Math.min(length-index,PACKET-at);
  let block=blocks.get(key);
  if(!block){block=new Float32Array(PACKET*channels);blocks.set(key,block);}
  if(length===PACKET&&channels===decoded.channels){
   block.set(values.subarray(index*channels,(index+n)*channels),at*channels);
  }else{
   for(let i=0;i<n;i++){
    const phase=(index+i)*(PACKET-1)/(length-1);
    const lo=Math.floor(phase),fraction=phase-lo;
    for(let c=0;c<channels;c++){
     const src=lo*decoded.channels+Math.min(c,decoded.channels-1);
     const y=values[src];
     block[(at+i)*channels+c]=fraction?y+(values[src+decoded.channels]-y)*fraction:y;
    }
   }
  }
  index+=n;
 }
}

