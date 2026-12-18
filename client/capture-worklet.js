class HanCapture extends AudioWorkletProcessor{
 constructor(options){super();this.channels=options?.processorOptions?.channels===2?2:1;this.samples=new Float32Array(960*this.channels);this.offset=0;this.first=0;this.frame=0;
  this.port.onmessage=event=>{if(event.data==='stop')this.stopped=true;};
 }
 process(inputs){
  // End the processor when a voice source is released. PTT and recordings
  // can replace the input many times within one long-lived AudioContext.
  if(this.stopped)return false;
  const input=inputs[0];if(!input?.[0]){this.offset=0;return true;}if(this.offset&&currentFrame!==this.frame+this.offset)this.offset=0;for(let i=0;i<input[0].length;i++){if(this.offset===0){this.first=currentTime+i/sampleRate;this.frame=currentFrame+i;}for(let c=0;c<this.channels;c++)this.samples[this.offset*this.channels+c]=(input[c]||input[0])[i];this.offset++;if(this.offset===960){this.port.postMessage({pcm:this.samples.buffer,audioTime:this.first,frame:this.frame,rate:sampleRate,format:'f32le',channels:this.channels},[this.samples.buffer]);this.samples=new Float32Array(960*this.channels);this.offset=0;}}return true;}
}
registerProcessor('han-capture',HanCapture);
