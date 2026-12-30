// All levels are applied by the room, never to the local microphone or tape.
export function levelControl(channel, id, text, value=100) {
 const maximum=channel==='voice'?200:channel==='backing'?150:400;
 return '<label class="room-level"><span>'+text+'</span><output>'+value+'%</output>'+
   '<input type="range" min="0" max="'+maximum+'" step="5" aria-label="'+text+
   '" data-level="'+channel+'" data-owner="'+id+'" value="'+value+'"></label>';
}

export function chatControl(id, name, state, self=false) {
 const level=state.voice?.levels?.[id]??100;
 const close=self?'':'<button class="quiet danger chat-close" data-action="close-chat-mic" data-user="'+id+'">强制闭麦</button>';
 return '<div class="chat-control">'+levelControl('voice',id,name+'的语音',level)+close+'</div>';
}

export function showStageLevels(state, esc, layer) {
 const p=state.live;
 const who=id=>esc(state.members.find(m=>m.id===id)?.name||'演唱者');
 const row=(ch,title)=>levelControl(ch,p.id,title,p.levels?.[ch]);
 const partner=p.duet?.partner;
 layer('本首音量','<div class="stack stage-levels" data-performance="'+p.id+'">'+
  '<p class="muted">全房观众生效，下一首自动恢复。不会改变歌手耳机里的声音和保存的录音。</p>'+
  row('lead',who(p.user)+'的人声')+(partner?row('partner',who(partner)+'的人声'):'')+
  row('backing','伴奏')+'<small class="muted">100% 为当前公共调音的音量。松开滑块生效。</small>'+
  '<button type="button" data-action="stage-reset" class="secondary">恢复本首默认音量</button></div>', 'stage-levels');
}

export function refreshLevels(el,state) {
 for(const input of el.querySelectorAll('input[data-level]')){
  const {level,owner}=input.dataset;
  const holder=input.closest('.chat-control');
  const seat=state.voice?.seats.find(s=>s.user===owner);
  const close=holder?.querySelector('.chat-close');
  if(close)close.hidden=!seat;
  if(input.dataset.edited||input.matches(':active'))continue;
  input.value=(level==='voice'?state.voice?.levels?.[owner]:state.live?.levels?.[level])??100;
  input.closest('label').querySelector('output').textContent=input.value+'%';
 }
}

export function bindLevels(root,act,notify,getState) {
 const pending=new WeakMap();
 root.addEventListener('input',event=>{
  const input=event.target;
  if(!input.matches('input[data-level]'))return;
  input.dataset.edited='1';
  input.closest('label').querySelector('output').textContent=input.value+'%';
 });
 root.addEventListener('change',event=>{
  const input=event.target;
  if(!input.matches('input[data-level]'))return;
  const {owner,level}=input.dataset,volume=Number(input.value);
  const state=getState(),party=state?.party.id;
  const next=(pending.get(input)||Promise.resolve()).then(async()=>{
   if(getState()?.party.id!==party)return;
   if(level==='voice')await act('voice-level',{user:owner,level:volume});
   else await act('stage-level',{performance:owner,channel:level,level:volume});
  }).catch(error=>{
   delete input.dataset.edited;
   if(input.isConnected&&getState())refreshLevels(root,getState());
   notify(error.message);
  }).finally(()=>{
   if(pending.get(input)===next){pending.delete(input);delete input.dataset.edited;}
  });
  pending.set(input,next);
 });
}
