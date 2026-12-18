import {scrypt,randomBytes,timingSafeEqual} from 'node:crypto';
import {promisify} from 'node:util';
import {check} from './store.mjs';

const derive=promisify(scrypt);
export function installDirectory(app,{clients,rooms,store,limit,stateJson,slots}){
 const options=id=>store.setting('room-policy:'+id,{visibility:'private'});
 let hashing=0;
 async function digest(value,salt){
  check(typeof value==='string'&&value.length<=64&&value.trim(),'密码应为 1 到 64 个字符');
  check(hashing<2,'正在核对密码，请稍后再试',429);
  hashing++;
  try{return await derive(value,salt,32);}finally{hashing--;}
 }
 app.get('/api/rooms',(req,res)=>{
  limit('directory:'+req.ip,120);
  const list=[];
  for(const p of store.all("SELECT id,name,created FROM parties WHERE "+slots.visible+" ORDER BY created DESC LIMIT 8")){
   const {visibility,hash}=options(p.id);
   if(!['full','count','basic'].includes(visibility))continue;
   const item={id:p.id,name:p.name,locked:!!hash};
   if(visibility!=='basic'){
    const members=new Map();
    for(const c of clients)if(c.party===p.id&&c.ws.readyState===1)members.set(c.user.id,c.user.name);
    Object.assign(item,{count:members.size,created:p.created,playing:!!rooms.get(p.id)?.live});
    if(visibility==='full')item.names=[...members.values()];
   }
   list.push(item);
  }
  res.set('Cache-Control','private, no-store').json({rooms:list,now:Date.now()});
 });
 app.get('/api/me',(req,res)=>{
  const now=Date.now();
  const parties=store.all("SELECT p.* FROM parties p JOIN members m ON m.party=p.id WHERE m.user=? AND (p.status='active' OR p.ended>?) ORDER BY (p.status='active') DESC,p.created DESC LIMIT 30",req.user.id,now-86400000);
  for(const p of parties)if(p.status==='active'&&slots.sleeping(p.id))p.sleeping=true;
  res.set('Cache-Control','private, no-store').json({user:{...req.user,admin:!!store.setting('admin-user:'+req.user.id,false)},parties,now});
 });
 app.post('/api/parties',async(req,res)=>{
  limit('create:'+req.user.id,5);
  const visibility=req.body.visibility??'full';
  check(['full','count','basic','private'].includes(visibility),'请选择公开范围');
  const policy={visibility};
  if(req.body.password!=null&&req.body.password!==''){
   policy.salt=randomBytes(16).toString('hex');
   policy.hash=(await digest(req.body.password,policy.salt)).toString('hex');
  }
  slots.capacity();
  const party=store.createParty(req.user.id,String(req.body.name||'今晚一起唱').trim().slice(0,30));
  if(!store.setting('admin-user:'+req.user.id,false))store.set('member-room:'+party.id,true);
  store.set('room-policy:'+party.id,policy);
  res.json(party);
 });
 app.post('/api/join',async(req,res)=>{
  limit('join:'+req.user.id,20);
  const byList=!!req.body.roomId;
  const row=store.get('SELECT * FROM parties WHERE '+(byList?'id':'code')+'=?',String(byList?req.body.roomId:req.body.code||''));
  const policy=row&&options(row.id);
  check(row&&(!byList||row.status==='active'&&policy.visibility!=='private'),'邀请不存在',404);
  if(policy.hash&&row.owner!==req.user.id&&row.status==='active'){
   check(req.body.password,'请输入歌房密码',428);
   limit('password:'+req.ip+':'+row.id,20);
   const attempt=await digest(req.body.password,policy.salt);
   check(timingSafeEqual(attempt,Buffer.from(policy.hash,'hex')),'歌房密码不正确',428);
  }
  // Authentication (including password hashing) must finish before reserving a slot.
  const p=store.transaction(()=>{
   const fresh=store.party(row.id);
   check(fresh.status===row.status,'歌房状态已变化，请重新加入',409);
   if(fresh.status==='active')slots.wake(row.id);
   return store.join(row.code,req.user.id);
  });
  if(store.setting('admin-user:'+req.user.id,false))store.run("UPDATE members SET role='admin' WHERE party=? AND user=?",p.id,req.user.id);
  const firstUse=!store.setting('onboarding:'+req.user.id);
  res.type('application/json').send(stateJson(p.id,req.user.id,{firstUse}));
 });
}
