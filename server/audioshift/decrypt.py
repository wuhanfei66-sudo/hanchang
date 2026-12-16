"""Local container readers. Algorithms adapted from MIT-licensed Unlock Music 0.2.12.

Audio is read in bounded blocks. Keys are accepted in memory and never logged.
"""
import base64
import hashlib
import json
import sqlite3
import struct
from pathlib import Path
from Crypto.Cipher import AES
from Crypto.Util.Padding import unpad
from music_unlock.ciphers import (ncm_stream_bytes, xor_key_stream, qmc1_transform,
                                 tea_cbc_decrypt, EKEY_V2_KEY1, EKEY_V2_KEY2)
from music_unlock.formats.qmc import V1_STATIC_KEY, Footer

KGM_MAGIC = bytes.fromhex('7cd532eb86027f4ba8afa68e0fff9914')
VPR_MAGIC = bytes.fromhex('0528bc96e9e45a4391aabdd07af53631')
TM_EXTS = {'.tm0','.tm2','.tm3','.tm6'}
QMC_EXTS = {'.tkm', '.mflac', '.mflac0', '.mflac1', '.mflach', '.mgg', '.mgg0', '.mgg1', '.mggl',
            '.mmp4', '.qmcflac', '.qmcogg', '.bkcmp3', '.bkcm4a', '.bkcflac', '.bkcwav', '.bkcape',
            '.bkcogg', '.bkcwma', '.666c6163', '.6d7033', '.6f6767', '.6d3461', '.776176'} | {'.qmc'+str(i) for i in range(9)}
ENCRYPTED = QMC_EXTS | TM_EXTS | {'.ncm', '.kgm', '.kgma', '.vpr', '.kgg', '.kwm'}

class MissingKey(ValueError):
    pass

def u32(data, off=0):
    if off < 0 or off + 4 > len(data):
        raise ValueError('文件头不完整，可能尚未下载完成')
    return struct.unpack_from('<I', data, off)[0]

def exact(f, n, limit=32*1024*1024):
    if n < 0 or n > limit:
        raise ValueError('文件头长度异常，无法安全读取')
    b = f.read(n)
    if len(b) != n:
        raise ValueError('文件被截断，可能尚未下载完成')
    return b

def derive_key(ekey):
    raw = base64.b64decode(ekey.strip(), validate=True)
    if raw.startswith(b'QQMusic EncV2,Key:'):
        raw = tea_cbc_decrypt(raw[len(b'QQMusic EncV2,Key:'):], EKEY_V2_KEY1)
        raw = tea_cbc_decrypt(raw, EKEY_V2_KEY2)
        raw = base64.b64decode(raw, validate=True)
    if len(raw) < 16:
        raise ValueError('密钥内容无效')
    simple = bytes.fromhex('695646382b20150b')
    tea_key = bytes(v for pair in zip(simple, raw[:8]) for v in pair)
    return raw[:8] + tea_cbc_decrypt(raw[8:], tea_key)

class QmcStream:
    def __init__(self, key):
        if not key:
            raise ValueError('密钥为空')
        self.key, self.n = key, len(key)
        if len(key) <= 300:
            self.mask = bytes(self.map_byte(i) for i in range(32768))
        else:
            box = [i & 255 for i in range(self.n)]
            j = 0
            for i in range(self.n):
                j = (j + box[i] + key[i]) % self.n
                box[i], box[j] = box[j], box[i]
            self.box = box
            self.hash = 1
            for v in key:
                if v:
                    nxt = self.hash*v & 0xffffffff
                    if nxt <= self.hash:
                        break
                    self.hash = nxt

    def map_byte(self, offset):
        if offset > 0x7fff:
            offset %= 0x7fff
        i = (offset*offset+71214) % self.n
        v, r = self.key[i], (i+4) % 8
        return ((v << r) | (v >> r)) & 255

    def skip(self, i):
        seed = self.key[i % self.n]
        return int(self.hash / ((i+1)*seed)*100) % self.n if seed else 0

    def decrypt(self, data, offset=0):
        if self.n <= 300:
            out, pos, start = bytearray(data), offset, 0
            while start < len(out):
                m = pos if pos <= 32767 else pos % 32767
                take = min(len(out)-start, (32768 if pos <= 32767 else 32767)-m)
                out[start:start+take] = xor_key_stream(out[start:start+take], self.mask[m:m+take])
                pos, start = pos+take, start+take
            return bytes(out)
        out, pos, start = bytearray(data), offset, 0
        if pos < 128:
            take = min(128-pos, len(out))
            for i in range(take):
                out[i] ^= self.key[self.skip(pos+i)]
            pos, start = pos+take, take
        while start < len(out):
            take = min(5120-pos % 5120, len(out)-start)
            skip = pos % 5120 + self.skip(pos//5120)
            box = self.box.copy()
            j = k = 0
            for i in range(-skip, take):
                j = (j+1) % self.n
                k = (k+box[j]) % self.n
                box[j], box[k] = box[k], box[j]
                if i >= 0:
                    out[start+i] ^= box[(box[j]+box[k]) % self.n]
            pos, start = pos+take, start+take
        return bytes(out)

def read_keymap(db_path, kugou=False):
    p = Path(db_path)
    if not p.is_file() or p.stat().st_size > 256*1024*1024:
        raise MissingKey('密钥库不存在或过大，请重新选择')
    if p.suffix.lower() in {'.key', '.txt'}:
        pairs = (line.split('$', 1) for line in p.read_text('utf-8-sig').splitlines() if '$' in line)
        return {k.strip(): v.strip() for k, v in pairs}
    data = p.read_bytes()
    if kugou and not data.startswith(b'SQLite format 3\0'):
        data = decrypt_db(data)
    db = sqlite3.connect(':memory:')
    try:
        db.deserialize(data)
        db.execute('PRAGMA query_only=ON')
        if kugou:
            return {str(k): str(v) for k, v in db.execute('SELECT EncryptionKeyId,EncryptionKey FROM ShareFileItems') if k and v}
        tables = {r[0] for r in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        result = {}
        for table, name, key in [('audio_file_ekey_table','file_path','ekey'), ('EKeyFileInfo','filePath','eKey'), ('p2p_cache_info_table','file_id','ekey')]:
            if table in tables:
                for k, v in db.execute('SELECT '+name+','+key+' FROM '+table):
                    if k and v:
                        result[str(k).replace('\\','/').split('/')[-1]] = str(v)
        return result
    except sqlite3.Error:
        raise MissingKey('无法读取密钥库：请选择支持的 KGMusicV3.db 或 QQ 安卓密钥库') from None
    finally:
        db.close()

def page_key_iv(page):
    key = hashlib.md5(bytes.fromhex('1d613145b247bf7f3d189672144fe4bf')+struct.pack('<I',page)+b'sAlT').digest()
    seed, iv = page+1, b''
    for _ in range(4):
        seed = (seed*0x9ef4 - (seed//0xce26)*0x7fffff07) & 0xffffffff
        if seed & 0x80000000:
            seed = (seed+0x7fffff07) & 0xffffffff
        iv += struct.pack('<I', seed)
    return key, hashlib.md5(iv).digest()

def decrypt_db(data):
    if not data or len(data) % 1024:
        raise MissingKey('酷狗密钥库大小无效或版本不支持')
    result = bytearray(data)
    expected = data[16:24]
    first = bytearray(data[16:1024])
    first[:8] = data[8:16]
    k, iv = page_key_iv(1)
    first = AES.new(k,AES.MODE_CBC,iv).decrypt(first)
    if first[:8] != expected:
        raise MissingKey('酷狗密钥库版本不支持或密钥库已损坏')
    result[:16], result[16:1024] = b'SQLite format 3\0', first
    for off in range(1024,len(data),1024):
        k, iv = page_key_iv(off//1024+1)
        result[off:off+1024] = AES.new(k,AES.MODE_CBC,iv).decrypt(data[off:off+1024])
    return bytes(result)

def kgmd5(raw):
    d = hashlib.md5(raw).digest()
    return b''.join(d[i:i+2] for i in range(14,-1,-2))

def parse_footer(tail):
    if len(tail)<8: return None
    if tail.endswith(b'musicex\0'):
        n,version = struct.unpack_from('<II',tail,len(tail)-16)
        if version!=1 or not 0xC0<=n<=len(tail):
            raise ValueError('此 MusicEx 尾部版本暂不支持或已损坏')
        raw=tail[-n:]
        read=lambda a,b: raw[a:b].decode('utf-16le').split('\0',1)[0]
        return Footer(n,None,'MusicEx',mid=read(12,72),media_filename=read(72,172))
    tag=tail[-4:]
    if tag in (b'QTag',b'STag'):
        n=int.from_bytes(tail[-8:-4],'big')
        if n==0 or n>len(tail)-8: raise ValueError('QQ 文件尾部长度无效')
        parts=tail[-8-n:-8].decode('utf-8').split(',')
        if len(parts)!=3: raise ValueError('QQ 文件尾部内容无效')
        if tag==b'QTag': return Footer(n+8,parts[0],'QTag',resource_id=parts[1])
        return Footer(n+8,None,'STag',resource_id=parts[0],mid=parts[2])
    n=u32(tail,len(tail)-4)
    if not 0<n<=min(65535,len(tail)-4): return None
    key=tail[-4-n:-4].rstrip(b'\0')
    try:
        base64.b64decode(key,validate=True)
        return Footer(n+4,key.decode('ascii'),'PcV1Legacy')
    except ValueError:
        return None

def decrypt_file(src, dst, options, progress, check):
    """Return (tags, cover, source kind); raw output must be validated by caller."""
    size = src.stat().st_size
    tags, cover, start, end = {}, None, 0, size
    with src.open('rb') as f:
        head = f.read(1024)
        f.seek(max(0,size-65536)); tail = f.read(65536)
        ext = src.suffix.lower()
        if ext in TM_EXTS or head.startswith(b'QQMU'):
            if head.startswith(b'QQMU'):
                def transform(b,o):
                    return b'\x00\x00\x00\x20ftyp'+b[8:] if o==0 else b
                kind = 'TM / M4A 文件头还原'
            else:
                transform = lambda b,o:b
                kind = 'TM / 原始音频'
        elif head.startswith(b'CTENFDAM'):
            f.seek(10)
            blob = exact(f,u32(exact(f,4)),65536)
            key = unpad(AES.new(b'hzHRAmso5kInbaxW',AES.MODE_ECB).decrypt(bytes(x^0x64 for x in blob)),16)
            if not key.startswith(b'neteasecloudmusic') or len(key)<=17:
                raise ValueError('NCM 密钥区无效')
            box = ncm_stream_bytes(key[17:])
            meta_len = u32(exact(f,4)); blob = exact(f,meta_len)
            if blob:
                try:
                    meta_xor = bytes(x^0x63 for x in blob)
                    raw = base64.b64decode(meta_xor[22:])
                    meta = json.loads(unpad(AES.new(b"#14ljk_!\\]&0U<'(",AES.MODE_ECB).decrypt(raw),16)[6:])
                    tags = {k:str(meta[v]) for k,v in [('title','musicName'),('album','album')] if meta.get(v)}
                    artists = meta.get('artist',[])
                    if artists: tags['artist'] = ' / '.join(str(a[0]) for a in artists if isinstance(a,list) and a)
                except (ValueError,TypeError,KeyError):
                    progress(0,'歌曲信息损坏，继续还原音频')
            exact(f,5)
            space, image_size = u32(exact(f,4)), u32(exact(f,4))
            if image_size > space or space > 32*1024*1024 or f.tell()+space >= size:
                raise ValueError('NCM 封面区域长度无效')
            cover = exact(f,image_size) if image_size else None
            f.seek(space-image_size,1)
            start = f.tell()
            transform = lambda b,o: xor_key_stream(b,box[(o+1)%256:]+box[:(o+1)%256])
            kind = 'NCM'
        elif head[:16] in (KGM_MAGIC,VPR_MAGIC):
            start, version, slot = u32(head,16),u32(head,20),u32(head,24)
            if version == 5:
                n = u32(head,68)
                if not 0<n<=256 or 72+n>len(head): raise ValueError('KGG 文件头无效')
                audio_id = head[72:72+n].decode('utf-8')
                km = options.get('_kg_keys',{})
                ekey = km.get(audio_id)
                if not ekey:
                    raise MissingKey('KGG 缺少对应歌曲密钥。请在“格式与密钥”选择本机 KGMusicV3.db 或 kgg.key')
                stream = QmcStream(derive_key(ekey)); transform = stream.decrypt
            elif version == 3:
                if slot != 1: raise ValueError('此 KGM 使用了尚不支持的密钥槽')
                filebox, slotbox = kgmd5(head[44:60])+b'k',kgmd5(bytes.fromhex('6c2c2f27'))
                def transform(b,o):
                    out = bytearray(b)
                    for i in range(len(out)):
                        p = o+i
                        v = out[i]^filebox[p%17]
                        out[i] = (v ^ (v<<4) ^ slotbox[p%16] ^ p ^ (p>>8) ^ (p>>16) ^ (p>>24)) & 255
                    return out
            else:
                raise ValueError('暂不支持 KGM 加密版本 '+str(version)+'；目前支持 v3 和带本机密钥的 v5')
            kind = 'KGG v5' if version==5 else 'KGM / VPR v3'
        elif head.startswith(b'yeelion-kuwo'):
            start = 1024
            digits = str(int.from_bytes(head[24:32],'little')).encode()
            mask = bytes(x^y for x,y in zip(b'MoOtOiTvINGwd2E6n0E1i7L5t2IoOoNk',(digits*32)[:32]))
            transform = lambda b,o: xor_key_stream(b,mask[o%32:]+mask[:o%32])
            kind = 'KWM'
        else:
            footer = parse_footer(tail)
            if footer:
                end -= footer.size
                ekey = footer.ekey or options.get('ekey','').strip()
                if not ekey:
                    candidates = [src.name, footer.mid, footer.media_filename, str(footer.resource_id or '')]
                    km = options.get('_qq_keys',{})
                    for name,k in km.items():
                        if any(c and (c==name or len(c)>=8 and c in name) for c in candidates):
                            ekey=k; break
                if not ekey:
                    raise MissingKey('此 QQ 文件为 '+footer.kind+'，没有内嵌密钥。请在“格式与密钥”导入对应 EKey 或 QQ 安卓密钥库')
                stream = QmcStream(derive_key(ekey)); transform = stream.decrypt
                kind = 'QMC2 / '+footer.kind
            elif ext in QMC_EXTS:
                transform = lambda b,o: qmc1_transform(b,V1_STATIC_KEY,o)
                kind = 'QMC 旧版静态密钥'
            else:
                raise ValueError('未识别的加密文件，可能版本暂不支持')
        if not 0<=start<end<=size:
            raise ValueError('音频数据区域无效')
        f.seek(start)
        offset, total = 0,end-start
        with dst.open('xb') as out:
            while offset<total:
                check()
                b = exact(f,min(65536,total-offset))
                out.write(transform(b,offset))
                offset += len(b)
                progress(offset/total*40,'正在还原音频')
    return tags,cover,kind
