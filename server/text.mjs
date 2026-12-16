// Recover only reversible UTF-8 bytes that were interpreted as Latin-1.
// Valid Chinese names and genuine Latin accented names remain intact.
export function repairFilename(text){
 if(typeof text!=='string'||![...text].every(c=>c.codePointAt(0)<=255))return text;
 try{const decoded=new TextDecoder('utf-8',{fatal:true}).decode(Buffer.from(text,'latin1'));return /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(decoded)?decoded:text;}catch{return text;}
}
