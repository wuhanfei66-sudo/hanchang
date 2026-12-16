import {check} from './store.mjs';

// An idle room keeps its invitation, membership and history. Only the live
// capacity reservation expires. Never reuse "ended" (it affects retention).
export function roomSlots(store,clients,rooms,idleMs=30*60_000){
 store.db.exec('CREATE TABLE IF NOT EXISTS room_idle (party TEXT PRIMARY KEY REFERENCES parties(id) ON DELETE CASCADE, since INTEGER, asleep INTEGER NOT NULL DEFAULT 0)');
 const visible="status='active' AND NOT EXISTS(SELECT 1 FROM room_idle i WHERE i.party=parties.id AND i.asleep=1)";
 const sleeping=id=>!!store.get('SELECT asleep FROM room_idle WHERE party=?',id)?.asleep;
 function sweep(now=Date.now()){
  const present=new Set([...clients].filter(c=>c.ws.readyState===1).map(c=>c.party));
  for(const {id} of store.all('SELECT id FROM parties WHERE '+visible)){
   const current=store.get('SELECT since FROM room_idle WHERE party=?',id);
   if(present.has(id)||rooms.get(id)?.live){
    if(current)store.run('DELETE FROM room_idle WHERE party=?',id);
   }else if(!current){
    store.run('INSERT INTO room_idle(party,since) VALUES(?,?)',id,now);
   }else if(now-current.since>=idleMs){
    store.run('UPDATE room_idle SET asleep=1 WHERE party=?',id);
   }
  }
 }
 function capacity(){
  sweep();
  check(store.get('SELECT COUNT(*) n FROM parties WHERE '+visible).n<8,'同时使用的歌房已满，请稍后再试。休眠歌房的记录会保留。',409);
 }
 function wake(id){
  const row=store.get('SELECT asleep FROM room_idle WHERE party=?',id);
  if(!row)return;
  if(row.asleep)capacity();
  store.run('DELETE FROM room_idle WHERE party=?',id);
 }
 sweep();
 return {sleeping,sweep,capacity,wake,visible};
}
