"""Render the recording's actual playback timeline as a karaoke MP4."""
from bisect import bisect_right
import json
import math
import unicodedata
from pathlib import Path
import shutil
import subprocess
import sys

from record_timeline import RATE, playback_segments


def ff(folder, *args):
    command = ['ffmpeg', '-nostdin', '-v', 'error', '-y', '-filter_threads', '1',
               '-filter_complex_threads', '1', *map(str, args)]
    if shutil.which('nice'):
        command = ['nice', '-n', '15', *command]
    subprocess.run(command, cwd=folder, check=True, timeout=1100)


def ass_time(seconds):
    ticks = max(0, round(seconds * 100))
    return f'{ticks // 360000}:{ticks // 6000 % 60:02}:{ticks // 100 % 60:02}.{ticks % 100:02}'


def ass_text(value):
    return str(value).replace('{', '｛').replace('}', '｝').replace('\\', '＼').replace('\r', ' ').replace('\n', ' ')


def lyric_windows(track, duration):
    timed = [(row['time'], row['text']) for row in track['timed'] if
             isinstance(row.get('time'), (int, float)) and math.isfinite(row['time']) and row.get('text')]
    timed.sort(key=lambda item: item[0])
    plain = [line.strip() for line in track['lyrics'].splitlines() if line.strip()]
    if not timed:
        timed = [(duration * i / len(plain), text) for i, text in enumerate(plain)]
    if not timed:
        return ['暂无歌词'], [(0, duration, 0)]
    starts, text = zip(*timed)
    if not track['mixed']:
        intervals = [(0, duration, 0)]
        if len(text) > 1:
            intervals = [(duration*i/len(text), duration*(i+1)/len(text), i) for i in range(len(text))]
        return text, intervals
    with open(track['timing'], encoding='utf-8') as source:
        rows = [json.loads(line) for line in source if line.strip()]
    segments, _ = playback_segments(rows, track)
    # Plain-text lyrics were mapped to the output duration, so there is no
    # song-position mapping to apply for files with no timing information.
    if not any(isinstance(r.get('time'), (int, float)) for r in track['timed']):
        return text, [(start, starts[i+1] if i+1 < len(starts) else duration, i) for i, start in enumerate(starts)]
    intervals = []
    for segment in segments:
        position, begin = segment['position'], segment['start']/RATE
        span = segment['samples']/RATE
        first = bisect_right(starts, position) - 1
        points = [(0, first)]
        for i in range(first + 1, len(starts)):
            relative = starts[i] - position
            if relative >= span:
                break
            points.append((relative, i))
        points.append((span, -1))
        intervals.extend((begin+lo, min(duration, begin+hi), i) for (lo, i), (hi, _) in zip(points, points[1:]) if i >= 0 and hi > lo)
    return text, intervals


def subtitles(track, duration, wide):
    design = track.get('design')
    scene = track.get('scene')
    if design:
        width, height = design['width'], design['height']
        lyrics = scene['lyrics']
        left, top, box_w, box_h = (lyrics[key] for key in ('x','y','width','height'))
        x, y = left+box_w//2, top+box_h//2
        clip = (left,top,left+box_w,top+box_h)
        edge = scene['edge']
        lyric_size, stride = max(13, round(edge*.044)), max(22, round(edge*.088))
        title_size, singer_size = max(16,round(edge*.049)), max(12,round(edge*.033))
        lyric_size, stride = scene.get('lyricSize',lyric_size),scene.get('stride',stride)
        title_size = scene['caption'].get('size',title_size)
        singer_size = scene.get('singer',{}).get('size',singer_size)
        title_x, title_y = scene['caption']['x'], scene['caption']['y']
        raw = design['accent'][1:]
        accent = raw[4:6]+raw[2:4]+raw[:2]
        max_lyric = max(6, int(box_w*.94/(lyric_size*1.18)))
    else:
        width, height = (1280, 720) if wide else (720, 1280)
        x, y = (895, 377) if wide else (360, 830)
        clip = (526, 136, 1254, 658) if wide else (32, 550, 688, 1170)
        lyric_size, stride = 29, 74
        title_size, singer_size = 34, 23
        title_x, title_y = (272, 585) if wide else (360, 441)
        accent, max_lyric = 'FFCBCD', 70
    header = f"""[Script Info]
ScriptType: v4.00+
PlayResX: {width}
PlayResY: {height}
WrapStyle: 0
ScaledBorderAndShadow: yes
[V4+ Styles]
Format: Name,Fontname,Fontsize,PrimaryColour,SecondaryColour,OutlineColour,BackColour,Bold,Italic,Underline,StrikeOut,ScaleX,ScaleY,Spacing,Angle,BorderStyle,Outline,Shadow,Alignment,MarginL,MarginR,MarginV,Encoding
Style: Lyric,Noto Sans CJK SC,29,&H00EAECF4,&H00FFFFFF,&H00141022,&H00141022,0,0,0,0,100,100,0,0,1,1.4,0,5,0,0,0,1
[Events]
Format: Layer,Start,End,Style,Name,MarginL,MarginR,MarginV,Effect,Text
"""
    events = []

    def add(start, end, tags, text):
        if end > start and ass_time(end) != ass_time(start):
            events.append(f'Dialogue: 0,{ass_time(start)},{ass_time(end)},Lyric,,0,0,0,,{{{tags}}}{ass_text(text)}')

    if design and design.get('progress') and scene.get('progress'):
        rect=scene['progress']
        px,py,bw,bh=(rect[k] for k in ('x','y','width','height'))
        # Keep the vector bar in canvas coords. Clip its moving leading edge.
        path=f'm 0 0 l {bw} 0 {bw} {bh} 0 {bh}'
        add(0,duration,rf'\an7\pos({px},{py})\bord0\shad0\1c&HFFFFFF&\alpha&HBD&\p1',path)
        add(0,duration,rf'\an7\move({px-bw},{py},{px},{py})\clip({px},{py},{px+bw},{py+bh})\bord0\shad0\1c&H{accent}&\p1',path)
    def fit(text,box,size):
        units=sum(1 if unicodedata.east_asian_width(c) in ('W','F') else .57 for c in text)
        return rf'\fscx{max(1,min(100,round(100*box["width"]/max(1,units*size))))}' if box else ''
    if not design or design['title']:
        add(0, duration, rf'\pos({title_x},{title_y})\fs{title_size}\b1'+fit(track['title'],scene.get('caption') if scene else None,title_size), track['title'] if design else track['title'][:15])
    if not design or design['singer']:
        singer_y = title_y + (max(20, round(title_size*1.17)) if design and design['title'] else (0 if design else 50))
        person=scene.get('singer') if scene else None
        sx,sy=(person['x'],person['y']) if person else (title_x,singer_y)
        add(0, duration, rf'\pos({sx},{sy})\fs{singer_size}\1c&H{accent}&'+fit(track['name'],person,singer_size), track['name'][:20])
    if design and not design['lyrics']:
        return header + '\n'.join(events) + '\n'
    text, windows = lyric_windows(track, duration)
    if design and windows and windows[0][0]>.35:
        for i,line in enumerate(text[:2]):
            intro_y = y+(i+1)*stride
            tag=rf'\pos({x},{intro_y})\clip({clip[0]},{clip[1]},{clip[2]},{clip[3]})\fs{lyric_size}\alpha&H70&\fad(450,0)'
            add(0,windows[0][0],tag+fit(line,{'width':box_w*.94},lyric_size),line)
    for start, end, active in windows:
        motion = min(280, round((end-start)*360))
        for index in range(max(0, active-2), min(len(text), active+3)):
            target = y + (index-active)*stride
            tag = rf'\move({x},{target+stride},{x},{target},0,{motion})\clip({clip[0]},{clip[1]},{clip[2]},{clip[3]})'
            tag += rf'\b1\fs{round(lyric_size*1.2)}\1c&H{accent}&' if index == active else rf'\fs{lyric_size}\alpha&H60&'
            if design and len(text[index])>max_lyric:
                tag += rf'\fscx{max(20,round(100*max_lyric/len(text[index])))}'
            add(start, end, tag, text[index])
    return header + '\n'.join(events) + '\n'


def render_design(folder, track, audio, duration):
    design, scene = track['design'], track['scene']
    width, height = design['width'], design['height']
    if design['background']=='image':
        background = track['background']
    else:
        first = bytes.fromhex(design['top'][1:])
        last = bytes.fromhex(design['bottom'][1:]) if design['background']=='gradient' else first
        # A small static light field scales with the frame. No work per video frame.
        cx,cy=scene['avatar']['x']/width,scene['avatar']['y']/height
        def light(i,j):
            x,y=i/159,j/159
            glow=0 if design['background']=='solid' else math.exp(-((x-cx)**2*(width/height)**2+(y-cy)**2)*5)
            return bytes(min(255,round(a+(b-a)*y+lift*glow)) for a,b,lift in zip(first,last,(43,19,17)))
        rows=[b''.join(light(i,j) for i in range(160)) for j in range(160)]
        background = folder/'gradient.ppm'
        background.write_bytes(b'P6\n160 160\n255\n'+b''.join(rows))
    sources = ['-loop',1,'-framerate',24,'-i',background]
    if design['background']=='image':
        base = f'scale={width}:{height}:force_original_aspect_ratio=increase,crop={width}:{height},drawbox=color=black@0.38:t=fill'
    else:
        base = f'scale={width}:{height}'

    filters = [f'[0:v]{base}[background]']
    video = '[background]'
    if design['avatar']:
        box = scene['avatar']
        dim = box['diameter']
        radius = (dim-1)/2
        dist = f'hypot(X-{radius},Y-{radius})'
        alpha = f"if(between({dist},{dim*.055},{radius}),alpha(X,Y),0)"
        rgb=':'.join(f"{k}='if(gt({dist},{radius*.977}),{value},{k}(X,Y))'" for k,value in [('r',208),('g',159),('b',156)])
        disc=f"scale={dim}:{dim}:force_original_aspect_ratio=increase,crop={dim}:{dim},format=rgba,geq={rgb}:a='{alpha}'"
        ff(folder, '-i',track['photo'],'-vf',disc,'-frames:v',1,'-threads:v',1,'disc.png')
        sources.extend(['-loop',1,'-framerate',24,'-i','disc.png'])
        filters.extend(["[1:v]format=rgba,rotate=t*2*PI/16:fillcolor=none[disc]",
                        f"{video}[disc]overlay={box['x']-dim//2}:{box['y']-dim//2}[with_disc]"])
        video = '[with_disc]'
    audio_index = 2 if design['avatar'] else 1
    audio_output = f'{audio_index}:a:0'
    if design['wave']!='off':
        wave = scene['wave']
        mode = 'line' if design['wave']=='line' else 'cline'
        red,green,blue = bytes.fromhex(design.get('waveColor',design['accent'])[1:])
        bins = 64 if design['wave']=='bars' else wave['width']
        stretch=f",scale=256:{wave['height']}:flags=neighbor,drawgrid=width=4:height=ih:thickness=2:color=black,scale={wave['width']}:{wave['height']}:flags=neighbor" if design['wave']=='bars' else ''
        filters.extend([
            f"[{audio_index}:a]asplit=2[main_audio][wave_audio]",
            f"[wave_audio]aformat=channel_layouts=mono,volume=1.8,showwaves=s={bins}x{wave['height']}:"
            f"mode={mode}:rate=24:scale=sqrt:colors=white:draw=full,format=rgba{stretch},colorkey=black:0.04:0,"
            f"lutrgb=r={red}:g={green}:b={blue}[wave]",
            f"{video}[wave]overlay={wave['x']}:{wave['y']}:eof_action=pass[with_wave]"
        ])
        audio_output, video = '[main_audio]', '[with_wave]'
    filters.append(f"{video}ass=lyrics.ass,format=yuv420p[video]")
    ff(folder, *sources, '-i',audio, '-filter_complex',';'.join(filters),
       '-map','[video]','-map',audio_output,'-t',f'{duration:.3f}','-c:v','libx264','-preset','ultrafast',
       '-threads:v',1,'-crf',22,'-maxrate','1800k','-bufsize','3600k',
       '-c:a','aac','-b:a','192k','-movflags','+faststart','mv.mp4')


def render(config_file, plan_only=False):
    folder = config_file.parent
    track = json.loads(config_file.read_text(encoding='utf-8'))
    wide = track['format'] == 'wide'
    width, height = (1280, 720) if wide else (720, 1280)
    audio = Path(track['audio'])
    length = subprocess.check_output(['ffprobe', '-v', 'error', '-show_entries',
                                      'format=duration', '-of', 'default=nw=1:nk=1', audio], text=True, timeout=20)
    duration = float(length.strip())
    if not 0 < duration <= 3601:
        raise ValueError('Invalid recording duration')
    if plan_only:
        lines, intervals = lyric_windows(track, duration)
        (folder/'plan.json').write_text(json.dumps(dict(
            duration=duration, lines=lines, intervals=intervals,
            title=track['title'], name=track['name'], design=track.get('design'), scene=track.get('scene'),
        ), ensure_ascii=False), encoding='utf-8')
        return
    (folder/'lyrics.ass').write_text(subtitles(track, duration, wide), encoding='utf-8')
    if track.get('design'):
        render_design(folder, track, audio, duration)
        return

    # Precompute the transparent record once. The centre hole and outside of
    # the disc remain transparent while the record rotates over the background.
    distance = 'hypot(X-181.5,Y-181.5)'
    alpha = f'if(between({distance},19,179),alpha(X,Y),0)'
    colour = [f"{channel}='if(gt({distance},166),{border},if(gt({distance},134),{channel}(X,Y)*0.57,{channel}(X,Y)))'"
              for channel, border in [('r',211),('g',157),('b',199)]]
    disc = 'scale=364:364:force_original_aspect_ratio=increase,crop=364:364,format=rgba,geq=' + ':'.join([*colour, f"a='{alpha}'"])
    ff(folder, '-i', track['photo'], '-vf', disc, '-frames:v', 1, '-threads:v', 1, 'disc.png')
    left, top = (90, 139) if wide else (178, 47)
    panel = 'drawbox=x=517:y=84:w=711:h=552:color=0x251B32:t=fill' if wide else 'drawbox=x=36:y=516:w=648:h=680:color=0x251B32:t=fill'
    filters = (f'[0:v]{panel}[background];[1:v]format=rgba,rotate=t*2*PI/16:fillcolor=none[disc];'
               f'[background][disc]overlay={left}:{top},ass=lyrics.ass,format=yuv420p[video]')
    ff(folder, '-f','lavfi','-i',f'color=0x141122:s={width}x{height}:r=24',
       '-loop','1','-framerate','24','-i','disc.png','-i',audio,'-filter_complex',filters,
       '-map','[video]','-map','2:a:0','-t',f'{duration:.3f}','-c:v','libx264','-preset','ultrafast',
       '-threads:v','1','-crf','22','-maxrate','1800k','-bufsize','3600k','-c:a','aac','-b:a','192k',
       '-movflags','+faststart','mv.mp4')


if __name__ == '__main__':
    from record_lock import export_lock
    config = Path(sys.argv[1]).resolve()
    with export_lock(config.parent.parent, wait=False):
        render(config, '--plan' in sys.argv[2:])
