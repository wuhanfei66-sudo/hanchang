"""Once-only removal of superseded processing intermediates, never live tracks.
Run locally on the Linux server. Dry run unless --apply is specified.
"""
import argparse
import collections
import fcntl
import json
import os
from pathlib import Path
import re
import shutil
import sqlite3
import stat
import time
import wave

p = argparse.ArgumentParser()
p.add_argument('--apply', action='store_true')
args = p.parse_args()
root = Path('/var/lib/han-sing')
songs = root / 'songs'
queue = root / 'uvr-jobs'
home = Path('/opt/han-sing')
for folder in (root, songs, queue, home):
    if folder.resolve(strict=True) != folder:
        raise SystemExit('Unexpected storage root')
locks = []
for name in ('.hanchang-publish.lock', '.deploy.lock', '.web-assets.lock'):
    f = (home / name).open('rb')
    fcntl.flock(f, fcntl.LOCK_EX | fcntl.LOCK_NB)
    locks.append(f)
db = sqlite3.connect((root/'han-sing.sqlite').as_uri()+'?mode=ro', uri=True, timeout=2)
coord = sqlite3.connect((queue/'coordination.sqlite').as_uri()+'?mode=ro', uri=True, timeout=2)
stats = collections.Counter()
sizes = collections.Counter()
blocked = collections.Counter()
checked = 0
uuid = re.compile(r'[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}')
initial = shutil.disk_usage(root).free

def info(file):
    try:
        st = file.lstat()
        if stat.S_ISREG(st.st_mode) and st.st_nlink == 1 and file.resolve(strict=True) == file:
            return st
    except (OSError, RuntimeError):
        pass
    return None

def readmeta(file):
    try:
        st = info(file)
        if st and st.st_size < 2**20:
            result = json.loads(file.read_text())
            if isinstance(result, dict):
                return result
    except (ValueError, OSError):
        pass
    return {}

def idle():
    report = readmeta(root/'room-load.json')
    now = time.time()*1000
    return (abs(now-report.get('at',0)) < 15000 and not report.get('active', True)
            and (report.get('deferUntil') or 0) < now and not db.execute(
                "SELECT 1 FROM performances WHERE status IN ('singing','preparing','paused') LIMIT 1").fetchone())

def playing_or_processing(k):
    return coord.execute('SELECT 1 FROM separation_leases WHERE song=?', (k,)).fetchone() or coord.execute(
        'SELECT 1 FROM separation_handoffs WHERE song=? AND expires>?', (k, int(time.time()*1000))).fetchone()

def healthy_track(folder, stem, duration):
    pcm, aac, flac = [folder/(stem+'.'+ext) for ext in ('s16','m4a','flac')]
    if not all(info(t) for t in (pcm,aac,flac)):
        return False
    samples = pcm.stat().st_size//4
    if abs(samples/48000-duration) > 0.025 or pcm.stat().st_size%4:
        return False
    with flac.open('rb') as f:
        h = f.read(26)
    with aac.open('rb') as f:
        head = f.read(4096)
    raw = int.from_bytes(h[18:26], 'big')
    return (h[:4] == b'fLaC' and raw >> 44 == 48000 and raw % 2**36 == samples
            and flac.stat().st_size > 4096 and aac.stat().st_size > 4096
            and head[4:8] == b'ftyp' and b'moov' in head)

def opened_files():
    result = set()
    for proc in Path('/proc').glob('[0-9]*'):
        try:
            for fd in (proc/'fd').iterdir():
                try:
                    path = os.readlink(fd)
                    if path.startswith(str(songs)+'/'):
                        result.add(path)
                except OSError:
                    pass
        except OSError:
            pass
    return result

def song(k):
    return db.execute("SELECT original,reference,duration,guide_ready,source_mode FROM songs WHERE id=? AND status='ready' AND deleted_at IS NULL AND duration>0", (k,)).fetchone()

def candidates(k, row):
    folder = songs/k
    orig, ref, length, guide, mode = row
    if folder.resolve(strict=True) != folder or (folder/'.deleted').exists():
        return []
    if (not orig or not info(Path(orig)) or not Path(orig).stat().st_size
            or not healthy_track(folder, 'backing', length)
            or (guide and not healthy_track(folder, 'guide', length))):
        blocked['track-check'] += 1
        return []
    found = []
    source = folder/'separation-source.wav'
    if mode == 'original' and guide and ref == str(source) and info(source):
        with wave.open(str(source),'rb') as wav:
            if abs(wav.getnframes()/wav.getframerate()-length) > 0.025:
                return []
        job = readmeta(queue/(k+'.json'))
        if job.get('song') != k or job.get('state') != 'ready':
            return []
        stems = folder/'separated'
        if stems.is_dir() and stems.resolve(strict=True) == stems:
            pair = [stems/'backing.wav', stems/'guide.wav']
            if all(info(t) for t in pair):
                for t in pair:
                    with wave.open(str(t),'rb') as wav:
                        if wav.getframerate()!=44100 or abs(wav.getnframes()/44100-length) > 0.025:
                            return []
                found.extend(('converted_wav', t) for t in pair)
                found.append(('obsolete_marker', stems/'worker-cache.json'))
            for tmp in stems.glob('.uvr-*'):
                if tmp.is_dir() and tmp.resolve(strict=True)==tmp and re.fullmatch(r'\.uvr-[a-zA-Z0-9_-]+',tmp.name):
                    for t in tmp.iterdir():
                        if t.name in ('guide-unreduced.wav','guide-reduced.wav'):
                            found.append(('abandoned_wav',t))
        # The upload, decoded reference PCM and both final streams are retained.
        found.append(('decoder_temp',folder/'decoded.audio'))
    if ref and info(Path(ref)):
        lyrics = folder/'lyric-v2'
        if lyrics.is_dir() and lyrics.resolve(strict=True)==lyrics:
            for t in lyrics.rglob('reference.wav'):
                rel=t.relative_to(lyrics).as_posix()
                if re.fullmatch(r'(?:(?:pauses|single)-\d+-round-\d+-(?:vocal|original|reference)-\d+-\d+(?:-\d+)?|(?:vocal|original|reference)-[\d.]+-[\d.]+|deepseek-review/row-\d+)/reference\.wav',rel):
                    found.append(('alignment_temp', t))
    return [(key,t,info(t)) for key,t in found if str(t) not in protected and info(t)]

protected = {str(Path(x).resolve()) for pair in db.execute('SELECT original,reference FROM songs') for x in pair if x}
if not idle():
    raise SystemExit('Busy, skipped')
opened = opened_files()
for k, in db.execute("SELECT id FROM songs WHERE status='ready' AND deleted_at IS NULL").fetchall():
    if not uuid.fullmatch(k) or playing_or_processing(k):
        continue
    row = song(k)
    if not row:
        continue
    try:
        files = candidates(k, row)
    except (OSError, wave.Error, EOFError, ZeroDivisionError):
        blocked['unverified'] += 1
        continue
    if not files:
        continue
    if any(not st or str(t) in opened or time.time()-st.st_mtime < 120 for _,t,st in files):
        blocked['in-use-or-fresh'] += 1
        continue
    if args.apply:
        if not idle():
            blocked['busy'] += 1
            break
        if song(k)!=row or playing_or_processing(k) or any(info(t)!=st for _,t,st in files):
            blocked['changed'] += 1
            continue
    for key,t,st in files:
        if args.apply:
            t.unlink()
            if key=='abandoned_wav':
                try:
                    t.parent.rmdir()
                except OSError:
                    pass
        stats[key] += 1
        sizes[key] += st.st_blocks*512
    checked += 1
    if args.apply:
        time.sleep(.035)
print(json.dumps(dict(applied=args.apply,checked=checked,files=stats,bytes=sizes,skipped=blocked,before=initial,after=shutil.disk_usage(root).free)))
