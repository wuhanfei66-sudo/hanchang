"""Delete expired recording files only; retain performances for gift statistics."""
import argparse
import contextlib
import datetime
import json
import os
from pathlib import Path
import re
import shutil
import sqlite3
import time

HOURS = 72
UUID = re.compile(r'^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$')


@contextlib.contextmanager
def lock(file, nonblocking=True):
    import fcntl
    with file.open('a+b') as fd:
        os.chmod(file, 0o600)
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | (fcntl.LOCK_NB if nonblocking else 0))
        except BlockingIOError:
            yield False
            return
        try:
            yield True
        finally:
            fcntl.flock(fd, fcntl.LOCK_UN)


def cleanup(data, now=None, dry_run=False):
    data = Path(data).resolve(strict=True)
    recordings = data / 'recordings'
    assert not recordings.is_symlink(), 'Recording root cannot be a symlink'
    cutoff = int(now if now is not None else time.time() * 1000) - HOURS * 3600000
    report = {'ok': True, 'dryRun': dry_run, 'retentionHours': HOURS, 'candidates': 0,
              'deleted': 0, 'alreadyAbsent': 0, 'busy': 0, 'errors': [], 'bytes': 0}
    with lock(data / '.recording-retention.lock') as acquired:
        if not acquired:
            report['busy'] = 1
            return report
        db = sqlite3.connect(data / 'han-sing.sqlite', timeout=10)
        try:
            columns = {r[1] for r in db.execute('PRAGMA table_info(performances)')}
            if 'recording_deleted_at' not in columns and not dry_run:
                db.execute('ALTER TABLE performances ADD COLUMN recording_deleted_at INTEGER')
                db.commit()
            where = 'ended IS NOT NULL AND ended<=?'
            if 'recording_deleted_at' in columns:
                where += ' AND recording_deleted_at IS NULL'
            rows = db.execute('SELECT id FROM performances WHERE ' + where, (cutoff,)).fetchall()
            for (performance,) in rows:
                if not UUID.fullmatch(performance):
                    report['errors'].append('Invalid recording identifier')
                    continue
                folder = recordings / performance
                if folder.is_symlink() or folder.parent.resolve() != recordings.resolve():
                    report['errors'].append('Unsafe recording directory: ' + performance)
                    continue
                report['candidates'] += 1
                if not folder.exists():
                    report['alreadyAbsent'] += 1
                    if not dry_run:
                        db.execute('UPDATE performances SET recording_deleted_at=? WHERE id=?', (cutoff + HOURS * 3600000, performance))
                    continue
                try:
                    with lock(folder / '.export.lock') as available:
                        if not available:
                            report['busy'] += 1
                            continue
                        size = sum(f.stat().st_size for f in folder.rglob('*') if f.is_file() and not f.is_symlink())
                        if not dry_run:
                            # Exact UUID directory under the verified recordings root.
                            shutil.rmtree(folder)
                            db.execute('UPDATE performances SET recording_deleted_at=? WHERE id=?', (cutoff + HOURS * 3600000, performance))
                            db.commit()
                            report['deleted'] += 1
                        report['bytes'] += size
                except (OSError, sqlite3.Error) as error:
                    report['errors'].append(performance + ': ' + str(error))
            if not dry_run:
                db.commit()
        finally:
            db.close()
    report['ok'] = not report['errors']
    return report


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--data', default=os.environ.get('DATA_DIR', '/var/lib/han-sing'))
    parser.add_argument('--dry-run', action='store_true')
    args = parser.parse_args()
    result = cleanup(args.data, dry_run=args.dry_run)
    print(json.dumps(result))
    raise SystemExit(0 if result['ok'] else 1)
