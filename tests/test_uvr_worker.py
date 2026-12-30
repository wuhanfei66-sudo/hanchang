"""Private-spool and worker lifecycle tests; no model/numerical imports needed."""
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch
import uuid
import wave

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'server'))
spec = importlib.util.spec_from_file_location('uvr_worker', ROOT / 'server' / 'uvr_worker.py')
worker = importlib.util.module_from_spec(spec)
spec.loader.exec_module(worker)

FAKE_ENGINE = '''import argparse, hashlib, json, pathlib, sys, wave
p=argparse.ArgumentParser();p.add_argument('source');p.add_argument('output');p.add_argument('--model');p.add_argument('--config');p.add_argument('--threads');a=p.parse_args()
out=pathlib.Path(a.output);out.mkdir(exist_ok=True)
attempt=out/'attempts';attempt.write_text(str(int(attempt.read_text())+1) if attempt.exists() else '1')
print(json.dumps({'stage':'separating','progress':.4}),file=sys.stderr,flush=True)
source=pathlib.Path(a.source)
with wave.open(str(source),'rb') as original:
 frames=original.getnframes();data=original.readframes(frames)
for name in ('backing.wav','guide.wav'):
 with wave.open(str(out/name),'wb') as f:
  f.setnchannels(2);f.setsampwidth(2);f.setframerate(44100);f.writeframes(data)
(out/'separation.json').write_text(json.dumps({'model_sha256':'8289784cda38543ff431add4070662813311a8cccfc0112ca82f76d9dba2b4ca','source_sha256':hashlib.sha256(source.read_bytes()).hexdigest(),'frames':frames}))
'''


class WorkerTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.data = Path(self.tmp.name)
        self.song = str(uuid.uuid4())
        self.folder = self.data / 'songs' / self.song
        self.folder.mkdir(parents=True)
        self.source = self.folder / 'separation-source.wav'
        with wave.open(str(self.source), 'wb') as f:
            f.setnchannels(2)
            f.setsampwidth(2)
            f.setframerate(44100)
            f.writeframes(b'\0\0\0\0' * 4410)
        self.script = self.data / 'fake-engine.py'
        self.script.write_text(FAKE_ENGINE, encoding='utf-8')
        self.config = self.data / 'settings.json'
        self.config.write_text('{}', encoding='utf-8')
        self.subject = worker.Worker(self.data, sys.executable, self.data / 'model.onnx', self.script, self.config)
        self.addCleanup(self.subject.coordination.db.close)
        self.job = {'version': 1, 'song': self.song, 'state': 'queued', 'created': 1, 'inputSha256': worker.digest(self.source)}
        self.file = self.subject.queue / (self.song + '.json')
        worker.atomic_json(self.file, self.job)

    def test_queue_identifiers_cannot_supply_paths(self):
        for value in ('../../secret', '/root/key', 'uuid', self.song.upper(), self.song + '/other'):
            with self.subTest(value=value), self.assertRaises(ValueError):
                worker.paths(self.data, value)

    def test_running_is_failed_on_restart_and_queued_survives(self):
        self.job['state'] = 'running'
        worker.atomic_json(self.file, self.job)
        another = str(uuid.uuid4())
        worker.atomic_json(self.subject.queue / (another + '.json'), {'version': 1, 'song': another, 'state': 'queued', 'created': 2})
        self.subject.recover()
        jobs = dict((value['song'], value) for _, value in self.subject.queue_files())
        self.assertEqual(jobs[self.song]['state'], 'failed')
        self.assertIn('中断', jobs[self.song]['error'])
        self.assertTrue(jobs[self.song]['retryable'])
        self.assertEqual(jobs[another]['state'], 'queued')

    def test_mismatched_input_fails_without_starting_engine(self):
        self.job['inputSha256'] = '0' * 64
        worker.atomic_json(self.file, self.job)
        self.subject.run_job(self.file, self.job)
        result = worker.read_json(self.file)
        self.assertEqual(result['state'], 'failed')
        self.assertFalse(result['retryable'])
        self.assertIsNone(self.subject.child)
        self.assertFalse((self.folder / 'separated' / 'attempts').exists())

    def test_low_disk_waits_without_spending_retry_and_resumes(self):
        with patch.object(worker.shutil, 'disk_usage', return_value=type('Usage', (), {'free': 1})()):
            self.subject.run_job(self.file, self.job)
        result = worker.read_json(self.file)
        self.assertEqual(result['state'], 'waiting_space')
        self.assertEqual(result['errorCode'], 'low_disk')
        self.assertTrue(result['retryable'])
        self.assertNotIn('error', result)
        self.assertEqual(result['spaceStage'], 'waiting')
        self.assertFalse((self.folder / 'separated' / 'attempts').exists())
        with patch.object(worker.shutil, 'disk_usage', return_value=type('Usage', (), {'free': 50 * 1024 ** 3})()):
            self.assertTrue(self.subject.retry_waiting_space(self.file, result))
        resumed = worker.read_json(self.file)
        self.assertEqual(resumed['state'], 'queued')
        self.assertEqual(resumed['spaceStage'], 'resuming')

    def test_deleted_song_never_starts_engine(self):
        (self.folder / '.deleted').write_text('removed')
        self.subject.run_job(self.file, self.job)
        self.assertEqual(worker.read_json(self.file)['state'], 'cancelled')
        self.assertFalse((self.folder / 'separated' / 'attempts').exists())

    @unittest.skipUnless(os.name == 'posix', 'supervisor uses Linux selectable pipes')
    def test_stalled_progress_is_terminated_and_recoverable(self):
        self.script.write_text('import time;time.sleep(30)', encoding='utf-8')
        with patch.object(worker, 'MIN_FREE', 0), patch.object(worker, 'MAX_STALL', 0.01):
            self.subject.run_job(self.file, self.job)
        result = worker.read_json(self.file)
        self.assertEqual(result['state'], 'failed')
        self.assertTrue(result['retryable'])
        self.assertIn('没有进度', result['error'])

    @unittest.skipUnless(os.name == 'posix', 'supervisor uses Linux selectable pipes')
    def test_deletion_during_processing_stops_child(self):
        self.script.write_text("import pathlib,time;pathlib.Path(" + repr(str(self.folder / '.deleted')) + ").write_text('deleted');time.sleep(30)", encoding='utf-8')
        with patch.object(worker, 'MIN_FREE', 0):
            self.subject.run_job(self.file, self.job)
        self.assertEqual(worker.read_json(self.file)['state'], 'cancelled')
        self.assertIsNone(self.subject.child)

    @unittest.skipUnless(os.name == 'posix', 'supervisor uses Linux selectable pipes')
    def test_success_validated_cache_and_config_change_reexecutes(self):
        with patch.object(worker, 'MIN_FREE', 0):
            self.subject.run_job(self.file, self.job)
            first = worker.read_json(self.file)
            self.assertEqual(first['state'], 'ready')
            self.assertEqual(first['progress'], 1)
            self.assertTrue((self.folder / 'separated' / 'worker-cache.json').is_file())
            self.job['state'] = 'queued'
            worker.atomic_json(self.file, self.job)
            self.subject.run_job(self.file, self.job)
            self.assertTrue(worker.read_json(self.file)['cached'])
            self.assertEqual((self.folder / 'separated' / 'attempts').read_text(), '1')
            self.config.write_text('{"changed":true}', encoding='utf-8')
            self.job['state'] = 'queued'
            worker.atomic_json(self.file, self.job)
            self.subject.run_job(self.file, self.job)
            self.assertEqual(worker.read_json(self.file)['state'], 'ready')
            self.assertEqual((self.folder / 'separated' / 'attempts').read_text(), '2')

    @unittest.skipUnless(os.name == 'posix', 'supervisor uses Linux selectable pipes')
    def test_failed_engine_does_not_mark_ready_or_expose_diagnostics(self):
        self.script.write_text("import sys;print('private diagnostic token');sys.exit(1)", encoding='utf-8')
        with patch.object(worker, 'MIN_FREE', 0):
            self.subject.run_job(self.file, self.job)
        result = worker.read_json(self.file)
        self.assertEqual(result['state'], 'failed')
        self.assertNotIn('private diagnostic', result['error'])
        self.assertIn('private diagnostic', (self.folder / 'separation.log').read_text())

    @unittest.skipUnless(os.name == 'posix', 'supervisor uses Linux selectable pipes')
    def test_timeout_terminates_child_and_heartbeat_is_idle(self):
        self.script.write_text('import time;time.sleep(30)', encoding='utf-8')
        with patch.object(worker, 'MIN_FREE', 0), patch.object(worker, 'MAX_TIMEOUT', 0.01):
            self.subject.run_job(self.file, self.job)
        result = worker.read_json(self.file)
        self.assertEqual(result['state'], 'failed')
        self.assertIn('超时', result['error'])
        self.assertEqual(worker.read_json(self.subject.queue / 'worker.json')['state'], 'idle')


    @unittest.skipUnless(os.name == 'posix', 'supervisor uses Linux selectable pipes')
    def test_reset_during_processing_stops_without_overwriting_new_job(self):
        fresh = dict(self.job, state='queued', created=self.job['created'] + 1)
        db_path = str(self.subject.queue / 'coordination.sqlite')
        script = (
            "import pathlib, sqlite3, time\n"
            f"db = sqlite3.connect({db_path!r})\n"
            f"db.execute('DELETE FROM separation_leases WHERE song=?', ({self.song!r},))\n"
            "db.commit(); db.close()\n"
            f"pathlib.Path({str(self.file)!r}).write_text({json.dumps(fresh)!r}, encoding='utf-8')\n"
            "time.sleep(30)\n"
        )
        self.script.write_text(script, encoding='utf-8')
        with patch.object(worker, 'MIN_FREE', 0):
            self.subject.run_job(self.file, self.job)
        self.assertIsNone(self.subject.child)
        result = worker.read_json(self.file)
        self.assertEqual(result['state'], 'queued')
        self.assertEqual(result['created'], fresh['created'])
        self.assertFalse((self.folder / 'separated' / 'worker-cache.json').exists())


if __name__ == '__main__':
    unittest.main()
