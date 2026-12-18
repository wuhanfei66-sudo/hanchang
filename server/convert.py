"""Isolated song conversion using the existing AudioShift container readers."""
import argparse, hashlib, json, os, subprocess, sys, wave
from pathlib import Path

sys.path.insert(0,str(Path(__file__).resolve().parent/'audioshift'))

AUDIO_FORMATS='aac,ac3,aiff,amr,ape,asf,au,caf,dsf,dts,eac3,flac,iff,matroska,webm,mov,mp3,ogg,s16le,tta,wav,wv'
PLAIN_SUFFIXES={'.'+name for name in AUDIO_FORMATS.split(',')} | {
    '.wave','.m4a','.m4b','.alac','.oga','.opus','.aif','.wma','.mp4','.mka'}

def run(args):
    p=subprocess.run(['ffmpeg','-nostdin','-hide_banner','-loglevel','error','-threads','1','-filter_threads','1','-protocol_whitelist','file,pipe','-format_whitelist',AUDIO_FORMATS,*args],capture_output=True,text=True,timeout=300)
    if p.returncode:raise ValueError('音频无法完整解码，请检查文件或加密版本')

def decode_source(src,out,key_file):
    # Standard audio only needs FFmpeg, even when the optional container reader is absent.
    if src.suffix.lower() in PLAIN_SUFFIXES:return src
    try:
        from decrypt import decrypt_file,ENCRYPTED,MissingKey,read_keymap
    except ModuleNotFoundError as error:
        if error.name!='Crypto':raise
        raise ValueError('此格式需要服务器安装 pycryptodome') from None
    if src.suffix.lower() not in ENCRYPTED:return src
    opts={}
    if key_file:
        key=Path(key_file)
        if key.stat().st_size>64*1024*1024:raise ValueError('密钥库过大，请只提交对应歌曲的密钥文件')
        if key.suffix.lower() in {'.key','.txt','.db'}:
            try:opts['_kg_keys']=read_keymap(str(key),True)
            except Exception:pass
            try:opts['_qq_keys']=read_keymap(str(key),False)
            except Exception:pass
        if key.suffix.lower()=='.txt':opts['ekey']=key.read_text(encoding='utf-8').strip()
    decoded=out/'decoded.audio'
    try:decrypt_file(src,decoded,opts,lambda *v:None,lambda:None)
    except MissingKey as e:
        print(json.dumps({'error':str(e),'missingKey':True},ensure_ascii=False));sys.exit(2)
    return decoded

def main():
    a=argparse.ArgumentParser();a.add_argument('input');a.add_argument('output');a.add_argument('--key-file')
    mode=a.add_mutually_exclusive_group();mode.add_argument('--prepare-original',action='store_true');mode.add_argument('--guide',action='store_true');args=a.parse_args()
    src=Path(args.input);out=Path(args.output);out.mkdir(parents=True,exist_ok=True)
    decoded=decode_source(src,out,args.key_file)
    digest=hashlib.sha256()
    with src.open('rb') as f:
        for block in iter(lambda:f.read(1024*1024),b''):digest.update(block)
    if args.prepare_original:
        target=out/'separation-source.wav'
        run(['-y','-i',str(decoded),'-map','0:a:0','-t','1800','-ar','44100','-ac','2','-c:a','pcm_s16le',str(target)])
        with wave.open(str(target),'rb') as audio:
            frames=audio.getnframes();rate=audio.getframerate()
            if audio.getnchannels()!=2 or rate!=44100 or audio.getsampwidth()!=2:raise ValueError('原唱预处理格式校验失败')
        if not frames:raise ValueError('没有可播放的音频')
        duration=frames/rate
        if duration>=1800:raise ValueError('单曲最长30分钟')
        print(json.dumps({'duration':duration,'sha256':digest.hexdigest(),'preparedOriginal':True,'file':target.name,'sampleRate':rate},ensure_ascii=False))
        return
    prefix='guide' if args.guide else 'backing'
    run(['-y','-i',str(decoded),'-map','0:a:0','-t','1800','-ar','48000','-ac','2','-c:a','pcm_s16le','-f','s16le',str(out/(prefix+'.s16'))])
    frames=(out/(prefix+'.s16')).stat().st_size//4
    if not frames:raise ValueError('没有可播放的音频')
    duration=frames/48000
    if duration>=1799.9:raise ValueError('单曲最长30分钟')
    run(['-y','-f','s16le','-ar','48000','-ac','2','-i',str(out/(prefix+'.s16')),'-c:a','aac','-b:a','192k','-movflags','+faststart',str(out/(prefix+'.m4a'))])
    run(['-y','-f','s16le','-ar','48000','-ac','2','-i',str(out/(prefix+'.s16')),'-c:a','flac',str(out/(prefix+'.flac'))])
    print(json.dumps({'duration':duration,'sha256':digest.hexdigest(),'track':prefix},ensure_ascii=False))

if __name__=='__main__':
    try:
        data=os.environ.get('HAN_MEDIA_DIR')
        if not data:
            main()
        else:
            from media_slot import media_slot
            with media_slot(Path(data)) as ready:
                if not ready:sys.exit(75)
                if hasattr(os,'nice'):os.nice(7)
                main()
    except (OSError, subprocess.TimeoutExpired) as e:
        temporary = isinstance(e, subprocess.TimeoutExpired) or getattr(e, 'errno', None) in (5, 11, 28)
        print(json.dumps({'error':str(e)[:300], 'retryable':temporary}, ensure_ascii=False))
        sys.exit(1)
    except Exception as e:print(json.dumps({'error':str(e)[:300]},ensure_ascii=False));sys.exit(1)
