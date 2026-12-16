"""Run only for the two requested takes. No audio or identifiers leave this machine."""
from pathlib import Path
import sys,os,tempfile,json,sqlite3,subprocess,hashlib,time,importlib.util
root=Path(__file__).resolve().parents[1]
sys.path.insert(0,str(root/'server'))
from record_master import export,stable_packets,playback_segments
import numpy as np
base=Path('/var/lib/han-sing')
db=sqlite3.connect('file:'+str(base/'han-sing.sqlite')+'?mode=ro',uri=True)
def digest(path):
    with path.open('rb') as f:return hashlib.file_digest(f,'sha256').hexdigest() if hasattr(hashlib,'file_digest') else hashlib.sha256(f.read()).hexdigest()
def measured(file):
    proc=subprocess.Popen(['ffmpeg','-v','error','-threads','1','-i',str(file),'-f','s16le','-ac','1','-'],stdout=subprocess.PIPE)
    energy=0.;count=0;gaps=0;silent=0;started=False;maxstep=0;severe=0
    while True:
        buf=proc.stdout.read(96000)
        if not buf:break
        a=np.frombuffer(buf,dtype='<i2').astype(float)
        if len(a)<2:continue
        energy+=a@a;count+=len(a)
        step=np.abs(np.diff(a));maxstep=max(maxstep,step.max())
        severe+=int((step>1000).sum())
        z=np.concatenate(([False],a==0,[False])).astype(int)
        spans=np.flatnonzero(np.diff(z)).reshape(-1,2)
        for i,j in spans:
            if i and j<len(a) and j-i>=8 and (abs(a[i-1])>6 or abs(a[j])>6):gaps+=1;silent+=j-i
    assert proc.wait()==0
    return dict(zeroSplices=gaps,missingMs=round(silent/48),stepMax=int(maxstep),stepsGt1000=severe,rms=round(10*np.log10(energy/max(1,count)/32768**2+1e-12),2))
for index,(pid,sid,dur,semi,ended) in enumerate(db.execute("""select p.id,s.id,s.duration,p.semitones,p.ended from performances p join songs s on p.song=s.id where p.ended in (select ended from performances order by ended desc limit 2) order by p.ended desc""")):
    real=base/'recordings'/pid
    if not real.is_dir():continue
    rows=[json.loads(l) for l in (real/'timing.jsonl').read_text().splitlines() if l]
    v=[r for r in rows if r.get('kind')=='vocal' and r.get('playing')]
    assert len(v)==[13974,4796][index], 'the most recent takes changed'
    raw=next(real.glob('vocal-original.f32'),real/'vocal-original.pcm')
    before=digest(raw)
    p=dict(id=pid,song=sid,duration=dur,semitones=semi,desktop=False,ended=ended)
    def gaps(data):
        offsets=[round(x['pos']*48000) for x in data]
        d=np.diff(offsets)-960
        return int(np.count_nonzero(d)),round(float(np.maximum(d,0).sum()/48),2)
    print('take',index, 'raw',len(v),'fixed placements',gaps(list(stable_packets(v))),flush=True)
    old=real/'download-v2/vocal-aligned.flac'
    if old.exists():print('old aligned',measured(old),flush=True)
    with tempfile.TemporaryDirectory(dir=root) as td:
        tmp=Path(td);(tmp/'songs').symlink_to(base/'songs',target_is_directory=True)
        f=tmp/'recordings'/pid;f.mkdir(parents=True)
        for item in ('capture-format.json','timing.jsonl',raw.name,'alignment-settings.json'):
            if (real/item).exists():(f/item).symlink_to(real/item)
        start=time.monotonic();a=export(tmp,p)['alignment']
        print('render',round(time.monotonic()-start,2),{key:a.get(key) for key in ['reason','appliedMs','vocalGainDb','backingGainDb','balance','normalization']},flush=True)
        report=measured(f/'download-v2/vocal-aligned.flac')
        print('new aligned',report,'mix',measured(f/'download-v2/mix.flac'),flush=True)
        assert gaps(list(stable_packets(v)))==(0,0)
        # Compare every voiced PCM sample with the source after one fixed shift.
        # A run of zeroes already present in the microphone must not be
        # mistaken for silence added by the alignment algorithm.
        fmt='f32le' if raw.suffix=='.f32' else 's16le'
        pcm=np.memmap(raw,dtype='<f4' if fmt=='f32le' else '<i2',mode='r')
        ref=list(stable_packets(v))[0]
        offset=next((r.get('initialTuning',{}).get('offset',0) for r in rows if r.get('action')=='prepare'),0)
        pos=ref['seq']*960-round(ref['pos']*48000)+round(offset*48)
        out=subprocess.Popen(['ffmpeg','-v','error','-i',str(f/'download-v2/vocal-aligned.flac'),'-f','f32le','-'],stdout=subprocess.PIPE)
        maxerr=0;checked=0;cursor=0
        while True:
            part=out.stdout.read(4*48000)
            if not part:break
            block=np.frombuffer(part,dtype='<f4')
            start=cursor+a['appliedMs']*48
            cursor+=len(block)
            skip=max(0,-start)
            i=pos+start+skip
            n=min(len(block)-skip,(v[-1]['seq']+1)*960-i)
            if n>0:
                expected=pcm[i:i+n] if fmt=='f32le' else pcm[i:i+n]/32768
                maxerr=max(maxerr,np.max(np.abs(expected-block[skip:skip+n])))
                checked+=n
        assert out.wait()==0
        print('sample check',checked,'max deviation',float(maxerr),flush=True)
        assert checked>80*48000 and maxerr<2.e-7
        assert digest(raw)==before
        assert a['balance']['voiceDetected']
        print('raw unchanged',flush=True)
