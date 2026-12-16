"""Synthetic only. Run with the same interpreter as record_export.py."""
import os,sys,pathlib,subprocess,json,time,tempfile,shutil
import numpy as np
root=pathlib.Path(sys.argv[1]).resolve()
duration=int(sys.argv[2])
base=pathlib.Path('fixture-'+str(duration)).resolve()
p=dict(id='aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',song='bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb',duration=duration,semitones=0,ended=1000+duration*1000,desktop=False)
folder=base/'recordings'/p['id']
song=base/'songs'/p['song']
if not folder.exists():
    folder.mkdir(parents=True);song.mkdir(parents=True)
    rng=np.random.default_rng(137)
    t=np.arange(48000)/48000
    with (folder/'vocal-original.pcm').open('wb') as v,(song/'guide.s16').open('wb') as g,(song/'backing.s16').open('wb') as b:
        for sec in range(duration):
            x=np.sin(t*np.pi*2*rng.integers(150,380))*(np.sin(t*np.pi*3)**2)*6700
            np.stack([x,x],axis=1).astype('<i2').tofile(g)
            (x+rng.normal(0,110,t.size)).astype('<i2').tofile(v)
            np.stack([3000*np.sin(t*880)+rng.normal(0,190,t.size),3500*np.sin(t*1100)+rng.normal(0,200,t.size)],axis=1).astype('<i2').tofile(b)
    rows=[dict(kind='event',action='play',playing=True,at=1000,position=0,epoch=1)]
    rows.extend(dict(kind='vocal',seq=i,epoch=1,at=1000+i*20,pos=i/50,playing=True,captureFrame=i*960) for i in range(duration*50))
    rows.append(dict(kind='event',action='finish',at=p['ended']))
    (folder/'timing.jsonl').write_text('\n'.join(map(json.dumps,rows)))
(base/'input.json').write_text(json.dumps(p))
for step in ['first','repeat','repeat']:
    start=time.perf_counter()
    result=json.loads(subprocess.check_output([sys.executable,str(root/'server/record_export.py'),str(base),json.dumps(p)]))
    print(step,round((time.perf_counter()-start)*1000,2),'ms',result['alignment']['appliedMs'],result['files'].keys(),flush=True)
