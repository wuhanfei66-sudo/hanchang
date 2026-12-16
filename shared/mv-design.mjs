export const movieRatios = ['16:9', '9:16', '1:1', '4:5', '4:3', '21:9'];
export const movieColors = {top:'#15162e', bottom:'#61364f', accent:'#ffd2a8', waveColor:'#ef9d93'};
export const movieElements = ['avatar', 'title', 'singer', 'lyrics'];
export const layers=[...movieElements,'wave','progress'];
const clamp=(n,min,max)=>Math.min(max,Math.max(min,n));
export const validMovieLayout = value => /^(?:wide|portrait|design-[a-f0-9]{24})$/.test(value);

export function movieSize(ratio) {
  const match = typeof ratio === 'string' && /^(\d{1,2}):(\d{1,2})$/.exec(ratio);
  const width = Number(match?.[1]), height = Number(match?.[2]);
  if (!width || !height || width / height > 3 || height / width > 3) return null;
  const scale = 1280 / Math.max(width, height);
  return {width:Math.round(width*scale/2)*2, height:Math.round(height*scale/2)*2};
}

export function normalizeMovieDesign(input) {
  const size = movieSize(input?.ratio);
  if (!size) return null;
  const style = {
    ratio:input.ratio,
    ...size,
    background: ['gradient','solid','image'].includes(input.background) ? input.background : 'gradient',
    wave:['off','line','bars'].includes(input.wave) ? input.wave : 'off',
  };
  for (const key of Object.keys(movieColors)) {
    style[key] = typeof input[key] === 'string' && /^#[0-9a-f]{6}$/i.test(input[key]) ? input[key].toLowerCase() : movieColors[key];
  }
  for (const key of movieElements) style[key] = input[key] !== false;
  style.progress=input.progress!==false;
  style.placements={};
  for(const key of layers){
    const src=input.placements?.[key];
    if(!src||typeof src!=='object')continue;
    const layer={};
    for(const k of ['x','y','scale'])if(Number.isFinite(src[k])){
      layer[k]=Math.round((k==='scale'?clamp(src[k],.35,2.4):clamp(src[k],0,1))*10000)/10000;
    }
    if(Object.keys(layer).length)style.placements[key]=layer;
  }
  return style;
}

export function movieScene(design) {
  const {width:w,height:h}=design,edge=Math.min(w,h);
  const words=design.lyrics,disc=design.avatar,caption=design.title||design.singer;
  const split=w/h>=1.24&&words&&(disc||caption);
  const footer=(design.wave!=='off'?.115:0)+(design.progress?.068:0);
  const floor=.96-footer,center=(floor+.04)/2;
  const boxes={};
  // All anchors use fractions of the rendered canvas. Clamp the whole
  // rectangle after scaling, including at extreme custom aspect ratios.
  function place(key,x,y,bw,bh){
    const edit=design.placements?.[key]||{};
    const scale=Math.min(edit.scale??1,(w-4)/bw,(h-4)/bh);
    const width=Math.max(2,2*Math.round(bw*scale/2)),height=Math.max(2,2*Math.round(bh*scale/2));
    const cx=Math.round(clamp((edit.x??x)*w,width/2,w-width/2));
    const cy=Math.round(clamp((edit.y??y)*h,height/2,h-height/2));
    return boxes[key]={x:cx-width/2,y:cy-height/2,width,height,cx,cy,scale};
  }
  const titleSize=edge*.054,singerSize=edge*.035;
  const capH=(design.title?titleSize*1.55:0)+(design.singer?singerSize*1.55:0);
  const lyricsH=split?.64*h:words&&(disc||caption)?Math.min(.40*h,.47*edge):.62*h;
  const zone=words&&!split?floor-lyricsH/h-.04:floor;
  const dim=Math.min(edge*(split?.46:words?.42:.55),h*(zone-.12)-capH);
  const capX=split?.245:.5,groupY=(zone+.04)*.5;
  const diameter=Math.max(16,dim);
  const d=place('avatar',capX,groupY-(caption?capH*.5/h+.021:0),diameter,diameter);
  const titleY=groupY+(disc?(diameter*.5/h+.024):0)-capH*.5/h+(design.title?titleSize*.77/h:0);
  const title=place('title',capX,titleY,w*(split?.39:.8),titleSize*1.46);
  const singer=place('singer',capX,titleY+((design.title?titleSize*.82:0)+singerSize*.76)/h,w*(split?.32:.65),singerSize*1.45);
  const lyrics=place('lyrics',split?.708:.5,split||!disc&&!caption?center:floor-lyricsH*.5/h-.014,w*(split?.5:.88),lyricsH);
  const wave=place('wave',.5,.91-(design.progress?.065:0),w*.78,h*.068);
  const progress=place('progress',.5,.935,w*.8,Math.max(4,edge*.007));
  const font=Math.min(edge*.044,lyricsH/10)*lyrics.scale;
  return {edge,boxes,avatar:{x:d.cx,y:d.cy,diameter:d.width},lyrics,wave,progress,
    lyricSize:Math.max(7,Math.round(font)),stride:Math.max(13,Math.round(font*1.96)),
    caption:{x:title.cx,y:title.cy,width:title.width,size:Math.round(titleSize*title.scale)},
    singer:{x:singer.cx,y:singer.cy,width:singer.width,size:Math.round(singerSize*singer.scale)}};
}
