RATE = 48000


def playback_segments(rows, performance):
    controls = sorted(
        (row for row in rows if row.get('kind') == 'event' and (
            row.get('action') in ('play', 'seek', 'pause', 'finish') or
            row.get('action') == 'prepare' and row.get('desktop'))),
        key=lambda row: row['at'],
    )
    segments, cursor = [], 0
    for i, event in enumerate(controls):
        if not event.get('playing') or event['action'] not in ('prepare', 'play', 'seek'):
            continue
        following = controls[i + 1] if i + 1 < len(controls) else None
        end = following['at'] if following else performance['ended']
        if following and following['action'] == 'seek':
            end = following.get('issuedAt', end - 700)
        seconds = max(0, min((end - event['at']) / 1000, performance['duration'] - event['position']))
        samples = round(seconds * RATE)
        if samples:
            segments.append({**event, 'end': end, 'start': cursor, 'samples': samples})
            cursor += samples
    return segments, cursor


def stable_packets(packets):
    """Use a robust playback anchor and exact sample counts inside each take.

    On Android captureFrame is a hardware sample index. pos can move backwards
    when the output delay estimate changes. It is not a per-packet placement
    instruction. Keep seek, actual capture loss and recorder restarts separate.
    """
    from statistics import median
    group = []
    def flush():
        if len(group) < 3:
            yield from group
            return
        anchors = [round(p['pos']*RATE)-n*960 for n,p in enumerate(group)]
        base = round(median(anchors))
        for n,p in enumerate(group):
            yield dict(p, pos=(base+n*960)/RATE)
    for p in sorted(packets,key=lambda r:r['seq']):
        if group:
            prev=group[-1]
            if (p['seq'] != prev['seq']+1 or p['epoch'] != prev['epoch']
                or p.get('playing') != prev.get('playing')
                or type(p.get('captureFrame')) is not int
                or type(prev.get('captureFrame')) is not int
                or p['captureFrame'] != prev['captureFrame']+960):
                yield from flush()
                group=[]
        group.append(p)
    yield from flush()
