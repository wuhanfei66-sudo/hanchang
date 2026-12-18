"""Local safety cases for assistant priority, speaker handoff, and CPU checkpoints."""
import sys,sqlite3,tempfile,unittest,time
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parents[1]/'server'))
from uvr_worker import atomic_json,live_audio_busy
from separation_coordinator import Coordination
from uvr_progress import WindowCache
import numpy as np

class YieldTests(unittest.TestCase):
    def setUp(self):
        d = tempfile.TemporaryDirectory()
        self.addCleanup(d.cleanup)
        self.d = Path(d.name)

    def test_room_load_expires(self):
        now = int(time.time()*1000)
        for a, active, until, expected in [(now,True,0,True),(now,False,now+10000,True),(now-20000,True,0,False),(now,False,0,False)]:
            atomic_json(self.d/'room-load.json',dict(active=active,at=a,deferUntil=until))
            self.assertEqual(live_audio_busy(self.d),expected)

    def test_helper_busy_and_explicit_fallback(self):
        st=self.d/'store.sqlite'
        db=sqlite3.connect(st)
        db.executescript("CREATE TABLE songs(id TEXT,party TEXT,deleted_at INTEGER);INSERT INTO songs VALUES('song','a',NULL)")
        db.close()
        c=Coordination(self.d,st)
        self.addCleanup(c.db.close)
        self.addCleanup(c.store.close)
        n=int(time.time()*1000)
        c.db.execute("INSERT INTO separation_helpers(id,token_hash,party,name,available,last_seen,created) VALUES('h','x','a','pc',0,?,?)",(n,n))
        c.db.execute("INSERT INTO separation_leases(song,worker,run,expires,deadline) VALUES('s2','h','r',?,?)",(n+10000,n+10000))
        self.assertTrue(c.external_helper_available('song',n))
        self.assertFalse(c.external_helper_available('song',n+30000))
        c.db.execute("INSERT INTO separation_handoffs VALUES('song','server',?)",(n+10000,))
        self.assertFalse(c.external_helper_available('song',n))

    def test_desktop_lease_not_just_a_token(self):
        st=self.d/'db.sqlite'
        db=sqlite3.connect(st)
        db.executescript("CREATE TABLE songs(id TEXT,party TEXT,deleted_at INTEGER);INSERT INTO songs VALUES('first','p',NULL),('next','p',NULL),('outside','q',NULL)")
        db.close()
        c=Coordination(self.d,st)
        self.addCleanup(c.db.close)
        self.addCleanup(c.store.close)
        n=int(time.time()*1000)
        c.db.execute("INSERT INTO separation_helpers(id,token_hash,party,name,available,last_seen,created) VALUES('pc','sha','p','pc',0,?,?)",(n,n))
        c.db.execute("INSERT INTO separation_self_claims VALUES('pc','first',?)",(n+100000,))
        self.assertFalse(c.external_helper_available('next',n))
        c.db.execute("INSERT INTO separation_leases(song,worker,run,expires,deadline) VALUES('first','pc','run',?,?)",(n+75000,n+100000))
        self.assertTrue(c.external_helper_available('next',n))
        self.assertIsNone(c.claim('next',lambda:dict(state='queued')))
        self.assertFalse(c.external_helper_available('next',n+23000))
        self.assertFalse(c.external_helper_available('outside',n))
        c.db.execute("DELETE FROM separation_leases")
        self.assertIsNotNone(c.claim('next',lambda:dict(state='queued')))

    def test_long_track_budget_does_not_extend_stall_timeout(self):
        from unittest.mock import patch
        import uvr_worker as w
        self.assertEqual(w.MAX_STALL,600)
        with patch.object(w.os,'name','posix'),patch.object(w.wave,'open') as mock:
            src=mock.return_value.__enter__.return_value
            src.getframerate.return_value=44100
            for length, expected in [(20,7200),(300,9000),(1800,54000),(2100,7200)]:
                src.getnframes.return_value=length*44100
                self.assertEqual(w.cpu_timeout('local.wav'),expected)

    def test_page_hint_is_optional_and_targets_one_cache_file(self):
        from unittest.mock import patch
        import uvr_progress as m
        with (self.d/'private').open('wb') as out, patch.object(m.os,'fdatasync',create=True) as sync, patch.object(m.os,'posix_fadvise',create=True,side_effect=OSError()) as adv, patch.object(m.os,'POSIX_FADV_DONTNEED',4,create=True):
            out.write(b'cache')
            m.release_checkpoint_pages(out,True)
            sync.assert_called_once_with(out.fileno())
            adv.assert_called_once_with(out.fileno(),0,0,4)
        self.assertEqual((self.d/'private').read_bytes(),b'cache')

    def test_window_reuse_invalidates_on_input_and_corruption(self):
        def cache():
            return WindowCache(self.d,'test-source','test-preset','test-model')
        a=np.arange(20,dtype=np.float32).reshape(2,10)
        first=cache()
        value=first.evaluate(a,10,lambda:a*5)
        if not list(self.d.glob('*.f32')):self.skipTest('disk reserve')
        c=cache()
        np.testing.assert_array_equal(value,c.evaluate(a,10,lambda: self.fail('recomputed')))
        self.assertEqual(c.hits,1)
        next(self.d.glob('*.f32')).write_bytes(b'bad')
        np.testing.assert_array_equal(a,cache().evaluate(a,10,lambda:a))
        np.testing.assert_array_equal(a*2,cache().evaluate(a+1,10,lambda:a*2))
        c.clean()
        self.assertFalse(list(self.d.glob('*.f32')))
