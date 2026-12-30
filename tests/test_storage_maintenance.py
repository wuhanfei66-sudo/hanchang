import importlib.util
import json
import os
import pathlib
import sqlite3
import tempfile
import unittest
import uuid

ROOT = pathlib.Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location('storage_maintenance', ROOT / 'server' / 'storage-maintenance.py')
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)

HOUR = 3600000
SCHEMA = """
CREATE TABLE songs(id TEXT PRIMARY KEY, party TEXT, owner TEXT, title TEXT, status TEXT, detail TEXT DEFAULT '',
 original TEXT, filename TEXT, reference TEXT, lyrics TEXT DEFAULT '', timed TEXT DEFAULT '[]', duration REAL DEFAULT 0,
 sha256 TEXT, created INTEGER, source_mode TEXT DEFAULT 'backing', guide_ready INTEGER DEFAULT 0,
 deleted_at INTEGER, deleted_by TEXT, processing_retries INTEGER DEFAULT 0, retry_at INTEGER DEFAULT 0,
 lyric_language TEXT DEFAULT 'auto', artist TEXT DEFAULT '', tags TEXT DEFAULT '', alignment_retries INTEGER DEFAULT 0,
 auto_lyrics INTEGER DEFAULT 0);
CREATE TABLE performances(id TEXT PRIMARY KEY, party TEXT, user TEXT, song TEXT, status TEXT, started INTEGER, ended INTEGER, manifest TEXT DEFAULT '{}', recording_deleted_at INTEGER, semitones INTEGER DEFAULT 0);
CREATE TABLE queue(id TEXT PRIMARY KEY, party TEXT, user TEXT, song TEXT, position INTEGER);
CREATE TABLE recording_movies(performance TEXT, layout TEXT, status TEXT, requested INTEGER, updated INTEGER, PRIMARY KEY(performance, layout));
CREATE TABLE settings(key TEXT PRIMARY KEY, value TEXT);
"""


def flac_bytes(frames, rate=48000, channels=2, bits=16):
    head = bytearray(42)
    head[0:4] = b'fLaC'
    head[4] = 0
    raw = (rate << 44) | ((channels - 1) << 41) | ((bits - 1) << 36) | frames
    head[18:26] = raw.to_bytes(8, 'big')
    return bytes(head) + b'\0' * 32


def m4a_bytes():
    b = bytearray(5000)
    b[4:8] = b'ftyp'
    b[100:104] = b'moov'
    return bytes(b)


def wav_bytes(frames, rate=44100):
    import struct
    data = bytes(frames * 4)
    return b'RIFF' + struct.pack('<I', 36 + len(data)) + b'WAVEfmt ' + struct.pack('<IHHIIHH', 16, 1, 2, rate, rate * 4, 4, 16) + b'data' + struct.pack('<I', len(data)) + data


class StorageMaintenanceTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = pathlib.Path(self.temp.name)
        (self.root / 'songs').mkdir()
        (self.root / 'recordings').mkdir()
        (self.root / 'uvr-jobs').mkdir()
        (self.root / 'storage').mkdir()
        self.db = sqlite3.connect(self.root / 'han-sing.sqlite')
        self.db.row_factory = sqlite3.Row
        self.db.executescript(SCHEMA)
        self.addCleanup(self.db.close)
        self.now = 1800000000000

    def song(self, status='ready', deleted_at=None, duration=1.0, lyrics='一句歌词', timed='[]', reference=None, folder=True):
        sid = str(uuid.uuid4())
        if deleted_at is not None and status == 'ready':
            status = 'deleted'
        folder_path = self.root / 'songs' / sid
        if folder:
            folder_path.mkdir()
            (folder_path / 'original.mp3').write_bytes(b'o' * 64)
        self.db.execute("INSERT INTO songs(id,party,owner,title,status,original,filename,reference,lyrics,timed,duration,created,source_mode,guide_ready,deleted_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                        (sid, 'party', 'owner', '歌曲' + sid[:4], status, str(folder_path / 'original.mp3'), 'original.mp3', reference, lyrics, timed, duration, self.now - 10 * HOUR, 'original', 1 if reference else 0, deleted_at))
        return sid, folder_path

    def healthy_song(self, duration=1.0):
        sid, folder = self.song(duration=duration, lyrics='歌词')
        frames = round(duration * 48000)
        for track in ('backing', 'guide'):
            (folder / (track + '.flac')).write_bytes(flac_bytes(frames))
            (folder / (track + '.m4a')).write_bytes(m4a_bytes())
        (folder / 'separation-source.flac').write_bytes(flac_bytes(44100, 44100))
        ref = str(folder / 'separation-source.flac')
        self.db.execute('UPDATE songs SET reference=?,guide_ready=1 WHERE id=?', (ref, sid))
        self.db.commit()
        return sid, folder, ref

    def test_recycle_24h_boundaries_dependencies_tombstone_and_idempotence(self):
        old, old_folder = self.song(lyrics='', deleted_at=self.now - 23 * HOUR)
        exactly, exactly_folder = self.song(deleted_at=self.now - 24 * HOUR)
        self.db.execute("INSERT INTO performances(id,party,user,song,status,started,ended) VALUES(?,?,?,?,?,?,?)", (str(uuid.uuid4()), 'p', 'u', exactly, 'ended', self.now - HOUR, self.now - HOUR))
        expired, expired_folder = self.song(deleted_at=self.now - 25 * HOUR)
        held, held_folder = self.song(deleted_at=self.now - 25 * HOUR)
        perf = str(uuid.uuid4())
        self.db.execute("INSERT INTO performances(id,party,user,song,status,started,ended) VALUES(?,?,?,?,?,?,?)", (perf, 'p', 'u', held, 'ended', self.now - 10 * HOUR, self.now - 10 * HOUR))
        (self.root / 'recordings' / perf).mkdir()
        (self.root / 'recordings' / perf / 'vocal-original.f32').write_bytes(b'voice')
        self.db.commit()
        report = m.recycle(self.root, self.db, self.now, apply=True)
        self.assertEqual(report['deleted'], 2)
        self.assertTrue(old_folder.exists(), 'deleted 23 hours ago must stay')
        self.assertFalse(exactly_folder.exists())
        self.assertEqual(self.db.execute('SELECT status FROM songs WHERE id=?', (exactly,)).fetchone()['status'], 'purged')
        row = self.db.execute('SELECT * FROM songs WHERE id=?', (exactly,)).fetchone()
        self.assertIsNone(row['original']); self.assertIsNone(row['reference'])
        self.assertEqual(self.db.execute('SELECT COUNT(*) FROM performances WHERE song=?', (exactly,)).fetchone()[0], 1, 'history kept')
        self.assertFalse(expired_folder.exists())
        self.assertIsNone(self.db.execute('SELECT id FROM songs WHERE id=?', (expired,)).fetchone())
        self.assertTrue(held_folder.exists())
        self.assertTrue(any(x['song'] == held and 'active-recording' in x['reason'] for x in report['skipped']))
        self.assertEqual(m.recycle(self.root, self.db, self.now, apply=True)['deleted'], 0)
        self.assertTrue(old_folder.exists())

    def test_recycle_reports_dry_run_and_idempotent_missing_folder(self):
        sid2, folder2 = self.song(deleted_at=self.now - 25 * HOUR)
        preview = m.recycle(self.root, self.db, self.now, apply=False)
        self.assertEqual(preview['deleted'], 1)
        self.assertTrue(folder2.exists())
        apply = m.recycle(self.root, self.db, self.now, apply=True)
        self.assertEqual(apply['deleted'], 1)
        self.assertFalse(folder2.exists())
        # Second pass is a no-op even with the row already retired.
        self.assertEqual(m.recycle(self.root, self.db, self.now, apply=True)['deleted'], 0)

    @unittest.skipIf(os.name == 'nt', 'symlink creation needs extra Windows privilege')
    def test_recycle_rejects_symlink(self):
        sid = str(uuid.uuid4())
        outside = self.root / 'outside'; outside.mkdir(); (outside / 'keep').write_text('keep')
        (self.root / 'songs' / sid).symlink_to(outside, target_is_directory=True)
        self.db.execute("INSERT INTO songs(id,party,owner,title,status,created,deleted_at) VALUES(?,?,?,?,?,?,?)", (sid, 'p', 'u', 'x', 'deleted', self.now, self.now - 25 * HOUR))
        self.db.commit()
        report = m.recycle(self.root, self.db, self.now, apply=True)
        self.assertEqual(report['deleted'], 0)
        self.assertEqual(report['skipped'][0]['reason'], 'unsafe:folder-symlink')
        self.assertTrue((outside / 'keep').exists())

    def test_intermediate_cleanup_requires_healthy_tracks_and_is_idempotent(self):
        sid, folder, ref = self.healthy_song(1.0)
        (folder / 'separated').mkdir()
        (folder / 'separated' / 'backing.wav').write_bytes(wav_bytes(44100))
        (folder / 'separated' / 'guide.wav').write_bytes(wav_bytes(44100))
        (folder / 'separated' / 'worker-cache.json').write_text('{}')
        (folder / 'decoded.audio').write_text('temp')
        slice_dir = folder / 'lyric-v2' / 'pauses-0-round-1-vocal-0-1-0'
        slice_dir.mkdir(parents=True)
        (slice_dir / 'reference.wav').write_bytes(b'temp')
        (folder / 'backing-envelope.pcm').write_bytes(b'env')
        (folder / 'separation-source.wav').write_bytes(wav_bytes(44100))
        (folder / 'separation-source.wav').write_bytes(wav_bytes(44100))
        self.db.execute('UPDATE songs SET original=? WHERE id=?', (str(folder / 'original.mp3'), sid))
        self.db.commit()
        (self.root / 'uvr-jobs' / (sid + '.json')).write_text(json.dumps({'song': sid, 'state': 'ready'}))
        report = m.clean_intermediates(self.root, self.db, self.now, apply=False)
        self.assertEqual(report['checked'], 1)
        self.assertEqual(report['files'].get('converted_wav'), 2)
        self.assertEqual(report['files'].get('decoder_temp'), 1)
        self.assertEqual(report['files'].get('alignment_temp'), 1)
        self.assertEqual(report['files'].get('prepared_wav'), 1)
        applied = m.clean_intermediates(self.root, self.db, self.now, apply=True)
        self.assertEqual(applied['files'].get('converted_wav'), 2)
        self.assertFalse((folder / 'separated' / 'backing.wav').exists())
        self.assertFalse((folder / 'separation-source.wav').exists())
        self.assertTrue((folder / 'separation-source.flac').exists())
        self.assertTrue((folder / 'backing.flac').exists())
        self.assertEqual(m.clean_intermediates(self.root, self.db, self.now, apply=True)['checked'], 0)
        # Corrupt final lossless track blocks cleanup completely.
        sid2, folder2, ref2 = self.healthy_song(1.0)
        (folder2 / 'backing.flac').write_bytes(b'broken')
        (folder2 / 'separated').mkdir()
        (folder2 / 'separated' / 'backing.wav').write_bytes(wav_bytes(44100))
        (self.root / 'uvr-jobs' / (sid2 + '.json')).write_text(json.dumps({'song': sid2, 'state': 'ready'}))
        blocked = m.clean_intermediates(self.root, self.db, self.now, apply=True)
        self.assertNotIn('converted_wav', blocked['files'])
        self.assertTrue((folder2 / 'separated' / 'backing.wav').exists())

    @unittest.skipIf(os.name == 'nt', 'lock test uses POSIX flock')
    def test_second_cleanup_task_defers_on_lock(self):
        home = self.root / 'home'; home.mkdir()
        with m.Locks(self.root, home) as first:
            self.assertTrue(first)
            with m.Locks(self.root, home) as second:
                self.assertFalse(second, 'concurrent maintenance must back off instead of deleting twice')
        with m.Locks(self.root, home) as third:
            self.assertTrue(third)

    def test_stats_categories_paused_tasks_and_deleted_pending(self):
        sid, folder, ref = self.healthy_song(1.0)
        (folder / 'backing.s16').write_bytes(bytes(round(1.0 * 48000) * 4))
        (folder / 'original.mp3').write_bytes(b'o' * 1000)
        sid2, folder2 = self.song(deleted_at=self.now - 2 * HOUR)
        (folder2 / 'backing.s16').write_bytes(b'x' * 500)
        (self.root / 'uvr-jobs' / (sid + '.json')).write_text(json.dumps({'song': sid, 'state': 'waiting_space'}))
        (self.root / 'recordings' / 'perf').mkdir()
        (self.root / 'recordings' / 'perf' / 'mix.flac').write_bytes(b'm' * 200)
        stats = m.build_stats(self.root, self.db, self.now)
        self.assertEqual(stats['pausedTasks'], 1)
        self.assertEqual(stats['deletedPending']['songs'], 1)
        self.assertEqual(stats['deletedPending']['bytes'], 564)
        self.assertEqual(stats['recordings']['bytes'], 200)
        self.assertEqual(stats['library']['breakdown']['playbackCache'], round(1.0 * 48000) * 4)
        self.assertGreaterEqual(stats['library']['breakdown']['lossless'], 42 * 3)
        self.assertIn('disk', stats)


if __name__ == '__main__':
    unittest.main()
