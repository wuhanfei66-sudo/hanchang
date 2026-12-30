"""Streaming lossless mastering; original capture files are immutable."""
import os
for _key in ('OMP_NUM_THREADS','OPENBLAS_NUM_THREADS','MKL_NUM_THREADS'):os.environ[_key]='1'
import hashlib,json,pathlib,shutil,subprocess,tempfile,math
import numpy as np
from record_alignment import estimate_delay,signal_stats
from record_timeline import RATE,playback_segments,stable_packets
ALGORITHM_REVISION=hashlib.sha256(pathlib.Path(__file__).read_bytes()+pathlib.Path(__file__).with_name('record_alignment.py').read_bytes()+pathlib.Path(__file__).with_name('record_timeline.py').read_bytes()).hexdigest()

def ff(*args):
    subprocess.run(['ffmpeg','-nostdin','-y','-v','error','-threads','1','-filter_complex_threads','1',*map(str,args)],check=True,timeout=240,stdout=subprocess.DEVNULL,stderr=subprocess.PIPE)

def normalize_master(source,target,summary):
    import re
    # Linear gain is lossless in time and preserves dynamics. Only use it for
    # programme that fits both the loudness range and true-peak headroom.
    m=re.search(r'I:\s+([-\d.]+) LUFS.*?LRA:\s+([\d.]+) LU.*?Peak:\s+([-\d.]+) dBFS',summary,re.S)
    if m:
        level,lra,peak=map(float,m.groups())
        gain=-16-level
        if -60<=level and lra<=10.9 and peak+gain<=-1.2:
            ff('-i',source,'-af',f'volume={gain}dB:precision=double','-ar',RATE,'-ac',2,'-c:a','flac','-sample_fmt','s32','-compression_level','2',target)
            return {'applied':True,'targetLufs':-16,'truePeakDb':-1,'inputLufs':level,'method':'linear-r128'}
    # For difficult peaks and large dynamic ranges retain the original two passes.
    result=subprocess.run(['ffmpeg','-nostdin','-v','info','-threads','1','-i',str(source),'-af','loudnorm=I=-16:TP=-1:LRA=11:print_format=json','-f','null','-'],check=True,stdout=subprocess.DEVNULL,stderr=subprocess.PIPE,timeout=180)
    text=result.stderr.decode(errors='replace');measured=json.loads(text[text.rfind('{'):text.rfind('}')+1])
    if not math.isfinite(float(measured['input_i'])) or float(measured['input_i'])<-60:
        shutil.copy2(source,target);return {'applied':False,'reason':'near_silence'}
    spec='loudnorm=I=-16:TP=-1:LRA=11:linear=true:'+':'.join(key+'='+measured[value] for key,value in [('measured_I','input_i'),('measured_TP','input_tp'),('measured_LRA','input_lra'),('measured_thresh','input_thresh'),('offset','target_offset')])
    ff('-i',source,'-af',spec,'-ar',RATE,'-ac',2,'-c:a','flac','-sample_fmt','s32','-compression_level','2',target)
    return {'applied':True,'targetLufs':-16,'truePeakDb':-1,'inputLufs':float(measured['input_i'])}

def stationary_background(pcm,levels,present):
    """Conservative veto on boosting a quiet, unchanging floor. Never mute."""
    indices=np.flatnonzero(present)
    if len(indices)<40 or len(indices)<.9*len(levels):
        return False
    lo,hi=np.percentile(levels[present],[10,90])
    if hi-lo>1.8 or hi>-35:
        return False
    # Sample uniformly across the take. Singing should have harmonics, varying
    # pitch, or dynamics, including when the recording level is very low.
    window=np.hanning(4096)
    starts=np.linspace(0,len(pcm)-len(window),min(32,len(indices)//5),dtype=int)
    power=np.abs(np.fft.rfft(np.array([pcm[i:i+len(window)] for i in starts])*window))**2
    power/=np.maximum(power.sum(axis=1,keepdims=True),1.e-20)
    flatness=np.exp(np.mean(np.log(np.maximum(power,1.e-20)),axis=1))*power.shape[1]
    if np.mean(flatness>.38)>=.95:
        return True
    peaks=np.argmax(power,axis=1)
    dominant=np.median(peaks)
    band=np.abs(np.arange(power.shape[1])-dominant)<=2
    if dominant>16 or np.mean(power[:,band].sum(axis=1)>.95)<.95:
        return False
    # A soft pitched note can stay inside the same five bins. Reject the
    # hum hypothesis if its centre moves by even about one hertz.
    centres=power[:,band]@np.flatnonzero(band)/np.maximum(power[:,band].sum(axis=1),1.e-20)
    return bool(np.ptp(centres)*RATE/len(window)<1.)

def balance_tracks(voice,bed,channels,stats,backing_stats):
    """Measure phrases at 20 ms, write *only temporary* mix inputs.
    No gate, no frame-wise clipping and no gain jumps at analysis edges.
    """
    from scipy.ndimage import gaussian_filter1d, maximum_filter1d
    voice_pcm=np.memmap(voice,dtype='<f4',mode='r+')
    bed_pcm=np.memmap(bed,dtype='<f4',mode='r+').reshape(-1,channels)
    def levels(pcm):
        values=[]
        for start in range(0,len(pcm),RATE*10):
            block=pcm[start:start+RATE*10]
            n=len(block)//960
            if n:
                values.extend(np.mean(block[:n*960].reshape(n,-1)**2,axis=1,dtype=np.float64))
        return 10*np.log10(gaussian_filter1d(np.asarray(values or [0.]),3)+1.e-12)
    v=levels(voice_pcm)
    b=levels(bed_pcm)
    ref=float(np.percentile(v,95))
    # An elevated floor in continuous singing must not count as noise.
    floor=max(-65,min(ref-18,max(ref-32,float(np.percentile(v,12))+8)))
    present=(v>floor)&(v>-63)
    reliable=bool(stats['validVoice'] and np.count_nonzero(present)>=min(10,len(v)) and ref>-57)
    background=reliable and stationary_background(voice_pcm,v,present)
    reliable=reliable and not background
    vocal_ref=float(np.percentile(v[present],65)) if reliable else ref
    gain_v=float(np.clip(-19.0-vocal_ref,-12,24)) if reliable else 0.
    gain_b=float(np.clip(-22.0-backing_stats['activeRmsDb'],-18,9))
    weight=np.clip((v-floor)/9,0,1) if reliable else np.zeros_like(v)
    activity=gaussian_filter1d(maximum_filter1d(weight,11),6)
    confidence=gaussian_filter1d(weight,14)
    phrase=gaussian_filter1d(v*weight,14)/np.maximum(.01,confidence)
    lift=gaussian_filter1d(np.clip((vocal_ref-phrase)*.43,-4,4)*np.minimum(1,confidence*4),8)
    # Ease music back under the lead, and return smoothly in instrumental gaps.
    duck=activity*(1.4+np.clip((gaussian_filter1d(b,12)+gain_b+25)*.33,0,2.6))
    def automate(data,curve):
        if not np.any(curve):return
        points=np.arange(len(curve))*960+480
        gains=np.power(10.,curve/20)
        for i in range(0,len(data),RATE*5):
            chunk=data[i:i+RATE*5]
            smooth=np.interp(np.arange(i,i+len(chunk)),points,gains).astype(np.float32)
            chunk*=smooth if data.ndim==1 else smooth[:,None]
        data.flush()
    automate(voice_pcm,lift)
    automate(bed_pcm,-duck)
    report={'method':'phrase-v1','stationaryBackground':background,'voiceDetected':reliable,'voiceReferenceDb':round(vocal_ref,2),
            'maxDuckDb':round(float(np.max(duck)),2),'maxLiftDb':round(float(np.max(lift)),2)}
    if reliable:
        mask=present & (v>=vocal_ref-4) & (b>-50)
        if mask.any():
            report['leadMarginDb']=round(float(np.median((v+gain_v+lift-b-gain_b+duck)[mask])),2)
    return gain_v,gain_b,report

def export(base,p):
    folder=base/'recordings'/p['id'];song=base/'songs'/p['song']
    semitones = p.get('semitones', 0)
    assert type(semitones) is int and -6 <= semitones <= 6, '升降调数值无效'
    if semitones:
        song = song / 'pitch-v1' / str(semitones)
    assert p['ended'],'演唱结束后才能生成录音'
    assert folder.exists(),'录音文件已到期或尚未保存'
    from record_lock import export_lock
    with export_lock(folder):
        return locked_export(p,folder,song)

def duet_offsets(settings,duet):
    # Old clients wrote one common correction. Keep the same effect for them.
    if not duet or settings.get('mode')!='manual' or 'partnerOffsetMs' not in settings:
        return None
    a,b=int(settings['offsetMs']),int(settings['partnerOffsetMs'])
    if max(abs(a),abs(b))>2000:raise ValueError('合唱校时超出范围')
    return a,b


def packet_offset(position,live_ms,track_ms,segment_start):
    return round((position-(live_ms+track_ms)/1000-segment_start)*RATE)


def locked_export(p,folder,song):
    fmt_file=folder/'capture-format.json';fmt=json.loads(fmt_file.read_text()) if fmt_file.exists() else {}
    def source(kind):
        spec=fmt.get(kind,{'format':'s16le','channels':1});name='vocal-original' if kind=='vocal' else 'backing-original'
        return folder/(name+('.f32' if spec['format']=='f32le' else '.pcm')),spec
    raw,vfmt=source('vocal')
    # Long-term lossless FLAC tracks are canonical. Legacy S16 PCM may be an
    # evictable playback cache; if absent, decode FLAC into the private export
    # directory so recording/MV never depends on that cache.
    backing_flac=song/'backing.flac';guide_flac=song/'guide.flac'
    backing_s16=song/'backing.s16';guide_s16=song/'guide.s16'
    if p['desktop']:
        backing,bfmt=source('backing')
    elif backing_flac.exists():
        backing,bfmt=backing_flac,{'format':'s16le','channels':2}
    else:
        backing,bfmt=backing_s16,{'format':'s16le','channels':2}
    timing=folder/'timing.jsonl';settings_file=folder/'alignment-settings.json'
    assert raw.exists() and raw.stat().st_size>0,'这段演唱没有收到有效的录音文件'
    sources=[raw,timing]+([backing] if backing.exists() else [])+([fmt_file] if fmt_file.exists() else [])+([settings_file] if settings_file.exists() else [])
    partner=folder/'partner'
    partner_format=partner/'capture-format.json'
    if partner_format.exists():
        spec=json.loads(partner_format.read_text())['vocal']
        partner_audio=partner/('vocal-original.f32' if spec['format']=='f32le' else 'vocal-original.pcm')
        sources.extend([partner_format,partner_audio,partner/'timing.jsonl'])
    guide=(guide_flac if guide_flac.exists() else guide_s16) if not p['desktop'] else guide_s16
    if guide.exists() and not p['desktop']:sources.append(guide)
    def revision():
        value=[3,ALGORITHM_REVISION,p,[(str(f),f.stat().st_size,f.stat().st_mtime_ns) for f in sources if f.exists()]]
        return hashlib.sha256(json.dumps(value,sort_keys=True).encode()).hexdigest()
    def stamp(f):
        s=f.stat()
        return f'{s.st_size}@{s.st_mtime_ns}'
    stamps={str(f):stamp(f) for f in sources if f.exists()}
    fingerprint=revision();cache=folder/'download-v2'
    songs_prefix=str(folder.parents[1]/'songs')+os.sep
    def cache_usable(old):
        if not isinstance(old,dict) or old.get('version')!=3 or old.get('algorithm')!=ALGORITHM_REVISION or old.get('input')!=p:return False
        if not isinstance(old.get('stamps'),dict):return False
        for name in old.get('files',{}).values():
            if not (cache/name).is_file() or stamp(cache/name)!=old.get('outputs',{}).get(name):return False
        actual={str(f):stamp(f) for f in sources if f.exists()}
        for key,value in old['stamps'].items():
            if key in actual:
                if actual[key]!=value:return False
            elif not key.startswith(songs_prefix) or pathlib.Path(key).exists():
                return False
        return all(key in old['stamps'] for key in actual)
    if (cache/'ready.json').exists():
        try:
            old=json.loads((cache/'ready.json').read_text())
            if cache_usable(old):return old
        except (OSError,ValueError,KeyError,TypeError):pass
    rows=[json.loads(line) for line in timing.read_text().splitlines() if line.strip()]
    segments,cursor=playback_segments(rows,p)
    assert cursor<=RATE*3600,'这段录音过长，请由管理员单独导出'
    temp=pathlib.Path(tempfile.mkdtemp(prefix='master-tmp-',dir=folder));alignment={'appliedMs':0,'confidence':'review','reason':'no_reference'}
    try:
        work_backing=backing;work_guide=guide
        if not p['desktop'] and backing==backing_flac:
            work_backing=temp/'song-backing.s16'
            ff('-i',backing_flac,'-map','0:a:0','-ar',RATE,'-ac',2,'-c:a','pcm_s16le','-f','s16le',work_backing)
        if not p['desktop'] and guide==guide_flac and guide_flac.exists():
            work_guide=temp/'song-guide.s16'
            ff('-i',guide_flac,'-map','0:a:0','-ar',RATE,'-ac',2,'-c:a','pcm_s16le','-f','s16le',work_guide)
        files={'vocal-original.flac':'vocal-original.flac','vocal-original.wav':'vocal-original.wav'}
        ff('-f',vfmt['format'],'-ar',RATE,'-ac',1,'-i',raw,'-c:a','flac','-sample_fmt','s32' if vfmt['format']=='f32le' else 's16','-compression_level','1',temp/'vocal-original.flac','-c:a','pcm_f32le',temp/'vocal-original.wav')
        if p['desktop'] and backing.exists():
            ff('-f',bfmt['format'],'-ar',RATE,'-ac',bfmt['channels'],'-i',backing,'-c:a','flac','-sample_fmt','s32' if bfmt['format']=='f32le' else 's16',temp/'backing.flac');files['backing.flac']='backing.flac'
        if cursor and work_backing.exists():
            tuning=sorted([r for r in rows if r.get('kind')=='event' and r.get('action')=='tuning'],key=lambda r:r['at'])
            initial=next((r.get('initialTuning',{}) for r in rows if r.get('kind')=='event' and r.get('action')=='prepare'),{})
            settings=json.loads(settings_file.read_text()) if settings_file.exists() else {'mode':'auto','offsetMs':0}
            tracks=duet_offsets(settings,partner_format in sources)
            def align(kind,src,spec,target,journal=rows,track_ms=0):
                dtype='<f4' if spec['format']=='f32le' else '<i2';channels=spec.get('channels',1);bps=4 if spec['format']=='f32le' else 2
                packets=list(stable_packets(r for r in journal if r.get('kind')==kind))
                with src.open('rb') as reader,target.open('w+b') as writer:
                    writer.truncate(cursor*4*channels)
                    for seg in segments:
                        for packet in packets:
                            if packet.get('playing') is False or packet['epoch']!=seg['epoch']:continue
                            if packet.get('playing') is not True and not seg['at']<=packet['at']<seg['end']:continue
                            offset_ms=initial.get('offset',0) if kind=='vocal' else 0
                            if kind=='vocal':
                                for event in tuning:
                                    if event['at']>packet['at']:break
                                    offset_ms=event.get('values',{}).get('offset',offset_ms)
                            offset=packet_offset(packet['pos'],offset_ms,track_ms,seg['position']);first,last=max(0,-offset),min(960,seg['samples']-offset)
                            if last<=first:continue
                            reader.seek((packet['seq']*960+first)*channels*bps);data=reader.read((last-first)*channels*bps);values=np.frombuffer(data,dtype=dtype).astype(np.float32)
                            if spec['format']=='s16le':values/=32768
                            writer.seek((seg['start']+offset+first)*channels*4);writer.write(values.astype('<f4',copy=False).tobytes())
            align('vocal',raw,vfmt,temp/'vocal.f32',track_ms=tracks[0] if tracks else 0)
            if partner_format in sources:
                second=[json.loads(line) for line in (partner/'timing.jsonl').read_text().splitlines() if line.strip()]
                align('vocal',partner_audio,spec,temp/'partner.f32',second,tracks[1] if tracks else 0)
                # Both tracks are on the accompaniment clock. A remote monitor
                # or a local guide never goes into the stored performance.
                with (temp/'partner.f32').open('rb') as b,(temp/'vocal.f32').open('r+b') as a:
                    while True:
                        block=a.read(RATE*4)
                        if not block:break
                        mixed=(np.frombuffer(block,dtype='<f4')+np.frombuffer(b.read(len(block)),dtype='<f4'))*np.float32(2**-.5)
                        a.seek(-len(block),1)
                        a.write(mixed.astype('<f4',copy=False).tobytes())
            def assemble(src,spec,target):
                channels=spec['channels'];bps=2 if spec['format']=='s16le' else 4;dtype='<i2' if bps==2 else '<f4'
                with src.open('rb') as reader,target.open('wb') as writer:
                    for seg in segments:
                        reader.seek(round(seg['position']*RATE)*channels*bps);remaining=seg['samples']*channels
                        while remaining:
                            count=min(remaining,32768);data=reader.read(count*bps);values=np.zeros(count,np.float32);read=np.frombuffer(data,dtype=dtype);values[:len(read)]=read
                            if bps==2:values/=32768
                            writer.write(values.astype('<f4',copy=False).tobytes());remaining-=count
            if p['desktop']:align('backing',backing,bfmt,temp/'backing.f32')
            else:assemble(work_backing,bfmt,temp/'backing.f32')
            vocal_stats=signal_stats(temp/'vocal.f32');backing_stats=signal_stats(temp/'backing.f32',bfmt['channels'])
            if tracks:
                alignment={'appliedMs':tracks[0],'partnerAppliedMs':tracks[1],'confidence':'manual','reason':'user_adjustment'}
            elif settings.get('mode')=='manual':alignment={'appliedMs':int(settings['offsetMs']),'confidence':'manual','reason':'user_adjustment'}
            elif settings.get('mode')=='original':alignment={'appliedMs':0,'confidence':'manual','reason':'original_timeline'}
            elif guide.exists() and not p['desktop'] and vocal_stats['validVoice']:
                assemble(work_guide,{'format':'s16le','channels':2},temp/'guide.f32')
                for name,channels in [('vocal',1),('guide',2)]:ff('-f','f32le','-ar',RATE,'-ac',channels,'-i',temp/(name+'.f32'),'-ar',8000,'-ac',1,'-f','f32le',temp/(name+'-8k.f32'))
                alignment=estimate_delay(temp/'vocal-8k.f32',temp/'guide-8k.f32')
            if not vocal_stats['validVoice']:alignment.update(appliedMs=0,confidence='review',reason='no_effective_voice')
            if partner_format in sources:
                alignment['duet']=True
                alignment.setdefault('partnerAppliedMs',alignment['appliedMs'])
            # Both journals already moved independently before mixing.
            delay=0 if tracks else int(alignment['appliedMs']);shifted=temp/'vocal-aligned.f32'
            with (temp/'vocal.f32').open('rb') as reader,shifted.open('wb') as writer:
                advance=round(delay*RATE/1000)
                if advance>0:reader.seek(min(cursor,advance)*4)
                if advance<0:writer.write(bytes(min(cursor,-advance)*4))
                remaining=cursor*4-writer.tell()
                while remaining:
                    chunk=reader.read(min(65536,remaining))
                    if not chunk:chunk=bytes(min(65536,remaining))
                    writer.write(chunk);remaining-=len(chunk)
            ff('-f','f32le','-ar',RATE,'-ac',1,'-i',shifted,'-c:a','flac','-sample_fmt','s32','-compression_level','1',temp/'vocal-aligned.flac');files['vocal-aligned.flac']='vocal-aligned.flac'
            gain_v,gain_b,alignment['balance']=balance_tracks(shifted,temp/'backing.f32',bfmt['channels'],vocal_stats,backing_stats)
            pan='pan=stereo|c0=c0|c1=c1' if bfmt['channels']==2 else 'pan=stereo|c0=c0|c1=c0'
            chain=f'[0:a]highpass=f=65,equalizer=f=2700:t=q:w=1.0:g=1.2,volume={gain_v}dB,acompressor=threshold=0.15:ratio=1.7:attack=18:release=210:knee=2.8,pan=stereo|c0=c0|c1=c0[v];[1:a]{pan},volume={gain_b}dB[b];[v][b]amix=inputs=2:duration=longest:normalize=0,alimiter=limit=0.89125:level=0:attack=5:release=100:latency=1[m]'
            chain+=';[m]asplit=2[save][probe];[probe]ebur128=peak=true:framelog=verbose[stats]'
            args=['-f','f32le','-ar',RATE,'-ac',1,'-i',shifted,'-f','f32le','-ar',RATE,'-ac',bfmt['channels'],'-i',temp/'backing.f32','-filter_complex',chain,'-map','[save]','-ar',RATE,'-ac',2,'-c:a','flac','-sample_fmt','s32','-compression_level','0',temp/'premaster.flac','-map','[stats]','-f','null','-']
            log=subprocess.run(['ffmpeg','-nostdin','-nostats','-y','-v','info','-threads','1','-filter_complex_threads','1',*map(str,args)],check=True,timeout=240,stdout=subprocess.DEVNULL,stderr=subprocess.PIPE)
            alignment['normalization']=normalize_master(temp/'premaster.flac',temp/'mix.flac',log.stderr.decode(errors='replace').split('Summary:')[-1])
            ff('-i',temp/'mix.flac','-c:a','libmp3lame','-b:a','320k',temp/'mix.mp3');files.update({'mix.flac':'mix.flac','mix.mp3':'mix.mp3'})
            alignment.update(vocal=vocal_stats,backing=backing_stats,vocalGainDb=round(gain_v,2),backingGainDb=round(gain_b,2),durationSeconds=cursor/RATE)
        assert fingerprint==revision(),'录音正在补传，请稍后重试'
        ready={'version':3,'algorithm':ALGORITHM_REVISION,'input':p,'stamps':stamps,'outputs':{name:stamp(temp/name) for name in files.values()},'revision':fingerprint,'files':files,'alignment':alignment,'sampleRate':RATE,'masterBits':24}
        cache.mkdir(mode=0o700,exist_ok=True)
        for name in files.values():(temp/name).replace(cache/name)
        (temp/'ready.json').write_text(json.dumps(ready,ensure_ascii=False,indent=2),encoding='utf-8');(temp/'ready.json').replace(cache/'ready.json')
        return ready
    finally:shutil.rmtree(temp)
