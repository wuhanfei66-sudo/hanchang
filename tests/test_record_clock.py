from pathlib import Path
import sys, unittest
sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'server'))
from record_timeline import stable_packets

class Clock(unittest.TestCase):
    def test_continuity(self):
        rows=[dict(seq=i,epoch=1,playing=True,captureFrame=i*960,pos=i*.02+(i%3-1)*.001) for i in range(9000)]
        fixed=list(stable_packets(reversed(rows)))
        def bad(x):
            return sum(abs(round((b['pos']-a['pos'])*48000)-960) for a,b in zip(x,x[1:]))
        self.assertEqual(bad(fixed),0)
        self.assertGreater(bad(rows),500000)
        print('sum abs sample discontinuity',bad(rows),bad(fixed))
    def test_timestamp_spikes_and_bt_latency_changes(self):
        rows=[dict(seq=i,epoch=2,playing=True,captureFrame=480+i*960,deviceDelayMs=449+i%14,
                   pos=i*.02+(.410 if i%23==0 else -.340 if i%17==0 else .002*(i%3-1))) for i in range(14000)]
        x=list(stable_packets(rows))
        self.assertLess(abs(x[0]['pos']),.003)
        self.assertEqual(sum(round((b['pos']-a['pos'])*48000)!=960 for a,b in zip(x,x[1:])),0)
    def test_real_gaps_and_timing_changes(self):
        for special in [dict(seq=4),dict(epoch=2),dict(playing=False),dict(captureFrame=None)]:
            rows=[dict(seq=i,epoch=1,playing=True,captureFrame=i*960,pos=i*.02+(i%3-1)*.001) for i in range(3)]
            rows[-1].update(special)
            self.assertEqual(list(stable_packets(rows)),rows)
if __name__=='__main__': unittest.main()
