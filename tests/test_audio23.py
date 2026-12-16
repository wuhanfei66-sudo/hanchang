"""Audio checks with synthetic signals only."""
import unittest
import sys
import pathlib
import tempfile
import numpy as np
sys.path.insert(0,str(pathlib.Path(__file__).resolve().parents[1]/'server'))
from record_master import balance_tracks


class TestQuietTracks(unittest.TestCase):
    t=np.arange(48000*4)/48000

    def mix(self,pcm):
        with tempfile.TemporaryDirectory() as folder:
            voice=pathlib.Path(folder)/'voice'
            bed=pathlib.Path(folder)/'backing'
            pcm.astype('<f4').tofile(voice)
            (.1*np.sin(self.t*2*np.pi*330)).astype('<f4').tofile(bed)
            return balance_tracks(voice,bed,1,{'validVoice':True},{'activeRmsDb':-20})

    def test_low_level_unvarying_floor_is_not_amplified(self):
        for sample in [np.random.default_rng(22).normal(0,.00316,len(self.t)),
                       .0045*np.sin(self.t*2*np.pi*120)]:
            gain,_,report=self.mix(sample)
            self.assertTrue(report['stationaryBackground'])
            self.assertEqual((gain,report['maxDuckDb']),(0,0))

    def test_soft_notes_keep_gain_and_ducking(self):
        t=self.t
        for sample in [.0045*np.sin(2*np.pi*(120*t+10*np.sin(1.6*t))),
                       .003*(1+.55*np.sin(t*8))*np.sin(t*2*np.pi*120),
                       .003*np.sin(t*2*np.pi*120)+.0018*np.sin(t*2*np.pi*240)]:
            gain,_,report=self.mix(sample)
            self.assertTrue(report['voiceDetected'])
            self.assertGreater(gain,10)
            self.assertGreater(report['maxDuckDb'],0)


if __name__=='__main__':
    unittest.main()

