export function calibrationTone(rate=48000){
 const length=2048,tone=new Float32Array(length);
 for(let i=0;i<length;i++){const t=i/rate,window=.5-.5*Math.cos(2*Math.PI*i/(length-1));tone[i]=.12*window*Math.sin(2*Math.PI*(1100*t+2800*t*t/(2*(length/rate))));}
 return tone;
}

export const calibrationDelays=[.24,2.34,4.44];
export function estimateDeviceDelay(frames,tone,scheduled,rate=48000){
 if(!frames.length)throw new Error('没有采集到测试声音');
 const origin=frames[0].audioTime,stride=4,length=Math.ceil((frames.at(-1).audioTime-origin)*rate/stride)+Math.ceil(frames.at(-1).pcm.length/stride);
 const captured=new Float32Array(length),reference=Float32Array.from(tone.filter((_,i)=>i%stride===0));
 for(const frame of frames){const start=Math.round((frame.audioTime-origin)*rate/stride);for(let i=0;i<frame.pcm.length;i+=stride){const p=start+i/stride;if(p>=0&&p<length)captured[p]=frame.pcm[i]/(frame.format==='f32le'?1:32768);}}
 const energy=new Float64Array(length+1);for(let i=0;i<length;i++)energy[i+1]=energy[i]+captured[i]*captured[i];
 const norm=Math.sqrt(reference.reduce((sum,x)=>sum+x*x,0)),matches=[];
 for(const [index,when] of scheduled.entries()){const expected=Math.round((when-origin)*rate/stride),from=Math.max(0,expected),next=Number.isFinite(scheduled[index+1])?Math.round((scheduled[index+1]-origin)*rate/stride):Infinity,until=Math.min(length-reference.length,expected+Math.round(2*rate/stride),next-1);let best=-1,bestIndex=-1;
  for(let p=from;p<until;p++){const inputNorm=Math.sqrt(energy[p+reference.length]-energy[p]);if(inputNorm<.0001)continue;let dot=0;for(let i=0;i<reference.length;i++)dot+=captured[p+i]*reference[i];const correlation=Math.abs(dot)/(inputNorm*norm);if(correlation>best+.00001){best=correlation;bestIndex=p;}}
  if(bestIndex<0||best<.28)throw new Error('未测到稳定测试音，请调整耳机与麦克风位置后重试');
  matches.push({delay:(bestIndex-expected)*stride/rate,confidence:best});
 }
 const ordered=matches.map(m=>m.delay).sort((a,b)=>a-b),spread=ordered.at(-1)-ordered[0];
 if(spread>.04)throw new Error('三次测量差异较大，请安静后重试');
 return {milliseconds:Math.round(ordered[Math.floor(ordered.length/2)]*1000),confidence:matches.reduce((sum,m)=>sum+m.confidence,0)/matches.length,spreadMs:Math.round(spread*1000)};
}
