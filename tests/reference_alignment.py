import array,importlib.util,json,math,random,struct,sys,tempfile,wave
from pathlib import Path

source=Path(__file__).resolve().parents[1]/'server/align_reference.py'
spec=importlib.util.spec_from_file_location('align_reference',source);align=importlib.util.module_from_spec(spec);spec.loader.exec_module(align)
folder=Path(tempfile.mkdtemp(prefix='han-alignment-'))
random.seed(726)
levels=[random.uniform(.05,.8) for _ in range(100)]
duration=30
back=array.array('h')
def signal(t):
    if t<0 or t>=duration:return 0
    amplitude=levels[min(len(levels)-1,int(t/.3))]
    return (math.sin(2*math.pi*440*t)+.3*math.sin(2*math.pi*133*t))*amplitude*11000
for i in range(duration*48000):
    x=int(signal(i/48000));back.extend((x,x))
(folder/'backing.s16').write_bytes(back.tobytes())
def reference(file,speed=1):
    samples=array.array('h')
    for i in range(int((duration/speed+1.25)*8000)):
        t=i/8000-1.25
        x=signal(t*speed)+math.sin(2*math.pi*880*t)*700 if t>=0 else 0
        samples.append(max(-32768,min(32767,int(x))))
    with wave.open(str(file),'wb') as out:out.setnchannels(1);out.setsampwidth(2);out.setframerate(8000);out.writeframes(samples.tobytes())
reference(folder/'reference.wav')
b=align.envelope(folder/'backing.s16',folder/'b.pcm',True);r=align.envelope(folder/'reference.wav',folder/'r.pcm')
result=align.estimate(b,r)
assert abs(result['offset']+1.25)<=.051,result
assert not result['review'],result
reference(folder/'mismatch.wav',1.05)
r2=align.envelope(folder/'mismatch.wav',folder/'r2.pcm')
bad=align.estimate(b,r2)
assert bad['review'],bad
print(json.dumps({'ok':True,'constantOffset':result,'differentVersion':bad,'boundary':'synthetic timing fixtures, not real song acceptance'}))
