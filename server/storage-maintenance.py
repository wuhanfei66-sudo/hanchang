"""Idle-safe storage maintenance for Han Sing.

Modes:
  recycle       remove song folders of deleted songs after 24 hours, with
                dependency checks, tombstone rows and idempotent reports
  intermediates remove verified superseded separation/lyric/decode temp files
  all           recycle + intermediates (used by the hourly systemd timer)
  status        scan storage and atomically write storage/stats.json

Dry-run is the default; pass --apply to modify anything. All destructive
steps require an idle room, hold the publish/deploy locks and re-check every
path, file size, mtime and open file descriptor before unlinking.
"""
import argparse
import collections
import json
import os
import re
import shutil
import sqlite3
import stat
import time
import uuid
import wave
from pathlib import Path
try:
    import fcntl
except ImportError:  # Windows test hosts run dry-run analysis only.
    fcntl = None

DEFAULT_DATA = '/var/lib/han-sing'
HOME = Path('/opt/han-sing')
UUID = re.compile(r'^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$')
HOUR = 3600000
RETENTION_HOURS = 24
RECORDING_TTL = 72 * HOUR
MIN_FREE = 3 * 1024 ** 3


def _du(path):
    total = files = 0
    if not path.exists():
        return 0, 0
    for dp, dn, fn in os.walk(path, followlinks=False):
        for name in fn:
            try:
                st = os.lstat(os.path.join(dp, name))
                if stat.S_ISREG(st.st_mode):
                    total += st.st_size
                    files += 1
            except OSError:
                pass
    return total, files


def _folder_ok(songs_dir, song_id, folder):
    if not UUID.fullmatch(song_id):
        return False, 'bad-id'
    if folder.is_symlink():
        return False, 'folder-symlink'
    if not folder.exists():
        return True, 'missing-folder'
    try:
        if folder.resolve(strict=True) != folder or folder.parent.resolve(strict=True) != songs_dir.resolve(strict=True):
            return False, 'path-escape'
    except OSError:
        return False, 'unresolvable'
    for dp, dn, fn in os.walk(folder, followlinks=False):
        for name in dn + fn:
            if (Path(dp) / name).is_symlink():
                return False, 'nested-symlink'
    return True, ''


def _opened_files(songs_dir):
    result = set()
    for proc in Path('/proc').glob('[0-9]*'):
        try:
            for fd in (proc / 'fd').iterdir():
                try:
                    target = os.readlink(fd)
                    prefix = str(songs_dir) + '/'
                    if target.startswith(prefix):
                        result.add(target)
                except OSError:
                    pass
        except OSError:
            pass
    return result


def _has_lyrics(row):
    if (row['lyrics'] or '').strip():
        return True
    try:
        rows = json.loads(row['timed'] or '[]')
    except Exception:
        return False
    return isinstance(rows, list) and any(isinstance(x, dict) and str(x.get('text', '')).strip() for x in rows)


def room_idle(root, db, now=None):
    now = int(time.time() * 1000) if now is None else now
    try:
        report = json.loads((root / 'room-load.json').read_text())
        if abs(now - report.get('at', 0)) < 15000 and (report.get('active') or report.get('deferUntil', 0) > now):
            return False, 'room-active'
    except (OSError, ValueError, KeyError, TypeError):
        pass
    if db.execute("SELECT 1 FROM performances WHERE status IN ('singing','preparing','paused') LIMIT 1").fetchone():
        return False, 'live-performance'
    return True, ''


def dependencies(db, coord, root, song_id, now):
    reasons = []
    for p in db.execute('SELECT id,status,ended,recording_deleted_at FROM performances WHERE song=?', (song_id,)):
        if p['status'] in ('singing', 'preparing', 'paused'):
            reasons.append('live-performance:' + p['id'])
        if p['recording_deleted_at'] is not None:
            continue
        rd = root / 'recordings' / p['id']
        if rd.exists():
            if p['ended'] and now <= p['ended'] + RECORDING_TTL:
                reasons.append('active-recording:' + p['id'])
            elif not p['ended']:
                reasons.append('unfinished-recording:' + p['id'])
    if db.execute('SELECT 1 FROM queue WHERE song=? LIMIT 1', (song_id,)).fetchone():
        reasons.append('queued')
    if db.execute("""SELECT 1 FROM recording_movies m JOIN performances p ON p.id=m.performance
        WHERE p.song=? AND m.status IN ('queued','rendering','local-preparing','local-ready','local-checking') LIMIT 1""", (song_id,)).fetchone():
        reasons.append('movie-job')
    if coord is not None:
        try:
            if coord.execute('SELECT 1 FROM separation_leases WHERE song=?', (song_id,)).fetchone():
                reasons.append('separation-lease')
            if coord.execute('SELECT 1 FROM separation_handoffs WHERE song=? AND expires>?', (song_id, now)).fetchone():
                reasons.append('separation-handoff')
        except sqlite3.Error:
            pass
    job = root / 'uvr-jobs' / (song_id + '.json')
    if job.exists():
        try:
            state = json.loads(job.read_text()).get('state')
            if state in ('queued', 'running', 'waiting_space'):
                reasons.append('separation-job')
        except Exception:
            pass
    return reasons


def purge_song(db, root, row, now):
    songs_dir = root / 'songs'
    song_id = row['id']
    folder = songs_dir / song_id
    safe, why = _folder_ok(songs_dir, song_id, folder)
    if not safe:
        return {'ok': False, 'reason': 'unsafe:' + why}
    if str(folder) in {os.path.dirname(p) for p in _opened_files(songs_dir) if p.startswith(str(folder) + '/')}:
        return {'ok': False, 'reason': 'open-file'}
    size, files = _du(folder) if folder.exists() else (0, 0)
    if folder.exists():
        shutil.rmtree(folder)
    job = root / 'uvr-jobs' / (song_id + '.json')
    if job.exists() and not job.is_symlink() and job.resolve() == job:
        job.unlink()
    with db:
        db.execute('DELETE FROM settings WHERE key IN (?,?)', ('alignment-force:' + song_id, 'alignment-cache:' + song_id))
        refs = db.execute('SELECT COUNT(*) n FROM performances WHERE song=?', (song_id,)).fetchone()['n']
        if refs:
            db.execute("""UPDATE songs SET status='purged', detail='已回收并清理无效音频',
                original=NULL, reference=NULL, lyrics='', timed='[]', sha256=NULL, guide_ready=0,
                auto_lyrics=0, retry_at=0, processing_retries=0, alignment_retries=0 WHERE id=?""", (song_id,))
        else:
            db.execute('DELETE FROM songs WHERE id=?', (song_id,))
    return {'ok': True, 'bytes': size, 'files': files, 'tombstone': bool(refs)}


def recycle(root, db, now, apply=False):
    report = {'applied': apply, 'candidates': 0, 'deleted': 0, 'bytes': 0, 'files': 0, 'skipped': [], 'deferred': ''}
    coord = None
    cpath = root / 'uvr-jobs' / 'coordination.sqlite'
    if cpath.exists():
        try:
            coord = sqlite3.connect('file:' + str(cpath) + '?mode=ro', uri=True, timeout=5)
            coord.row_factory = sqlite3.Row
        except sqlite3.Error:
            coord = None
    cutoff = now - RETENTION_HOURS * HOUR
    rows = db.execute("SELECT * FROM songs WHERE deleted_at IS NOT NULL AND deleted_at<=? AND status IN ('deleted','purged')", (cutoff,)).fetchall()
    for row in rows:
        sid = row['id']
        deps = dependencies(db, coord, root, sid, now)
        if deps:
            report['skipped'].append({'song': sid, 'reason': ','.join(deps)})
            continue
        folder = root / 'songs' / sid
        safe, why = _folder_ok(root / 'songs', sid, folder)
        if not safe:
            report['skipped'].append({'song': sid, 'reason': 'unsafe:' + why})
            continue
        if row['status'] == 'purged' and not folder.exists():
            continue
        if not folder.exists():
            # Nothing left to remove: still retire the row cleanly when possible.
            if apply and not deps:
                with db:
                    refs = db.execute('SELECT COUNT(*) n FROM performances WHERE song=?', (sid,)).fetchone()['n']
                    if refs:
                        db.execute("UPDATE songs SET status='purged', detail='已回收并清理无效音频', original=NULL, reference=NULL, lyrics='', timed='[]', sha256=NULL, guide_ready=0 WHERE id=?", (sid,))
                    else:
                        db.execute('DELETE FROM songs WHERE id=?', (sid,))
            continue
        size, files = _du(folder)
        report['candidates'] += 1
        if not apply:
            report['deleted'] += 1
            report['bytes'] += size
            report['files'] += files
            continue
        ok, why = room_idle(root, db, now)
        if not ok:
            report['deferred'] = why
            break
        result = purge_song(db, root, row, now)
        if not result['ok']:
            report['skipped'].append({'song': sid, 'reason': result['reason']})
            continue
        report['deleted'] += 1
        report['bytes'] += result['bytes']
        report['files'] += result['files']
        time.sleep(0.01)
    if coord is not None:
        coord.close()
    return report


def _flac_header(file):
    try:
        st = file.stat()
        if st.st_size < 42:
            return None
        with file.open('rb') as f:
            head = f.read(42)
        if len(head) < 42 or head[:4] != b'fLaC' or (head[4] & 0x7f) != 0:
            return None
        raw = int.from_bytes(head[18:26], 'big')
        info = {'rate': raw >> 44, 'channels': ((raw >> 41) & 7) + 1, 'bits': ((raw >> 36) & 31) + 1,
                'frames': raw & ((1 << 36) - 1), 'size': st.st_size}
        if not (info['frames'] > 0 and info['frames'] <= 48000 * 1800):
            return None
        return info
    except OSError:
        return None


def _m4a_ok(file):
    try:
        if file.stat().st_size <= 4096:
            return False
        with file.open('rb') as f:
            head = f.read(4096)
        return len(head) >= 8 and head[4:8] == b'ftyp' and b'moov' in head[8:]
    except OSError:
        return False


def _regular(file):
    try:
        st = file.lstat()
        if stat.S_ISREG(st.st_mode) and not stat.S_ISLNK(st.st_mode) and file.resolve(strict=True) == file:
            return st
    except (OSError, RuntimeError):
        pass
    return None


def _read_json(file):
    try:
        if file.is_symlink() or file.stat().st_size > 2 ** 20:
            return {}
        value = json.loads(file.read_text())
        return value if isinstance(value, dict) else {}
    except (OSError, ValueError):
        return {}


def _playing_or_processing(root, coord, song_id, now):
    if coord is None:
        return False
    try:
        if coord.execute('SELECT 1 FROM separation_leases WHERE song=?', (song_id,)).fetchone():
            return True
        if coord.execute('SELECT 1 FROM separation_handoffs WHERE song=? AND expires>?', (song_id, now)).fetchone():
            return True
    except sqlite3.Error:
        pass
    job = root / 'uvr-jobs' / (song_id + '.json')
    if job.exists():
        try:
            if json.loads(job.read_text()).get('state') in ('queued', 'running', 'waiting_space'):
                return True
        except Exception:
            pass
    return False


def _healthy_track(folder, stem, duration):
    flac = _flac_header(folder / (stem + '.flac'))
    if not flac or flac['rate'] != 48000 or flac['channels'] != 2 or flac['bits'] != 16:
        return False
    if abs(flac['frames'] / 48000 - duration) > 0.025:
        return False
    if not _m4a_ok(folder / (stem + '.m4a')):
        return False
    pcm = folder / (stem + '.s16')
    if pcm.exists():
        st = _regular(pcm)
        if not st or st.st_size != flac['frames'] * 4:
            return False
    return True


def _resolve_reference(row, folder):
    candidates = []
    ref = row['reference'] or ''
    if ref:
        if os.path.basename(ref) == 'separation-source.wav':
            candidates.append(folder / 'separation-source.flac')
        candidates.append(Path(ref))
    candidates += [folder / 'separation-source.flac', folder / 'separation-source.wav']
    for c in candidates:
        try:
            if c.is_file():
                return c
        except OSError:
            pass
    return None


def _wav_header(file):
    try:
        st = _regular(file)
        if not st or st.st_size < 44:
            return None
        with file.open('rb') as f:
            head = f.read(65536)
        if len(head) < 44 or head[:4] != b'RIFF' or int.from_bytes(head[4:8], 'little') != st.st_size - 8 or head[8:12] != b'WAVE':
            return None
        pcm = False
        at = 12
        while at + 8 <= len(head):
            kind = head[at:at + 4]
            length = int.from_bytes(head[at + 4:at + 8], 'little')
            at += 8
            if kind == b'fmt ' and length >= 16 and at + 16 <= len(head):
                tag = int.from_bytes(head[at:at + 2], 'little')
                channels = int.from_bytes(head[at + 2:at + 4], 'little')
                rate = int.from_bytes(head[at + 4:at + 8], 'little')
                bits = int.from_bytes(head[at + 14:at + 16], 'little')
                pcm = tag == 1 and channels == 2 and rate == 44100 and bits == 16
            if kind == b'data':
                if not pcm or length % 4 or at + length != st.st_size:
                    return None
                return {'frames': length // 4, 'rate': 44100, 'channels': 2, 'size': st.st_size}
            at += length + (length % 2)
        return None
    except OSError:
        return None


def intermediate_candidates(root, db, coord, now):
    """Read-only scan returning {song_id: [(kind, path, stat)]}."""
    songs_dir = root / 'songs'
    jobs_dir = root / 'uvr-jobs'
    rows = db.execute("SELECT * FROM songs WHERE status='ready' AND deleted_at IS NULL AND duration>0 ORDER BY id").fetchall()
    protected = set()
    for r in db.execute('SELECT original,reference FROM songs'):
        for x in r:
            if x:
                try:
                    protected.add(str(Path(x).resolve()))
                except OSError:
                    pass
    opened = _opened_files(songs_dir)
    result = {}
    for row in rows:
        sid = row['id']
        if not UUID.fullmatch(sid):
            continue
        folder = songs_dir / sid
        if not folder.exists() or folder.is_symlink() or folder.resolve() != folder:
            continue
        try:
            duration = float(row['duration'] or 0)
            guide = bool(row['guide_ready'])
            folder_st = folder.stat()
            if _playing_or_processing(root, coord, sid, now):
                continue
            if not _healthy_track(folder, 'backing', duration) or (guide and not _healthy_track(folder, 'guide', duration)):
                continue
            if row['original'] and (not Path(row['original']).is_file() or Path(row['original']).stat().st_size == 0):
                continue
            found = []
            flac_ref = folder / 'separation-source.flac'
            flac_info = _flac_header(flac_ref)
            flac_ok = bool(flac_info and flac_info['rate'] == 44100 and flac_info['channels'] == 2 and flac_info['bits'] == 16)
            ref = _resolve_reference(row, folder)
            job = _read_json(jobs_dir / (sid + '.json'))
            job_ready = job.get('song') == sid and job.get('state') == 'ready'
            stems = folder / 'separated'
            if stems.is_dir() and not stems.is_symlink() and stems.resolve() == stems:
                pair = [stems / 'backing.wav', stems / 'guide.wav']
                if all(_regular(t) for t in pair):
                    if all((lambda w: w and abs(w['frames'] / 44100 - duration) <= 0.025)(_wav_header(t)) for t in pair):
                        if job_ready:
                            found.extend(('converted_wav', t) for t in pair)
                            marker = stems / 'worker-cache.json'
                            if _regular(marker):
                                found.append(('obsolete_marker', marker))
                else:
                    marker = stems / 'worker-cache.json'
                    if job_ready and _regular(marker):
                        found.append(('obsolete_marker', marker))
                for tmp in stems.glob('.uvr-*'):
                    if tmp.is_dir() and not tmp.is_symlink() and tmp.resolve() == tmp and re.fullmatch(r'\.uvr-[a-zA-Z0-9_-]+', tmp.name):
                        for t in tmp.iterdir():
                            if t.name in ('guide-unreduced.wav', 'guide-reduced.wav') and _regular(t):
                                found.append(('abandoned_wav', t))
            decoded = folder / 'decoded.audio'
            if _regular(decoded):
                found.append(('decoder_temp', decoded))
            if ref is not None:
                lyrics = folder / 'lyric-v2'
                if lyrics.is_dir() and not lyrics.is_symlink() and lyrics.resolve() == lyrics:
                    pat = re.compile(r'(?:(?:pauses|single)-\d+-round-\d+-(?:vocal|original|reference)-\d+-\d+(?:-\d+)?|(?:vocal|original|reference)-[\d.]+-[\d.]+|deepseek-review/row-\d+)/reference\.wav')
                    for t in lyrics.rglob('reference.wav'):
                        rel = t.relative_to(lyrics).as_posix()
                        if pat.fullmatch(rel) and _regular(t):
                            found.append(('alignment_temp', t))
            lock_file = folder / '.lyric-align.lock'
            if not lock_file.exists():
                for name in ('backing-envelope.pcm', 'reference-envelope.pcm'):
                    t = folder / name
                    st = _regular(t)
                    if st and now - st.st_mtime * 1000 > 120000:
                        found.append(('alignment_envelope', t))
                t = folder / 'asr-reference.mp3'
                st = _regular(t)
                if st and now - st.st_mtime * 1000 > 120000:
                    found.append(('alignment_temp', t))
            if flac_ok and ref is not None and ref == flac_ref and guide and job_ready:
                wav = folder / 'separation-source.wav'
                info = _wav_header(wav)
                if info and abs(info['frames'] / 44100 - flac_info['frames'] / 44100) <= 0.001:
                    found.append(('prepared_wav', wav))
            for dp, dn, fn in os.walk(folder, followlinks=False):
                for name in fn:
                    t = Path(dp) / name
                    if re.fullmatch(r'\.[a-z]+\.s16\.[0-9]+\.[0-9a-f]+\.tmp', name):
                        st = _regular(t)
                        if st and now - st.st_mtime * 1000 > 600000:
                            found.append(('decode_temp', t))
            selected = []
            for kind, t in found:
                st = _regular(t)
                if not st:
                    continue
                full = str(t)
                if full in protected or full in opened or now - st.st_mtime * 1000 < 120000:
                    continue
                selected.append((kind, t, st))
            if selected:
                result[sid] = selected
        except (OSError, ValueError, wave.Error, EOFError, ZeroDivisionError):
            continue
    return result


def clean_intermediates(root, db, now, apply=False):
    report = {'applied': apply, 'checked': 0, 'files': {}, 'bytes': {}, 'skipped': {}, 'before': shutil.disk_usage(root).free, 'after': shutil.disk_usage(root).free}
    coord_path = root / 'uvr-jobs' / 'coordination.sqlite'
    coord = None
    if coord_path.exists():
        try:
            coord = sqlite3.connect('file:' + str(coord_path) + '?mode=ro', uri=True, timeout=5)
            coord.row_factory = sqlite3.Row
        except sqlite3.Error:
            coord = None
    try:
        if apply:
            ok, why = room_idle(root, db, now)
            if not ok:
                report['skipped']['busy'] = why
                return report
        candidates = intermediate_candidates(root, db, coord, now)
        for sid, files in candidates.items():
            if apply:
                ok, why = room_idle(root, db, now)
                if not ok:
                    report['skipped']['busy'] = why
                    break
                if _playing_or_processing(root, coord, sid, now):
                    report['skipped']['processing'] = report['skipped'].get('processing', 0) + 1
                    continue
            report['checked'] += 1
            if apply:
                for kind, t, st in files:
                    now_st = _regular(t)
                    if not now_st or (now_st.st_size, now_st.st_mtime_ns) != (st.st_size, st.st_mtime_ns):
                        report['skipped']['changed'] = report['skipped'].get('changed', 0) + 1
                        continue
                    try:
                        t.unlink()
                    except OSError:
                        report['skipped']['error'] = report['skipped'].get('error', 0) + 1
                        continue
                    report['files'][kind] = report['files'].get(kind, 0) + 1
                    report['bytes'][kind] = report['bytes'].get(kind, 0) + st.st_size
                    if kind == 'abandoned_wav':
                        try:
                            t.parent.rmdir()
                        except OSError:
                            pass
                if apply:
                    time.sleep(0.035)
            else:
                for kind, t, st in files:
                    report['files'][kind] = report['files'].get(kind, 0) + 1
                    report['bytes'][kind] = report['bytes'].get(kind, 0) + st.st_size
        report['after'] = shutil.disk_usage(root).free
    finally:
        if coord is not None:
            coord.close()
    return report


def build_stats(root, db, now):
    songs_dir = root / 'songs'
    alive = db.execute('SELECT * FROM songs WHERE deleted_at IS NULL').fetchall()
    library = collections.Counter()
    songs_count = 0
    for row in alive:
        folder = songs_dir / row['id']
        if not folder.exists():
            continue
        songs_count += 1
        original = row['original'] or ''
        filename = row['filename'] or ''
        for dp, dn, fn in os.walk(folder, followlinks=False):
            for name in fn:
                p = Path(dp) / name
                try:
                    st = p.lstat()
                    if not stat.S_ISREG(st.st_mode):
                        continue
                except OSError:
                    continue
                size = st.st_size
                rel = p.relative_to(folder).as_posix()
                ext = p.suffix.lower()
                if ext == '.s16':
                    if 'pitch-v1' in p.parts:
                        library['pitchCache'] += size
                    else:
                        library['playbackCache'] += size
                elif name == 'separation-source.wav' or name == 'separation-source.flac' or name.startswith('reference.') or name.startswith('asr-reference.'):
                    library['reference'] += size
                elif ext == '.flac':
                    library['lossless'] += size
                elif ext == '.m4a':
                    library['streaming'] += size
                elif str(p) == original or (rel.startswith('original.') or rel.startswith('source-backing.') or name in ('backing.wav', 'guide.wav')):
                    library['originals'] += size
                else:
                    library['other'] += size
    rec_bytes, rec_files = _du(root / 'recordings')
    rec_count = len([p for p in (root / 'recordings').iterdir() if p.is_dir()]) if (root / 'recordings').exists() else 0
    deleted_rows = db.execute("SELECT id FROM songs WHERE deleted_at IS NOT NULL AND status IN ('deleted','purged')").fetchall()
    deleted_bytes = 0
    deleted_count = 0
    for (sid,) in deleted_rows:
        folder = songs_dir / sid
        if folder.exists():
            sz, _ = _du(folder)
            deleted_bytes += sz
            deleted_count += 1
    candidates = {}
    coord = None
    cpath = root / 'uvr-jobs' / 'coordination.sqlite'
    if cpath.exists():
        try:
            coord = sqlite3.connect('file:' + str(cpath) + '?mode=ro', uri=True, timeout=5)
            coord.row_factory = sqlite3.Row
        except sqlite3.Error:
            coord = None
    try:
        candidates = intermediate_candidates(root, db, coord, now)
    finally:
        if coord is not None:
            coord.close()
    temp_bytes = 0
    temp_files = 0
    temp_categories = collections.Counter()
    for files in candidates.values():
        for kind, t, st in files:
            temp_bytes += st.st_size
            temp_files += 1
            temp_categories[kind] += st.st_size
    paused = 0
    for job_file in (root / 'uvr-jobs').glob('*.json'):
        if UUID.fullmatch(job_file.stem):
            j = _read_json(job_file)
            if j.get('state') == 'waiting_space':
                paused += 1
    disk = shutil.disk_usage(root)
    library_total = sum(library.values())
    stats = {
        'generatedAt': now,
        'disk': {'total': disk.total, 'used': disk.used, 'free': disk.free, 'percent': round(disk.used / disk.total * 100, 1) if disk.total else 0},
        'library': {'bytes': library_total, 'songs': songs_count, 'breakdown': {k: int(v) for k, v in library.items()}},
        'recordings': {'bytes': rec_bytes, 'files': rec_files, 'folders': rec_count},
        'cache': {'bytes': int(library['playbackCache'])},
        'temp': {'bytes': temp_bytes, 'files': temp_files, 'byCategory': {k: int(v) for k, v in temp_categories.items()}},
        'deletedPending': {'bytes': deleted_bytes, 'songs': deleted_count},
        'pausedTasks': paused,
        'reclaimable': {'cache': int(library['playbackCache']), 'temp': temp_bytes, 'total': int(library['playbackCache']) + temp_bytes},
        'minFree': MIN_FREE,
    }
    return stats


class Locks:
    def __init__(self, root, home):
        self.files = []
        self.paths = [Path(home) / '.hanchang-publish.lock', Path(home) / '.deploy.lock',
                      Path(home) / '.web-assets.lock', root / '.storage-cleanup.lock']

    def __enter__(self):
        if fcntl is None:
            return False
        for path in self.paths:
            try:
                f = path.open('a+b')
                os.chmod(path, 0o600)
                fcntl.flock(f, fcntl.LOCK_EX | fcntl.LOCK_NB)
                self.files.append(f)
            except (BlockingIOError, OSError):
                try:
                    f.close()
                except OSError:
                    pass
                self.__exit__(None, None, None)
                return False
        return True

    def __exit__(self, *args):
        for f in self.files:
            try:
                fcntl.flock(f, fcntl.LOCK_UN)
                f.close()
            except OSError:
                pass
        self.files = []


def atomic_json(path, value):
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    temp = path.with_name('.' + path.name + '.' + uuid.uuid4().hex + '.tmp')
    try:
        temp.write_text(json.dumps(value, ensure_ascii=False, indent=1), encoding='utf-8')
        os.chmod(temp, 0o600)
        os.replace(temp, path)
    finally:
        try:
            temp.unlink()
        except OSError:
            pass


def append_event(root, event):
    try:
        logs = root / 'storage'
        logs.mkdir(mode=0o700, exist_ok=True)
        with (logs / 'events.jsonl').open('a', encoding='utf-8') as out:
            out.write(json.dumps(event, ensure_ascii=False) + '\n')
    except OSError:
        pass


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--data', default=os.environ.get('DATA_DIR', DEFAULT_DATA))
    ap.add_argument('--apply', action='store_true')
    ap.add_argument('--mode', choices=('all', 'recycle', 'intermediates', 'status'), default='all')
    ap.add_argument('--min-age-hours', type=float, default=RETENTION_HOURS)
    ap.add_argument('--home', default=str(HOME))
    args = ap.parse_args()
    root = Path(args.data).resolve(strict=True)
    now = int(time.time() * 1000)
    if args.mode == 'status':
        db = sqlite3.connect('file:' + str(root / 'han-sing.sqlite') + '?mode=ro', uri=True, timeout=15)
        db.row_factory = sqlite3.Row
        stats = build_stats(root, db, now)
        atomic_json(root / 'storage' / 'stats.json', stats)
        print(json.dumps(stats, ensure_ascii=False))
        return
    if args.apply:
        with Locks(root, Path(args.home)) as acquired:
            if not acquired:
                print(json.dumps({'ok': True, 'deferred': 'busy'}))
                return
            _run(args, root, now)
    else:
        _run(args, root, now)


def _run(args, root, now):
    db = sqlite3.connect(str(root / 'han-sing.sqlite'), timeout=15)
    db.row_factory = sqlite3.Row
    db.execute('PRAGMA busy_timeout=10000')
    report = {'ok': True, 'at': now, 'applied': args.apply, 'mode': args.mode}
    try:
        if args.mode in ('all', 'recycle'):
            rp = recycle(root, db, now, apply=args.apply)
            report['recycle'] = rp
            if args.apply and (rp['deleted'] or rp['skipped']):
                append_event(root, {'at': now, 'action': 'recycle-deleted-songs', 'applied': True, 'deleted': rp['deleted'], 'bytes': rp['bytes'], 'files': rp['files'], 'skipped': len(rp['skipped']), 'deferred': rp['deferred']})
                atomic_json(root / 'storage' / 'last-recycle.json', rp)
        if args.mode in ('all', 'intermediates'):
            ip = clean_intermediates(root, db, now, apply=args.apply)
            report['intermediates'] = ip
            if args.apply and ip['files']:
                append_event(root, {'at': now, 'action': 'clean-intermediates', 'applied': True, 'files': ip['files'], 'bytes': ip['bytes'], 'skipped': ip['skipped']})
                atomic_json(root / 'storage' / 'last-intermediates.json', ip)
        if args.apply:
            report['stats'] = build_stats(root, db, now)
            atomic_json(root / 'storage' / 'stats.json', report['stats'])
            atomic_json(root / 'storage' / 'last-janitor.json', {k: v for k, v in report.items() if k != 'stats'})
    finally:
        db.close()
    print(json.dumps(report, ensure_ascii=False))


if __name__ == '__main__':
    main()
