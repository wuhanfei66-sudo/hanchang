// Input/output latency is a device property, not a network round-trip time.
export function latencyEstimate(ctx,track,graphMs=6){
 const settings=track?.getSettings?.()||{};
 const finite=x=>Number.isFinite(x)&&x>=0&&x<=2?x:0;
 const base=finite(ctx?.baseLatency),output=finite(ctx?.outputLatency),input=finite(settings.latency);
 return {milliseconds:Math.round(Math.min(2,base+output+input+graphMs/1000)*1000),baseMs:Math.round(base*1000),outputMs:Math.round(output*1000),inputMs:Math.round(input*1000),source:'estimated',measured:false};
}
export function capturePosition(anchor,frameTime,delayMs=0){return anchor.position+frameTime-anchor.start-delayMs/1000;}
export function playoutTime(ctx,graphMs=0,now){
 try{const stamp=ctx.getOutputTimestamp?.(),age=(now??performance.now())-stamp?.performanceTime;if(stamp&&Number.isFinite(stamp.contextTime)&&stamp.contextTime>0&&age>=-2&&age<=1000){const audible=stamp.contextTime+Math.max(0,age)/1000;if(audible<=ctx.currentTime+.03&&audible>=ctx.currentTime-2)return Math.min(ctx.currentTime,audible)-graphMs/1000;}}catch{}
 return ctx.currentTime-(Number(ctx.baseLatency)||0)-(Number(ctx.outputLatency)||0)-graphMs/1000;
}
export function effectiveDelay(ctx,estimate,{hardware=false,now}={}){
 const outputMs=Math.round((ctx.currentTime-playoutTime(ctx,0,now))*1000);
 // The output clock already includes the output-side buffering. Do not add reported output latency again.
 return Math.max(0,Math.min(2000,Math.max(outputMs,estimate.baseMs+estimate.outputMs)+(hardware?0:estimate.inputMs)+6));
}
export function vocalPosition(live,anchor,audioTime,delayMs){
 if(!live.playing||anchor?.performance!==live.id||anchor.epoch!==live.epoch)return null;
 return capturePosition(anchor,audioTime,delayMs);
}
export function pcmPayload(pcm,legacy=false,channels=1){
 if(!legacy)return {pcm,format:'f32le',channels};
 const values=new Float32Array(pcm),out=new Int16Array(values.length/channels);
 for(let i=0;i<out.length;i++){let x=0;for(let c=0;c<channels;c++)x+=values[i*channels+c]/channels;out[i]=Math.round(Math.max(-1,Math.min(1,x))*32767);}
 return {pcm:out.buffer,format:'s16le',channels:1};
}
