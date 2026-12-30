"""Estimate a constant reference-to-backing offset from energy/onset envelopes.
Low agreement or differing offsets are reported for manual review, never hidden.
"""
import array,json,math,subprocess,sys
from pathlib import Path

def envelope(source,out,raw=False):
    args=['ffmpeg','-nostdin','-y','-v','error']
    if raw:args+=['-f','s16le','-ar','48000','-ac','2']
    args+=['-i',str(source),'-map','0:a:0','-ar','8000','-ac','1','-f','s16le',str(out)]
    subprocess.run(args,check=True,capture_output=True,timeout=180)
    result=[]
    with out.open('rb') as handle:
        while block:=handle.read(800):
            if len(block)<800:break
            samples=array.array('h');samples.frombytes(block)
            result.append(math.log1p(math.sqrt(sum(x*x for x in samples)/400)))
    # Onset changes are more robust to the extra sustained energy from vocals.
    smooth=[sum(result[max(0,i-1):i+2])/len(result[max(0,i-1):i+2]) for i in range(len(result))]
    return [max(0,smooth[i]-smooth[max(0,i-1)]) for i in range(len(smooth))]

def correlation(a,b):
    n=len(a)
    if n<40:return -1
    ma=sum(a)/n;mb=sum(b)/n
    numerator=sum((x-ma)*(y-mb) for x,y in zip(a,b))
    denom=math.sqrt(sum((x-ma)**2 for x in a)*sum((y-mb)**2 for y in b))
    return numerator/denom if denom>1e-10 else -1

def estimate(back,ref):
    n=len(back);length=min(700,max(60,n//3));anchors=[]
    for fraction in (.2,.5,.8):
        start=max(0,min(n-length,int(n*fraction)-length//2));end=min(n,start+length)
        best=(-1,0)
        for offset in range(-400,401):
            lo=max(start,offset);hi=min(end,len(ref)+offset)
            if hi-lo<max(40,(end-start)*.7):continue
            score=correlation(back[lo:hi],ref[lo-offset:hi-offset])
            if score>best[0]:best=(score,offset)
        anchors.append({'time':round((start+end)*.025,3),'offset':round(best[1]*.05,3),'confidence':round(max(0,best[0]),3)})
    ordered=sorted(anchors,key=lambda a:a['offset']);offset=ordered[1]['offset'];confidence=sum(a['confidence'] for a in anchors)/3
    drift=max(a['offset'] for a in anchors)-min(a['offset'] for a in anchors)
    return {'offset':offset,'confidence':round(confidence,3),'drift':round(drift,3),'review':confidence<.4 or drift>.25,'anchors':anchors,'backingDuration':n*.05,'referenceDuration':len(ref)*.05}

if __name__=='__main__':
    folder=Path(sys.argv[1]);ref=Path(sys.argv[2])
    # Prefer a playback cache when present; otherwise decode the canonical FLAC.
    raw=folder/'backing.s16'
    if raw.is_file():
        back=envelope(raw,folder/'backing-envelope.pcm',True)
    else:
        back=envelope(folder/'backing.flac',folder/'backing-envelope.pcm')
    reference=envelope(ref,folder/'reference-envelope.pcm')
    result=estimate(back,reference)
    (folder/'reference-alignment.json').write_text(json.dumps(result,ensure_ascii=False),encoding='utf-8')
    print(json.dumps(result))
