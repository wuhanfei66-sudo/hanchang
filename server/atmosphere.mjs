import {randomUUID} from 'node:crypto';import {atmosphereLevel} from '../shared/gifts.mjs';
export function atmosphereTotals(store,party,performance){
 const perf=store.get('SELECT id,user,status FROM performances WHERE id=? AND party=?',performance,party);if(!perf)return null;
 const current=store.get('SELECT COUNT(DISTINCT sender) people,COALESCE(SUM(cost),0) value FROM gifts WHERE party=? AND performance=?',party,performance);
 const total=store.get('SELECT COALESCE(SUM(g.cost),0) value FROM gifts g JOIN performances p ON p.id=g.performance WHERE g.party=? AND p.party=? AND p.user=?',party,party,perf.user).value;
 return {perf,...current,personValue:total,level:atmosphereLevel(current.people,current.value,total)};
}
export function recordAtmosphere(store,party,performance){
 const data=atmosphereTotals(store,party,performance);if(!data)return;
 const {perf,level}=data,key='atmosphere:'+performance,prior=store.setting(key,{level:0}),milestone='atmosphere-person:'+party+':'+perf.user,alreadyFourth=store.setting(milestone,false);
 // A late gift still counts towards the recipient's party total. It must not
 // start an effect for a performance that has already left the stage.
 if(data.personValue>=10000&&!alreadyFourth)store.set(milestone,true);
 if(!['preparing','singing','paused'].includes(perf.status))return;
 const changed=level>prior.level&&!(level===4&&alreadyFourth);
 store.set(key,{level:Math.max(level,prior.level),burst:changed?{id:randomUUID(),level,at:Date.now()}:prior.burst||null});
}
export function beginAtmosphere(store,party,performance){store.set('atmosphere-test-room:'+party,null);const data=atmosphereTotals(store,party,performance);if(data)store.set('atmosphere:'+performance,{level:data.personValue>=10000?4:0,burst:null});}
export function currentAtmosphere(store,party,live){
 if(!live){const test=store.setting('atmosphere-test-room:'+party,null);return test?{performance:'room-test:'+party,level:test.level,testing:true,burst:{...test,ageMs:Math.max(0,Date.now()-test.at)}}:null;}
 const earned=store.setting('atmosphere:'+live.id,null),test=store.setting('atmosphere-test:'+live.id,null),level=test?.level??earned?.level??atmosphereTotals(store,party,live.id)?.level;
 if(level===undefined)return null;const burst=test?{id:test.id,level:test.level,at:test.at}:earned?.burst;
 // Public DTO intentionally contains no sender, gift value, recipient score
 // or ranking. Reconnecting clients restore ambience without replaying bursts.
 return {performance:live.id,level,testing:!!test,burst:burst&&burst.level===level?{...burst,ageMs:Math.max(0,Date.now()-burst.at)}:null};
}
