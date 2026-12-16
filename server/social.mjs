import fs from 'node:fs';import path from 'node:path';import {createHash} from 'node:crypto';
import {GIFTS} from '../shared/gifts.mjs';
export const giftNames=GIFTS.map(g=>g.name);
export const giftTemplates=[(n,g)=>`${n}收到了「${g}」`,(n,g)=>`「${g}」送到了${n}的舞台`,(n,g)=>`${n}收获了一份「${g}」`,(n,g)=>`一份「${g}」为${n}的演唱添彩`,(n,g)=>`${n}的歌声收到了「${g}」`,(n,g)=>`${n}收到了一份暖心的「${g}」`,(n,g)=>`「${g}」为${n}送上喝彩`,(n,g)=>`${n}又收获了「${g}」`];
export function giftNotice(name,kind,id){return giftTemplates[parseInt(createHash('sha256').update(id).digest('hex').slice(0,8),16)%giftTemplates.length](name,giftNames[kind]);}
export function stickerLibrary(dir){let manifest;try{manifest=JSON.parse(fs.readFileSync(path.join(dir,'stickers/manifest.json'),'utf8'));}catch{return [];}
 return (manifest.items||[]).filter(item=>/^[a-f0-9]{20}$/.test(item.id)&&typeof item.name==='string'&&item.name.length<=40).map(item=>({id:item.id,name:item.name}));
}
export function publicGiftText(text){return text.replace(/^送给(.+)《.*》(.+)$/u,(_,name,gift)=>`${name}收到了「${gift}」`);}
export function summarizeParty(store,party){const p=store.party(party);if(p.status!=='ended')throw Object.assign(Error('歌会结束后才整理统计'),{status:409});
 const performances=store.all('SELECT p.id,p.user,u.name,s.title,p.started,p.ended,COUNT(g.id) gifts,COALESCE(SUM(g.cost),0) score FROM performances p JOIN users u ON u.id=p.user JOIN songs s ON s.id=p.song LEFT JOIN gifts g ON g.performance=p.id WHERE p.party=? GROUP BY p.id ORDER BY score DESC,p.started',party);
 const people=new Map();for(const item of performances){const value=people.get(item.user)||{user:item.user,name:item.name,score:0,gifts:0,songs:0};value.score+=item.score;value.gifts+=item.gifts;value.songs++;people.set(item.user,value);}
 const result={party:p.id,name:p.name,ended:p.ended,generated:Date.now(),people:[...people.values()].sort((a,b)=>b.score-a.score),performances};store.set('results:'+party,result);return result;
}
