// Stereo-linked 5ms lookahead; gain reduction, not hard sample truncation.
export class LinkedLimiter{
 constructor(rate=48000,lookaheadMs=5){this.lookahead=Math.round(rate*lookaheadMs/1000);this.rate=rate;this.reset();}
 reset(){this.ring=new Float32Array((this.lookahead+1)*2);this.peaks=[];this.head=0;this.index=0;this.gain=1;}
 process(input,ceiling=.89125){const out=new Float32Array(input.length),attack=1-Math.exp(-1/(this.rate*.001)),release=1-Math.exp(-1/(this.rate*.15));
  for(let i=0;i<input.length/2;i++){const n=this.index++,slot=n%(this.lookahead+1),l=input[i*2],r=input[i*2+1],peak=Math.max(Math.abs(l),Math.abs(r));this.ring[slot*2]=l;this.ring[slot*2+1]=r;while(this.peaks.length>this.head&&this.peaks.at(-1).peak<=peak)this.peaks.pop();this.peaks.push({n,peak});const oldest=n-this.lookahead;while(this.head<this.peaks.length&&this.peaks[this.head].n<oldest)this.head++;const want=Math.min(1,ceiling/(this.peaks[this.head]?.peak||1e-12));this.gain+=(want-this.gain)*(want<this.gain?attack:release);if(oldest>=0){const k=oldest%(this.lookahead+1),x=this.ring[k*2],y=this.ring[k*2+1],safe=Math.min(this.gain,ceiling/Math.max(Math.abs(x),Math.abs(y),1e-12));out[i*2]=x*safe;out[i*2+1]=y*safe;}if(this.head>2048){this.peaks=this.peaks.slice(this.head);this.head=0;}}
  return out;
 }
}
