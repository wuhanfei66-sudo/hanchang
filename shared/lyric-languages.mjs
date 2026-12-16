export const LYRIC_LANGUAGES=[['auto','自动识别'],['zh','中文'],['yue','粤语'],['en','英语'],['ja','日语'],['ko','韩语'],['ru','俄语'],['fr','法语'],['de','德语'],['es','西班牙语'],['pt','葡萄牙语'],['it','意大利语'],['vi','越南语'],['th','泰语'],['id','印尼语'],['ms','马来语'],['tl','菲律宾语'],['hi','印地语'],['ar','阿拉伯语'],['nl','荷兰语'],['sv','瑞典语'],['da','丹麦语'],['fi','芬兰语'],['no','挪威语'],['el','希腊语'],['pl','波兰语'],['cs','捷克语'],['hu','匈牙利语'],['ro','罗马尼亚语'],['bg','保加利亚语'],['hr','克罗地亚语'],['sk','斯洛伐克语'],['uk','乌克兰语'],['is','冰岛语'],['tr','土耳其语']];
export const validLyricLanguage=value=>LYRIC_LANGUAGES.some(([code])=>code===value);
export function detectLyricLanguage(text,requested='auto'){
 if(requested!=='auto'&&validLyricLanguage(requested))return requested;
 if(/[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(text))return 'ja';
 if(/\p{Script=Hangul}/u.test(text))return 'ko';
 if(/\p{Script=Han}/u.test(text)&&!/[a-zA-Z\p{Script=Cyrillic}\p{Script=Arabic}]/u.test(text))return 'zh';
 return '';
}
