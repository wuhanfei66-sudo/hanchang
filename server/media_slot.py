"""Admission for CPU-heavy media tasks. A busy slot is not a failed upload."""
import os, json, re, time
from pathlib import Path
from contextlib import contextmanager

def busy(data, minimum_mib=520, now=None):
    now = int(time.time()*1000) if now is None else now
    try:
        report = json.loads((data/'room-load.json').read_text())
        if -2000 <= now-report['at'] < 15000 and (report.get('active') or report.get('deferUntil',0)>now):
            return True
    except FileNotFoundError:
        pass
    except (OSError, ValueError, KeyError, TypeError, AttributeError):
        # A damaged heartbeat must not permanently strand offline tasks.
        try:
            if now-(data/'room-load.json').stat().st_mtime*1000 < 15000:return True
        except OSError:pass
    try:
        free=re.search(r'^MemAvailable:\s+(\d+)',Path('/proc/meminfo').read_text(),re.M)
        if free and int(free[1])<minimum_mib*1024:return True
        pressure=re.search(r'^full avg10=([\d.]+)',Path('/proc/pressure/memory').read_text(),re.M)
        if pressure and float(pressure[1])>=0.5:return True
    except OSError:pass
    return False

@contextmanager
def media_slot(data, minimum_mib=520):
    if busy(data,minimum_mib):
        yield False
        return
    with (data/'.offline-media.lock').open('a+b') as handle:
        try:
            if os.name=='nt':
                import msvcrt
                handle.seek(0)
                msvcrt.locking(handle.fileno(),msvcrt.LK_NBLCK,1)
            else:
                import fcntl
                fcntl.flock(handle,fcntl.LOCK_EX|fcntl.LOCK_NB)
        except (BlockingIOError,PermissionError):
            yield False
            return
        yield not busy(data,minimum_mib)
