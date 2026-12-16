import importlib.util,unittest,math,wave,tempfile,shutil
from pathlib import Path
spec=importlib.util.spec_from_file_location('activity',Path(__file__).resolve().parents[1]/'server/lyric_activity.py');module=importlib.util.module_from_spec(spec);spec.loader.exec_module(module)
class Activity(unittest.TestCase):
    def test_intro_interlude_outro_are_excluded(self):
        levels=[-100]*100+[-24]*40+[-100]*80+[-28]*60+[-100]*100
        value=module.activity_from_levels(levels)
        self.assertEqual(len(value['intervals']),2)
        self.assertAlmostEqual(value['intervals'][0][0],4.95)
        self.assertAlmostEqual(value['intervals'][0][1],7.05)
        self.assertAlmostEqual(value['intervals'][1][0],10.95)
        self.assertGreater(value['confidence'],.35)
    def test_silence_is_not_treated_as_vocal_evidence(self):
        self.assertEqual(module.activity_from_levels([-100]*500)['intervals'],[])
        self.assertEqual(module.activity_from_levels([-100]*500)['confidence'],0)
    def test_original_mix_is_explicitly_weak_evidence(self):
        self.assertLess(module.activity_from_levels([-90]*50+[-20]*100,source='reference-energy')['confidence'],.35)
    @unittest.skipUnless(shutil.which('ffmpeg'),'ffmpeg required')
    def test_real_wave_decode_and_envelope(self):
        import array
        with tempfile.TemporaryDirectory() as folder:
            file=Path(folder)/'reference.wav';samples=array.array('h',(int(12000*math.sin(i*2*math.pi*440/8000)) if 8000<=i<16000 else 0 for i in range(24000)))
            with wave.open(str(file),'wb') as out:out.setnchannels(1);out.setsampwidth(2);out.setframerate(8000);out.writeframes(samples.tobytes())
            value=module.analyse(file,'separated-vocal')
            self.assertEqual(len(value['intervals']),1);self.assertTrue(.8<=value['intervals'][0][0]<=1.1);self.assertTrue(1.9<=value['intervals'][0][1]<=2.2)
