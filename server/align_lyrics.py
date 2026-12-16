"""Monotonic matching of supplied lyrics to ASR timestamps; no model required."""
import json,math,sys,unicodedata
from pathlib import Path
from functools import lru_cache

def norm(text):return ''.join(c for c in unicodedata.normalize('NFKC',text).lower() if c.isalnum())
@lru_cache(maxsize=8192)
def pronunciations(char):
    global _pronunciations
    if '_pronunciations' not in globals():_pronunciations=json.loads((Path(__file__).parent/'phonetics/pinyin-0.55.0.json').read_text(encoding='utf-8'))
    value=_pronunciations.get(str(ord(char)),'')
    return frozenset(''.join(c for c in unicodedata.normalize('NFD',s).replace('u\u0308','v') if unicodedata.category(c)!='Mn') for s in value.split(',') if s)
def same_sound(a,b):return bool(pronunciations(a)&pronunciations(b))
def lcs_lengths(a,b):
    previous=[0]*(len(b)+1)
    for x in a:
        current=[0]*(len(b)+1)
        for j,y in enumerate(b):current[j+1]=previous[j]+1 if x==y else max(previous[j+1],current[j])
        previous=current
    return previous
def linear_matches(a,b,ai=0,bi=0):
    if not a or not b:return
    if len(a)==1:
        if a[0] in b:yield ai,bi+b.index(a[0])
        return
    middle=len(a)//2;left=lcs_lengths(a[:middle],b);right=lcs_lengths(a[middle:][::-1],b[::-1]);split=max(range(len(b)+1),key=lambda k:left[k]+right[len(b)-k])
    yield from linear_matches(a[:middle],b[:split],ai,bi)
    yield from linear_matches(a[middle:],b[split:],ai+middle,bi+split)
def monotonic_matches(target,source,equivalent=None):
    # Greedy longest blocks can attach a repeated chorus to its first occurrence,
    # discarding the intervening verse. LCS finds the best complete ordered path.
    n=len(target);m=len(source)
    if n*m>16000000:
        yield from linear_matches(target,source)
        return
    directions=bytearray(n*m);previous=[0]*(m+1)
    for i,a in enumerate(target):
        current=[0]*(m+1);base=i*m
        for j,b in enumerate(source):
            if a==b or equivalent and equivalent(a,b):current[j+1]=previous[j]+1;directions[base+j]=1
            elif previous[j+1]>=current[j]:current[j+1]=previous[j+1];directions[base+j]=2
            else:current[j+1]=current[j];directions[base+j]=3
        previous=current
    matched=[];i=n-1;j=m-1
    while i>=0 and j>=0:
        direction=directions[i*m+j]
        if direction==1:matched.append((i,j));i-=1;j-=1
        elif direction==2:i-=1
        else:j-=1
    yield from reversed(matched)
def align(data):
    lines=[line.strip() for line in data['lyrics'].splitlines() if line.strip()]
    source=[];stamps=[]
    for word in data['words']:
        if not all(isinstance(word.get(k),(int,float)) and math.isfinite(word[k]) for k in ('start','end')) or word['start']<0 or word['end']<=word['start']:continue
        chars=norm(word['word'])
        for i,c in enumerate(chars):
            source.append(c);stamps.append({'start':word['start']+(word['end']-word['start'])*i/len(chars),'end':word['start']+(word['end']-word['start'])*(i+1)/len(chars),'estimated':len(chars)>1})
    targets=[];locations=[];segments=[]
    for li,line in enumerate(lines):
        row=[]
        for ci,char in enumerate(line):
            row.append({'text':char,'start':None,'end':None})
            for c in norm(char):targets.append(c);locations.append((li,ci))
        segments.append(row)
    if len(targets)>16000 or len(source)>24000:raise ValueError('歌词过长，请分段校正')
    pairs=list(monotonic_matches(targets,source));phonetic=set();exact_counts={}
    for a,b in pairs:
        li,_=locations[a];exact_counts[li]=exact_counts.get(li,0)+1
    extra=[]
    boundaries=[(-1,-1)]+pairs+[(len(targets),len(source))]
    for (a,b),(c,d) in zip(boundaries,boundaries[1:]):
        if not stamps or not (1<c-a<=13 and 1<d-b<=17):continue
        if (a<0 or c==len(targets)) and (c-a>3 or d-b>3):continue
        if stamps[min(d,len(stamps)-1)]['end']-stamps[max(0,b)]['start']>6:continue
        for x,y in monotonic_matches(targets[a+1:c],source[b+1:d],same_sound):
            ti=a+1+x;si=b+1+y;li,_=locations[ti]
            if exact_counts.get(li,0)>=2 and targets[ti]!=source[si]:extra.append((ti,si));phonetic.add(ti)
    for a,b in sorted(pairs+extra):
        li,ci=locations[a];stamp=stamps[b];segment=segments[li][ci]
        segment.update(start=min(segment['start'] if segment['start'] is not None else stamp['start'],stamp['start']),end=stamp['end'],estimated=stamp['estimated'] or a in phonetic)
        if a in phonetic:segment['phonetic']=True
    offset=data.get('offset',0);duration=data['duration'];result=[]
    for line,row in zip(lines,segments):
        for segment in row:
            if segment['start'] is not None:
                segment['start']+=offset;segment['end']+=offset
                if segment['start']<0 or segment['end']>duration+.08:segment.update(start=None,end=None)
                else:segment['end']=min(duration,segment['end'])
        meaningful=[s for s in row if norm(s['text'])];matched=[s for s in meaningful if s['start'] is not None]
        coverage=len(matched)/max(1,len(meaningful));span=matched[-1]['end']-matched[0]['start'] if matched else 0
        usable=coverage>=.6 and len(matched)>=min(2,len(meaningful)) and span<=max(14,len(meaningful)*1.8)
        result.append({'text':line,'time':matched[0]['start'] if usable else None,'end':matched[-1]['end'] if usable else None,'review':coverage<1 or not usable or any(s.get('phonetic') for s in row),'coverage':round(coverage,3),'segments':row if matched else []})
    return result
if __name__=='__main__':
    data=json.loads(Path(sys.argv[1]).read_text(encoding='utf-8'));print(json.dumps(align(data),ensure_ascii=False))
