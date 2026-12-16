"""Share ownership of the existing UVR spool with the HTTP helper service."""
from contextlib import contextmanager
from pathlib import Path
import sqlite3
import time
from uuid import uuid4


class Coordination:
    def __init__(self, queue):
        self.db = sqlite3.connect(queue / 'coordination.sqlite', timeout=5, isolation_level=None)
        self.db.execute('PRAGMA journal_mode=WAL')
        self.db.executescript(Path(__file__).with_name('separation-coordination.sql').read_text())

    @contextmanager
    def transaction(self):
        self.db.execute('BEGIN IMMEDIATE')
        try:
            yield
            self.db.commit()
        except BaseException:
            self.db.rollback()
            raise

    def claim(self, song, read_current):
        now = int(time.time() * 1000)
        with self.transaction():
            job = read_current()
            if job.get('state') != 'queued':
                return None
            row = self.db.execute(
                'SELECT worker, expires FROM separation_leases WHERE song=?', (song,)).fetchone()
            if row and (row[0] == 'server' or row[1] > now):
                return None
            target = self.db.execute(
                'SELECT target FROM separation_handoffs WHERE song=? AND expires>?', (song, now)).fetchone()
            if (target and target[0] != 'server') or (not target and job.get('deferCpuUntil', 0) > now):
                return None
            run = str(uuid4())
            self.db.execute(
                "INSERT OR REPLACE INTO separation_leases(song,worker,run,expires,deadline) VALUES(?,'server',?,0,0)",
                (song, run))
            return job, run

    def handing_off(self, song):
        return self.db.execute(
            "SELECT 1 FROM separation_handoffs WHERE song=? AND target<>'server' AND expires>?",
            (song, int(time.time() * 1000))).fetchone() is not None

    def release(self, song, run):
        self.db.execute("DELETE FROM separation_leases WHERE song=? AND worker='server' AND run=?", (song, run))

    def recover(self):
        # systemd has stopped the previous worker and its model process group.
        self.db.execute("DELETE FROM separation_leases WHERE worker='server'")
