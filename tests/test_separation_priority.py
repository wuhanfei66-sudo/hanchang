"""Priority rules for server CPU separation and external helper devices."""
import os
from pathlib import Path
import sqlite3
import sys
import tempfile
import time
import unittest
import uuid

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'server'))
from separation_coordinator import Coordination
import uvr_worker


class SeparationPriorityTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.data = Path(self.tmp.name) / 'data'
        self.queue = self.data / 'uvr-jobs'
        self.queue.mkdir(parents=True)
        self.song = str(uuid.uuid4())
        self.party = str(uuid.uuid4())
        self.main_db = self.data / 'han-sing.sqlite'
        main = sqlite3.connect(self.main_db)
        main.execute('CREATE TABLE songs (id TEXT PRIMARY KEY, party TEXT, status TEXT, deleted_at INTEGER)')
        main.execute('INSERT INTO songs VALUES (?,?,?,NULL)', (self.song, self.party, 'queued'))
        main.commit()
        main.close()
        self.coord = Coordination(self.queue, self.main_db)
        self.addCleanup(self.close_coord)

    def close_coord(self):
        try:
            self.coord.db.close()
        finally:
            if getattr(self.coord, 'store', None) is not None:
                self.coord.store.close()

    def close_worker(self, worker):
        try:
            worker.coordination.db.close()
        finally:
            if getattr(worker.coordination, 'store', None) is not None:
                worker.coordination.store.close()

    def job(self):
        return {'version': 1, 'song': self.song, 'state': 'queued', 'created': 1, 'inputSha256': 'a' * 64}

    def helper(self, available, age_ms):
        now = int(time.time() * 1000)
        self.coord.db.execute(
            'INSERT INTO separation_helpers(id,token_hash,party,name,created,available,last_seen) VALUES(?,?,?,?,?,?,?)',
            (str(uuid.uuid4()), uuid.uuid4().hex, self.party, '测试设备', now, available, now - age_ms))

    def test_available_external_helper_takes_priority_over_server_claim(self):
        self.helper(1, 0)
        self.assertIsNone(self.coord.claim(self.song, self.job))

    def test_offline_or_busy_helper_lets_server_claim_as_fallback(self):
        self.helper(0, 1000)
        claimed = self.coord.claim(self.song, self.job)
        self.assertIsNotNone(claimed)

    def test_stale_helper_availability_does_not_block_server(self):
        self.helper(1, 60000)
        self.assertIsNotNone(self.coord.claim(self.song, self.job))

    def test_recent_main_priority_marker_makes_worker_yield(self):
        marker = self.data / '.main-media-priority'
        marker.write_text('now')
        self.assertTrue(uvr_worker.main_priority_pending(self.data))
        old = time.time() - uvr_worker.MAIN_PRIORITY_TTL - 1
        os.utime(marker, (old, old))
        self.assertFalse(uvr_worker.main_priority_pending(self.data))

    def test_worker_does_not_start_while_main_priority_marker_is_fresh(self):
        (self.data / '.main-media-priority').write_text('now')
        worker = uvr_worker.Worker(self.data)
        self.addCleanup(self.close_worker, worker)
        file = worker.queue / (self.song + '.json')
        job = self.job()
        uvr_worker.atomic_json(file, job)
        self.assertFalse(worker.run_job(file, job))
        self.assertEqual(uvr_worker.read_json(file)['state'], 'queued')

    def test_worker_does_not_start_while_eligible_helper_is_available(self):
        self.helper(1, 0)
        worker = uvr_worker.Worker(self.data)
        self.addCleanup(self.close_worker, worker)
        file = worker.queue / (self.song + '.json')
        job = self.job()
        uvr_worker.atomic_json(file, job)
        self.assertFalse(worker.run_job(file, job))
        self.assertEqual(uvr_worker.read_json(file)['state'], 'queued')


if __name__ == '__main__':
    unittest.main()
