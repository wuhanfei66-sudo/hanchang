import unittest, tempfile, pathlib, sys, json, subprocess, hashlib
import numpy as np
sys.path.insert(0,str(pathlib.Path(__file__).resolve().parents[1]/'server'))
from record_master import export,duet_offsets
from media_slot import media_slot,busy

class Dual(unittest.TestCase):
    def test_sync(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=pathlib.Path(tmp);folder=root/'recordings/take';song=root/'songs/song'
            song.mkdir(parents=True); (folder/'partner').mkdir(parents=True)
            rate=48000
            np.zeros((rate*3,2),dtype='<i2').tofile(song/'backing.s16')
            rows=[dict(kind='event',action='play',playing=True,at=1000,position=0,epoch=1),dict(kind='event',action='finish',at=4000)]
            rows+=[dict(kind='vocal',seq=i,epoch=1,at=1000+i*20,pos=i*.02) for i in range(150)]
            originals={}
            for target,at,freq in [(folder,1.12,440),(folder/'partner',.92,880)]:
                src=target/'vocal-original.f32'
                t=np.arange(rate*3)/rate
                a=(np.sin(2*np.pi*freq*t)*.18*((t>=at)&(t<at+.5))).astype('<f4')
                a.tofile(src);originals[src]=src.read_bytes()
                (target/'capture-format.json').write_text(json.dumps(dict(vocal=dict(format='f32le',channels=1))))
                (target/'timing.jsonl').write_text(chr(10).join(map(json.dumps,rows)))
            args=dict(id='take',song='song',ended=4000,duration=3,desktop=False)
            (folder/'alignment-settings.json').write_text(json.dumps(dict(mode='manual',offsetMs=120,partnerOffsetMs=-80)))
            result=export(root,args)
            info=result['alignment']
            self.assertEqual((info['appliedMs'],info['partnerAppliedMs']),(120,-80))
            for f,original in originals.items(): self.assertEqual(f.read_bytes(),original)
            y=np.frombuffer(subprocess.check_output(['ffmpeg','-v','error','-i',str(folder/'download-v2/vocal-aligned.flac'),'-f','f32le','-']),dtype='<f4')
            self.assertEqual(len(y),rate*3)
            nz=np.flatnonzero(abs(y)>.001)
            self.assertLessEqual(abs(nz[0]-rate),2);self.assertLessEqual(abs(nz[-1]-1.5*rate),2)
            peaks=set(np.argsort(abs(np.fft.rfft(y[rate:rate+rate//2])))[-2:]*2)
            self.assertEqual(peaks,{440,880})
            print('DUET 120ms/-80ms -> both start at sample',nz[0],'; end',nz[-1],'; originals unchanged')
    def test_legacy(self):
        self.assertIsNone(duet_offsets(dict(mode='manual',offsetMs=300),True))
        self.assertIsNone(duet_offsets(dict(mode='auto',offsetMs=300,partnerOffsetMs=500),True))
        with self.assertRaises(ValueError):duet_offsets(dict(mode='manual',offsetMs=1,partnerOffsetMs=2001),True)
    def test_admission(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=pathlib.Path(tmp); report=root/'room-load.json'
            report.write_text(json.dumps(dict(at=1500,active=True)))
            self.assertTrue(busy(root,0,1700))
            self.assertFalse(busy(root,0,17000))
            report.write_text(json.dumps(dict(at=2000,active=False,deferUntil=12000)))
            self.assertTrue(busy(root,0,3000))
            self.assertFalse(busy(root,0,12001))
            report.unlink()
            with media_slot(root,0) as a:
                self.assertTrue(a)
                with media_slot(root,0) as b:self.assertFalse(b)
            with media_slot(root,0) as c:self.assertTrue(c)
