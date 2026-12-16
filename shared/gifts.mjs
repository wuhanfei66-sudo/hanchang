export const GIFTS=Object.freeze([
 {name:'小花花',cost:1,icon:'flower'},
 {name:'666',cost:10,icon:'sparkles'},
 {name:'情书',cost:52,icon:'letter'},
 {name:'花式夸夸',cost:299,icon:'star'},
 {name:'一撮毛',cost:255,icon:'tuft'}
]);
export const ATMOSPHERE_TIERS=Object.freeze([{level:1,people:3,value:255},{level:2,people:6,value:1000},{level:3,people:9,value:2550}]);
export function atmosphereLevel(people,value,personValue=0){if(personValue>=10000)return 4;return ATMOSPHERE_TIERS.filter(t=>people>=t.people&&value>t.value).at(-1)?.level||0;}
