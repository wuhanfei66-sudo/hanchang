"""Serialize changes to one recording's exports, including the Windows test host."""
from contextlib import contextmanager
import os

@contextmanager
def export_lock(folder, wait=True):
    with (folder / '.export.lock').open('a+b') as guard:
        if os.name == 'nt':
            import msvcrt
            guard.seek(0)
            msvcrt.locking(guard.fileno(), msvcrt.LK_LOCK if wait else msvcrt.LK_NBLCK, 1)
        else:
            import fcntl
            flags = fcntl.LOCK_EX | (0 if wait else fcntl.LOCK_NB)
            fcntl.flock(guard, flags)
        # Closing the descriptor releases the lock even if rendering fails.
        yield

