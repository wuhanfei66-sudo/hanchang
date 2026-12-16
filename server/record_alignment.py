"""Conservative constant-delay estimation. No word-by-word time warping or voice generation."""
import os
for _key in ('OMP_NUM_THREADS','OPENBLAS_NUM_THREADS','MKL_NUM_THREADS'):
    os.environ[_key]='1'
import numpy as np
from scipy import fft,ndimage

RATE=8000
HOP=80
FFT=1024

def features(file):
    data=np.memmap(file,dtype='<f4',mode='r')
    count=int(np.ceil(len(data)/HOP));chroma=[];energy=[]
    hz=np.fft.rfftfreq(FFT,1/RATE);valid=(hz>=90)&(hz<=3500)
    notes=np.mod(np.rint(69+12*np.log2(hz[valid]/440)).astype(int),12)
    matrix=np.array([notes==k for k in range(12)],dtype=np.float32)
    window=np.hanning(FFT).astype(np.float32)
    for first in range(0,count,1000):
        frames=min(1000,count-first);begin=first*HOP-FFT//2;end=(first+frames-1)*HOP+FFT//2
        chunk=np.asarray(data[max(0,begin):min(len(data),end)],dtype=np.float32)
        chunk=np.pad(chunk,(max(0,-begin),max(0,end-len(data))))
        windows=np.lib.stride_tricks.sliding_window_view(chunk,FFT)[::HOP][:frames]
        power=np.abs(fft.rfft(windows*window,axis=1,workers=1))[:,valid]
        c=(matrix@power.T).astype(np.float32);c-=c.mean(axis=0,keepdims=True);c/=np.maximum(np.linalg.norm(c,axis=0,keepdims=True),1e-10)
        chroma.append(c);energy.append(np.sqrt(np.mean(power**2,axis=1)))
    c=np.concatenate(chroma,axis=1);e=np.concatenate(energy)
    env=np.log1p(e/(np.percentile(e,75)+1e-9));env-=ndimage.gaussian_filter1d(env,50);env/=np.std(env)+1e-9
    return c,env,e

def score_curve(v,g,start=0,stop=None):
    vc,ve,va=v;gc,ge,ga=g;n=min(len(ve),len(ge));stop=min(n,stop or n)
    active_v=va>max(np.max(va)*.025,1e-9);active_g=ga>max(np.max(ga)*.025,1e-9)
    scores=[]
    for lag in range(-150,151):
        begin=max(start,-lag);end=min(stop,n-lag)
        if end<=begin:continue
        ii=np.arange(begin,end);jj=ii+lag;valid=active_g[ii]&active_v[jj];ii=ii[valid];jj=jj[valid]
        if len(ii)<100:continue
        a=ve[jj];b=ge[ii];a=a-a.mean();b=b-b.mean();env=float(np.dot(a,b)/(np.linalg.norm(a)*np.linalg.norm(b)+1e-9))
        pitch=float(np.mean(np.sum(vc[:,jj]*gc[:,ii],axis=0)))
        scores.append((lag,.6*pitch+.4*env))
    return scores

def estimate_delay(vocal_file,guide_file):
    v=features(vocal_file);g=features(guide_file);scores=score_curve(v,g)
    result={'method':'reference-constant-delay','appliedMs':0,'confidence':'review','reason':'insufficient_reference','windows':[]}
    if not scores:return result
    best=max(scores,key=lambda x:x[1]);alternatives=[s for lag,s in scores if abs(lag-best[0])>15]
    margin=best[1]-(max(alternatives) if alternatives else -1)
    windows=[]
    for start in range(0,min(len(v[1]),len(g[1])),600):
        local=score_curve(v,g,start,start+600)
        if not local:continue
        found=max(local,key=lambda x:x[1])
        if found[1]>=.23:windows.append({'start':start/100,'lagMs':found[0]*10,'score':round(found[1],4)})
    agree=[w for w in windows if abs(w['lagMs']-best[0]*10)<=80]
    result.update(candidateMs=best[0]*10,score=round(best[1],4),peakMargin=round(margin,4),windows=windows)
    if best[1]>=.24 and margin>=.025 and len(agree)>=2 and len(agree)>=len(windows)*.6:
        result.update(appliedMs=best[0]*10 if abs(best[0])>=3 else 0,confidence='high',reason='consistent_reference')
    else:result['reason']='reference_not_consistent'
    return result

def signal_stats(file,channels=1):
    data=np.memmap(file,dtype='<f4',mode='r');frames=[];peak=0.;squares=0.;count=0
    for begin in range(0,len(data),48000*channels*5):
        part=np.asarray(data[begin:begin+48000*channels*5]);peak=max(peak,float(np.max(np.abs(part))) if len(part) else 0);squares+=float(np.sum(part.astype(np.float64)**2));count+=len(part)
        size=960*channels;use=part[:len(part)//size*size]
        if len(use):frames.extend(np.sqrt(np.mean(use.reshape(-1,size)**2,axis=1)).tolist())
    rms=float(np.sqrt(squares/max(1,count)));values=np.asarray(frames);active=values[values>max(1e-5,peak*.025)]
    active_rms=float(np.sqrt(np.mean(active**2))) if len(active) else rms
    return {'peakDb':round(20*np.log10(peak+1e-12),2),'rmsDb':round(20*np.log10(rms+1e-12),2),'activeRmsDb':round(20*np.log10(active_rms+1e-12),2),'validVoice':bool(active_rms>10**(-55/20))}
