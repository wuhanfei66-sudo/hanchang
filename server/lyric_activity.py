"""Vocal activity evidence for estimates. Mixed audio energy is not voice VAD."""
import array,json,math,subprocess,sys
from pathlib import Path

def percentile(values,q):
    ordered=sorted(values)
    return ordered[min(len(ordered)-1,int((len(ordered)-1)*q))] if ordered else -120

def activity_from_levels(levels,step=.05,source='separated-vocal'):
    if not levels:return {'source':source,'confidence':0,'intervals':[],'step':step}
    peak=percentile(levels,.99)
    if peak < -65:return {'source':source,'confidence':0,'intervals':[],'step':step}
    floor=percentile(levels,.2);high=max(-58,peak-32,min(peak-8,floor+10));low=high-5
    active=False;flags=[]
    for level in levels:
        active=level>=(low if active else high);flags.append(active)
    spans=[];start=None
    for i,flag in enumerate(flags+[False]):
        if flag and start is None:start=i*step
        if not flag and start is not None:
            end=i*step
            if end-start>=.1:spans.append([max(0,start-.05),min(len(levels)*step,end+.05)])
            start=None
    merged=[]
    for start,end in spans:
        if merged and start-merged[-1][1]<=.14:merged[-1][1]=end
        else:merged.append([round(start,4),round(end,4)])
    ratio=sum(end-start for start,end in merged)/max(step,len(levels)*step)
    confidence=.75 if source=='separated-vocal' and .01<ratio<.95 else .4 if source=='separated-vocal' else .15
    return {'source':source,'confidence':confidence,'intervals':merged,'step':step,'duration':len(levels)*step}

def analyse(file,source):
    args=['ffmpeg','-nostdin','-v','error','-threads','1','-protocol_whitelist','file,pipe','-i',str(file),'-t','1800','-map','0:a:0','-af','highpass=f=140,lowpass=f=3800','-ar','8000','-ac','1','-f','s16le','pipe:1']
    # At most 28.8 MB for 30 minutes, with no model/GPU dependency.
    result=subprocess.run(args,capture_output=True,check=True,timeout=180);levels=[]
    for i in range(0,len(result.stdout)-1,800):
        samples=array.array('h');samples.frombytes(result.stdout[i:i+800]);n=len(samples)
        if n:levels.append(20*math.log10(max(1e-8,math.sqrt(sum(v*v for v in samples)/n)/32768)))
    return activity_from_levels(levels,source=source)

if __name__=='__main__':print(json.dumps(analyse(Path(sys.argv[1]),sys.argv[2] if len(sys.argv)>2 else 'reference-energy'),separators=(',',':')))
