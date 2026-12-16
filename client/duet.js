import {validParts} from '../shared/duet.mjs';

// Roles are relative to the person reading the lyrics. Only the audience sees both names.
export function duetRole(live, me, name, part) {
  if (part === 3) return {voice: 'both', label: '合唱'};
  if (part !== 1 && part !== 2) return null;
  const partner = live.duet.partner;
  const singer = part === 1 ? live.user : partner;
  if (me === live.user || me === partner) {
    return singer === me ? {voice: 'self', label: '我唱'} : {voice: 'partner', label: '搭档'};
  }
  return {voice: part === 1 ? 'lead' : 'partner', label: singer ? name(singer) : '待加入'};
}

export function duetBar(live, me, mode) {
  const d = live?.duet;
  if (!d) return '';
  const lead = live.user === me, mine = lead || d.partner === me;
  const label = mode === 'live' ? '听搭档' : '原唱代唱';
  const plan = lead && !d.partner ? (d.parts ? '修改分句' : '分配歌词') : d.partner ? '分句' : '加入合唱';
  return (lead || d.parts ? `<button type="button" class="secondary" data-action="duet-sheet" title="${d.partner ? '查看分句' : plan}">${plan}</button>` : '') +
    (mine ? `<button type="button" class="secondary" data-action="duet-mode" aria-label="切换我的监听，当前${label}">${label} ⇄</button>` : '');
}

export function showSheet({live,me,rows,esc,name,layer,act,engine,closePanel,notify}){
  const d=live?.duet;
  if(!d)return;
  const edit=live.user===me&&!d.partner, join=live.user!==me&&!d.partner&&!!d.parts;
  const parts=d.parts?.slice()||rows.map(()=>2);
  const view = join ? {...live, duet: {...d, partner: me}} : live;
  const roles = [null, ...[1,2,3].map(part => duetRole(view, me, name, part))];
  const labels = roles.map(role => role?.label);
  const heading=edit?'分配歌词':join?'加入合唱':'分句表';
  const intro=edit?'点一句切换为我唱、合唱或交给搭档。没选的句子自动交给搭档。':join?'发起人播放后，你的声音会在全房播放并录音。发起人和有权限的管理员可下载。暂停时自动静音。':'合唱句两人一起唱。可随时切换自己听到的声音。';
  const text=rows.map((row,i)=>'<button type="button" class="duet-row" data-part-index="'+i+'" '+(edit?'':'disabled')+'><span>'+esc(row.text)+'</span><b></b></button>').join('');
  layer(heading,'<div class="duet-sheet"><div class="notice">'+intro+'</div>'+
    (edit?'<div class="row"><button class="quiet" data-preset="alternate">轮流唱</button><button class="quiet" data-preset="both">全曲合唱</button><button class="quiet" data-preset="reset">重选</button></div>':'')+
    '<div class="duet-lines">'+text+'</div><div class="duet-submit"><small></small>'+
    (edit||join?'<button class="primary" type="button">'+(edit?'邀请搭档':'确认上麦')+'</button>':'')+'</div></div>','duet');
  const box=document.querySelector('.duet-sheet'),controls=[...box.querySelectorAll('.duet-row')],submit=box.querySelector('.primary');
  function paint(){
    controls.forEach((el,i)=>{el.dataset.part=parts[i];el.dataset.voice=roles[parts[i]].voice;el.querySelector('b').textContent=labels[parts[i]];});
    box.querySelector('small').textContent=[1,2,3].map(j=>labels[j]+' '+parts.filter(p=>p===j).length).join(' · ');
    if(submit)submit.disabled=!validParts(parts,rows.length);
  }
  paint();
  box.addEventListener('click',async event=>{
    const button=event.target.closest('button');
    if(!button||button.disabled)return;
    event.stopPropagation();
    if(button===submit){
      submit.disabled=true;
      try{
        if(join)await engine.ensureMic();
        await act(join?'duet-join':'duet-parts',{performance:live.id,...(join?{revision:d.revision}:{parts})});
        closePanel();notify(join?'已加入合唱':'已发布分句，其他人可以加入了');
      }catch(e){submit.disabled=false;notify(e.message);}
      return;
    }
    if(!edit)return;
    const i=Number(button.dataset.partIndex),preset=button.dataset.preset;
    if(preset)parts.forEach((_,j)=>parts[j]=preset==='both'?3:preset==='alternate'?1+j%2:2);
    else parts[i]=parts[i]===2?1:parts[i]===1?3:2;
    paint();
  });
}
export function duetTurn(live, me, name, index) {
  const d = live.duet;
  if (!d.parts) return '正在分句';
  if (!d.partner) return '等搭档上麦';
  if (!d.leadReady || !d.partnerReady) return '准备伴奏中';
  const next = duetRole(live, me, name, d.parts[index + 1]);
  return next ? (index < 0 ? '首句 · ' : '下句 · ') + next.label : '最后一句';
}
