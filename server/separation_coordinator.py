"""Share ownership of the existing UVR spool with the HTTP helper service."""
from contextlib import contextmanager
from pathlib import Path
import shutil
import sqlite3
import time
from uuid import uuid4

MIN_FREE = 3 * 1024 ** 3
LOW_WATERMARK = int(3.5 * 1024 ** 3)
RESUME_WATERMARK = int(4.5 * 1024 ** 3)


class Coordination:
    def __init__(self, queue, store=None):
        self.db = sqlite3.connect(queue / 'coordination.sqlite', timeout=5, isolation_level=None)
        self.db.execute('PRAGMA journal_mode=WAL')
        self.db.executescript(Path(__file__).with_name('separation-coordination.sql').read_text())
        self.store = None
        if store:
            try:
                self.store = sqlite3.connect(Path(store).resolve().as_uri() + '?mode=ro', uri=True, timeout=5)
            except sqlite3.Error:
                self.store = None

    def external_helper_available(self, song, now=None):
        """Yield to paired helpers and live desktop leases, never to an idle one-song token."""
        if self.store is None:
            return False
        now = int(time.time() * 1000) if now is None else now
        try:
            row = self.store.execute(
                'SELECT party FROM songs WHERE id=? AND deleted_at IS NULL', (song,)).fetchone()
            if not row:
                return False
            helper = self.db.execute(
                "SELECT 1 FROM separation_helpers h WHERE h.revoked IS NULL AND h.last_seen>?"
                " AND (h.party='*' OR h.party=?)"
                " AND (h.available=1 OR EXISTS(SELECT 1 FROM separation_leases l"
                " WHERE l.worker=h.id AND l.expires>?))"
                " AND NOT EXISTS(SELECT 1 FROM separation_handoffs r WHERE r.song=? AND r.target='server' AND r.expires>?) LIMIT 1",
                (now - 22000, row[0], now, song, now)).fetchone()
            return helper is not None
        except sqlite3.Error:
            return False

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
            if self.external_helper_available(song, now):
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

    def still_owned(self, song, run):
        """False once a reset cancelled this attempt (lease removed)."""
        return self.db.execute(
            "SELECT 1 FROM separation_leases WHERE song=? AND worker='server' AND run=?",
            (song, run)).fetchone() is not None

    def recover(self):
        # systemd has stopped the previous worker and its model process group.
        self.db.execute("DELETE FROM separation_leases WHERE worker='server'")

    # ---- Shared disk budget (same tables as server/storage-guard.mjs) ----
    def _prune_disk(self, now):
        self.db.execute('DELETE FROM disk_reservations WHERE expires<=?', (now,))

    def _mode(self, effective, now):
        row = self.db.execute("SELECT value FROM disk_state WHERE key='mode'").fetchone()
        mode = row[0].strip('"') if row else 'normal'
        low_row = self.db.execute("SELECT value FROM disk_state WHERE key='lowSince'").fetchone()
        low_since = int(low_row[0]) if low_row else 0
        if effective < LOW_WATERMARK:
            if mode != 'low':
                low_since = now
            mode = 'low'
        elif mode == 'low' and effective >= RESUME_WATERMARK:
            mode = 'normal'
            low_since = 0
        self.db.execute("INSERT OR REPLACE INTO disk_state(key,value) VALUES('mode',?)", ('"' + mode + '"',))
        self.db.execute("INSERT OR REPLACE INTO disk_state(key,value) VALUES('lowSince',?)", (str(low_since),))
        return mode

    def disk_available(self, data, now=None):
        now = int(time.time() * 1000) if now is None else now
        free = shutil.disk_usage(data).free
        self._prune_disk(now)
        reserved = self.db.execute('SELECT COALESCE(SUM(bytes),0) FROM disk_reservations WHERE expires>?', (now,)).fetchone()[0]
        return free, reserved, free - reserved

    def reserve_disk(self, data, owner, need, ttl_ms, now=None, emergency=False):
        now = int(time.time() * 1000) if now is None else now
        need = int(max(0, need))
        with self.transaction():
            self._prune_disk(now)
            free = shutil.disk_usage(data).free
            reserved = self.db.execute('SELECT COALESCE(SUM(bytes),0) FROM disk_reservations WHERE expires>?', (now,)).fetchone()[0]
            effective = free - reserved
            mode = self._mode(effective, now)
            threshold = MIN_FREE if emergency else (RESUME_WATERMARK if mode == 'low' else LOW_WATERMARK)
            if effective - need < threshold:
                return None
            lease = str(uuid4())
            self.db.execute('INSERT INTO disk_reservations(id,owner,ref,bytes,created,expires,note) VALUES(?,?,?,?,?,?,?)',
                            (lease, owner, '', need, now, now + ttl_ms, 'uvr separation'))
            return lease

    def disk_admits(self, data, need, now=None, emergency=False):
        now = int(time.time() * 1000) if now is None else now
        need = int(max(0, need))
        with self.transaction():
            self._prune_disk(now)
            free = shutil.disk_usage(data).free
            reserved = self.db.execute('SELECT COALESCE(SUM(bytes),0) FROM disk_reservations WHERE expires>?', (now,)).fetchone()[0]
            effective = free - reserved
            mode = self._mode(effective, now)
            threshold = MIN_FREE if emergency else (RESUME_WATERMARK if mode == 'low' else LOW_WATERMARK)
            return effective - need >= threshold

    def release_disk(self, lease):
        if lease:
            try:
                self.db.execute('DELETE FROM disk_reservations WHERE id=?', (lease,))
            except sqlite3.Error:
                pass

    def disk_mode_snapshot(self, data, now=None):
        free, reserved, effective = self.disk_available(data, now)
        now = int(time.time() * 1000) if now is None else now
        mode = self._mode(effective, now)
        return {'free': free, 'reserved': reserved, 'effective': effective, 'mode': mode}
