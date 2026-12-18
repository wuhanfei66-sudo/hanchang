"""One bounded native libopus encoder process. Never handles credentials."""
import ctypes as c
import ctypes.util
import os
import struct
import sys
from collections import OrderedDict

opus=c.CDLL(ctypes.util.find_library('opus') or 'libopus.so.0')
opus.opus_encoder_create.argtypes=[c.c_int,c.c_int,c.c_int,c.POINTER(c.c_int)]
opus.opus_encoder_create.restype=c.c_void_p
opus.opus_encode.argtypes=[c.c_void_p,c.POINTER(c.c_int16),c.c_int,c.POINTER(c.c_ubyte),c.c_int]
opus.opus_encode.restype=c.c_int
opus.opus_encode_float.argtypes=[c.c_void_p,c.POINTER(c.c_float),c.c_int,c.POINTER(c.c_ubyte),c.c_int]
opus.opus_encode_float.restype=c.c_int
opus.opus_encoder_ctl.argtypes=[c.c_void_p,c.c_int,c.c_int]
opus.opus_encoder_destroy.argtypes=[c.c_void_p]
opus.opus_encoder_destroy.restype=None

# A room has at most 60 identities, one programme and two duet monitors.
# Monitor IDs change on every duet, even if the room stays open for days.
MAX_ENCODERS=64
encoders=OrderedDict()
try:
    kbps=int(os.getenv('HAN_PROGRAMME_KBPS','510'))
except ValueError:
    kbps=510
programme_bitrate=(kbps if 128<=kbps<=510 else 510)*1000

def exact(n):
    parts=[]
    while n:
        data=sys.stdin.buffer.read(n)
        if not data: raise EOFError
        parts.append(data);n-=len(data)
    return b''.join(parts)
try:
    while True:
        stream,channels,size=struct.unpack('<III',exact(12))
        if channels not in (1,2) or size not in (960*channels*2,960*channels*4):raise ValueError('invalid audio block')
        raw=exact(size)
        if stream not in encoders:
            if len(encoders)>=MAX_ENCODERS:
                _,expired=encoders.popitem(last=False)
                opus.opus_encoder_destroy(expired)
            err=c.c_int();enc=opus.opus_encoder_create(48000,channels,2049,c.byref(err))
            if err.value or not enc:raise RuntimeError('opus encoder unavailable')
            # IDs in the high range are new mono conversation mixes. Keep
            # the original codec profile for song, duet and single voices.
            bitrate = programme_bitrate if stream==0 else (256000 if stream>=0x40000000 else 96000)
            opus.opus_encoder_ctl(enc,4002,bitrate)
            opus.opus_encoder_ctl(enc,4010,10 if stream==0 else 8)
            # CBR gives an explicit 40-listener bandwidth ceiling.
            opus.opus_encoder_ctl(enc,4006,0)
            encoders[stream]=enc
        else:
            encoders.move_to_end(stream)
        out=(c.c_ubyte*4000)()
        if size==960*channels*4:
            pcm=(c.c_float*(960*channels)).from_buffer_copy(raw)
            n=opus.opus_encode_float(encoders[stream],pcm,960,out,4000)
        else:
            pcm=(c.c_int16*(960*channels)).from_buffer_copy(raw)
            n=opus.opus_encode(encoders[stream],pcm,960,out,4000)
        if n<0:raise RuntimeError('opus encode failed')
        sys.stdout.buffer.write(struct.pack('<II',stream,n)+c.string_at(out,n));sys.stdout.buffer.flush()
except EOFError:pass
finally:
    for enc in encoders.values():
        opus.opus_encoder_destroy(enc)
