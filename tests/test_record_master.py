import sys,pathlib,tempfile,unittest,json,subprocess,hashlib
sys.path.insert(0,str(pathlib.Path(__file__).resolve().parents[1]/'server'))
import numpy as np
from record_alignment import estimate_delay,signal_stats
from record_master import export


class ReferenceAlignment(unittest.TestCase):
    def test_known_positive_and_negative_delay(self):
        rng=np.random.default_rng(918);rate=8000;n=rate*24;t=np.arange(n)/rate
        notes=rng.integers(48,78,96);frequency=440*2**((notes[np.minimum((t*4).astype(int),95)]-69)/12)
        phase=np.cumsum(2*np.pi*frequency/rate);envelope=np.sin(np.pi*((t*4)%1))**2
        guide=((np.sin(phase)+.3*np.sin(phase*2))*envelope*.2).astype('<f4')
        with tempfile.TemporaryDirectory() as tmp:
            root=pathlib.Path(tmp);guide.tofile(root/'guide.f32')
            for delay in (100,400,500,-200):
                shift=round(delay*rate/1000);vocal=np.zeros_like(guide)
                if shift>0:vocal[shift:]=guide[:-shift]
                else:vocal[:shift]=guide[-shift:]
                vocal+=(rng.normal(size=n)*.003).astype('<f4');vocal.tofile(root/'vocal.f32')
                result=estimate_delay(root/'vocal.f32',root/'guide.f32')
                self.assertEqual(result['confidence'],'high',result)
                self.assertLessEqual(abs(result['appliedMs']-delay),10,result)
                corrected=np.zeros_like(vocal)
                if shift>0:corrected[:-shift]=vocal[shift:]
                else:corrected[-shift:]=vocal[:shift]
                corrected.tofile(root/'corrected.f32')
                self.assertEqual(estimate_delay(root/'corrected.f32',root/'guide.f32')['appliedMs'],0)

    def test_silence_and_unrelated_noise_are_not_fabricated(self):
        rng=np.random.default_rng(2)
        with tempfile.TemporaryDirectory() as tmp:
            root=pathlib.Path(tmp);np.zeros(48000,dtype='<f4').tofile(root/'silence.f32')
            (rng.normal(size=48000)*.05).astype('<f4').tofile(root/'noise.f32')
            result=estimate_delay(root/'silence.f32',root/'noise.f32')
            self.assertEqual(result['appliedMs'],0);self.assertEqual(result['confidence'],'review')
            self.assertFalse(signal_stats(root/'silence.f32')['validVoice'])


def decode(file,channels=1):
    return np.frombuffer(subprocess.check_output(['ffmpeg','-v','error','-i',str(file),'-f','f32le','-ac',str(channels),'-']),dtype='<f4')


def probe(file):
    return json.loads(subprocess.check_output(['ffprobe','-v','error','-show_streams','-of','json',str(file)]))['streams'][0]


class LosslessMaster(unittest.TestCase):
    def test_float_original_is_bit_exact_and_seek_wait_is_removed(self):
        with tempfile.TemporaryDirectory() as tmp:
            base=pathlib.Path(tmp);folder=base/'recordings'/'take';song=base/'songs'/'song';folder.mkdir(parents=True);song.mkdir(parents=True)
            t=np.arange(96000)/48000;voice=(.08*np.sin(2*np.pi*440*t)).astype('<f4');voice[0]=1.25;voice.tofile(folder/'vocal-original.f32')
            original=hashlib.sha256((folder/'vocal-original.f32').read_bytes()).hexdigest()
            (folder/'capture-format.json').write_text(json.dumps({'vocal':{'format':'f32le','channels':1}}))
            backing=np.zeros((192000,2),dtype='<i2');backing[:,0]=(2000*np.sin(2*np.pi*220*np.arange(192000)/48000)).astype('<i2');backing[:,1]=(1800*np.sin(2*np.pi*330*np.arange(192000)/48000)).astype('<i2');backing.tofile(song/'backing.s16')
            rows=[{'kind':'event','action':'play','playing':True,'at':100700,'position':0,'epoch':2}, {'kind':'event','action':'seek','playing':True,'issuedAt':101700,'at':102400,'position':2,'epoch':3}, {'kind':'event','action':'finish','at':103400}]
            for seq in range(100):
                part=seq//50;within=seq%50;rows.append({'kind':'vocal','seq':seq,'epoch':2+part,'at':(100700 if not part else 102400)+within*20,'pos':part*2+within*.02})
            (folder/'timing.jsonl').write_text('\n'.join(map(json.dumps,rows)))
            args={'id':'take','song':'song','ended':103400,'duration':4,'desktop':False};result=export(base,args);cache=folder/'download-v2'
            self.assertEqual(result['alignment']['durationSeconds'],2)
            np.testing.assert_array_equal(decode(cache/'vocal-original.wav'),voice)
            for name in ('mix.flac','vocal-aligned.flac'):
                info=probe(cache/name);self.assertEqual(info['sample_rate'],'48000');self.assertEqual(info['bits_per_raw_sample'],'24')
            self.assertEqual(probe(cache/'mix.flac')['channels'],2)
            self.assertEqual(len(decode(cache/'mix.flac',2)),192000)
            before=(cache/'mix.flac').stat().st_mtime_ns;self.assertEqual(export(base,args)['revision'],result['revision']);self.assertEqual((cache/'mix.flac').stat().st_mtime_ns,before)
            self.assertEqual(hashlib.sha256((folder/'vocal-original.f32').read_bytes()).hexdigest(),original)

    def test_stereo_desktop_capture_and_manual_alignment(self):
        with tempfile.TemporaryDirectory() as tmp:
            base=pathlib.Path(tmp);folder=base/'recordings'/'desktop';folder.mkdir(parents=True)
            n=96000;t=np.arange(n)/48000;voice=np.zeros(n,dtype='<f4');voice[24000:24480]=.2
            voice.tofile(folder/'vocal-original.f32');backing=np.stack((.05*np.sin(2*np.pi*240*t),.07*np.sin(2*np.pi*420*t)),axis=1).astype('<f4');backing.tofile(folder/'backing-original.f32')
            (folder/'capture-format.json').write_text(json.dumps({'vocal':{'format':'f32le','channels':1},'backing':{'format':'f32le','channels':2}}))
            (folder/'alignment-settings.json').write_text(json.dumps({'mode':'manual','offsetMs':100}))
            rows=[{'kind':'event','action':'prepare','desktop':True,'playing':True,'epoch':1,'at':1000,'position':0}]
            for seq in range(100):
                for kind in ('vocal','backing'):rows.append({'kind':kind,'seq':seq,'epoch':1,'at':1000+seq*20,'pos':seq*.02})
            rows.append({'kind':'event','action':'finish','at':3000});(folder/'timing.jsonl').write_text('\n'.join(map(json.dumps,rows)))
            result=export(base,{'id':'desktop','song':'song','ended':3000,'duration':3600,'desktop':True});cache=folder/'download-v2'
            self.assertEqual(result['alignment']['appliedMs'],100)
            self.assertEqual(probe(cache/'backing.flac')['channels'],2)
            np.testing.assert_allclose(decode(cache/'backing.flac',2).reshape(-1,2),backing,atol=1.3e-7)
            self.assertEqual(np.argmax(decode(cache/'vocal-aligned.flac')),19200)


    def test_flac_only_song_and_frozen_export(self):
        with tempfile.TemporaryDirectory() as tmp:
            base=pathlib.Path(tmp);folder=base/'recordings'/'take';song=base/'songs'/'song';folder.mkdir(parents=True);song.mkdir(parents=True)
            t=np.arange(96000)/48000;voice=(.08*np.sin(2*np.pi*440*t)).astype('<f4');voice.tofile(folder/'vocal-original.f32')
            (folder/'capture-format.json').write_text(json.dumps({'vocal':{'format':'f32le','channels':1}}))
            for track,freq in (('backing','220'),('guide','330')):
                subprocess.run(['ffmpeg','-nostdin','-v','error','-y','-f','lavfi','-i',f'sine=frequency={freq}:sample_rate=48000:duration=2',
                    '-af','volume=0.1,pan=stereo|c0=c0|c1=c0','-ar','48000','-ac','2','-c:a','flac','-sample_fmt','s16',str(song/(track+'.flac'))],check=True)
            rows=[{'kind':'event','action':'play','playing':True,'at':100700,'position':0,'epoch':2}]
            for seq in range(100):rows.append({'kind':'vocal','seq':seq,'epoch':2,'at':100700+seq*20,'pos':seq*.02})
            rows.append({'kind':'event','action':'finish','at':102700});(folder/'timing.jsonl').write_text('\n'.join(map(json.dumps,rows)))
            args={'id':'take','song':'song','ended':102700,'duration':4,'desktop':False}
            result=export(base,args);cache=folder/'download-v2'
            self.assertEqual(result['version'],3)
            self.assertTrue((cache/'mix.flac').is_file())
            self.assertFalse((song/'backing.s16').exists());self.assertFalse((song/'guide.s16').exists())
            self.assertIn(str(song/'backing.flac'),result['stamps']);self.assertIn(str(song/'guide.flac'),result['stamps'])
            before=(cache/'mix.flac').stat().st_mtime_ns
            import shutil;shutil.rmtree(song)
            frozen=export(base,args)
            self.assertEqual(frozen['revision'],result['revision'])
            self.assertEqual((cache/'mix.flac').stat().st_mtime_ns,before)


if __name__=='__main__':unittest.main(verbosity=2)
