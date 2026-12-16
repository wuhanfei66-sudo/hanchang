import test from 'node:test';
import assert from 'node:assert/strict';
import {movieScene,movieRatios,normalizeMovieDesign} from '../shared/mv-design.mjs';
test('自定义位置、比例和边缘约束',()=>{
 for(const ratio of [...movieRatios,'3:1','1:3']){
  for(const scale of [.35,1,2.4,100,NaN]){
   const design=normalizeMovieDesign({ratio,placements:{avatar:{x:4,y:-2,scale},lyrics:{x:0,y:0,scale},progress:{scale,x:3,y:1}}});
   const model=movieScene(design);
   for(const b of Object.values(model.boxes)){
    assert(b.x>=0&&b.y>=0&&b.x+b.width<=design.width&&b.y+b.height<=design.height);
   }
   assert.equal(model.avatar.diameter,model.boxes.avatar.height);
   assert.equal(model.boxes.avatar.y,0);
   assert.equal(model.boxes.progress.y+model.boxes.progress.height,design.height);
  }
 }
});
test('默认布局六种画幅无重叠',()=>{
 for(const ratio of movieRatios){
  for(let mask=0;mask<64;mask++){
   const opts={ratio};
   const keys=['avatar','title','singer','lyrics','wave','progress'];
   for(const [i,k] of keys.entries())opts[k]=k==='wave'?(mask&16?'bars':'off'):!!(mask&(1<<i));
   const scene=movieScene(normalizeMovieDesign(opts));
   const shown=keys.filter((_,i)=>mask&(1<<i));
   for(const [j,key] of shown.entries())for(const other of shown.slice(j+1)){
    const a=scene.boxes[key],b=scene.boxes[other];
    const overlapX=Math.min(a.x+a.width,b.x+b.width)-Math.max(a.x,b.x);
    const overlapY=Math.min(a.y+a.height,b.y+b.height)-Math.max(a.y,b.y);
    assert(overlapX<2||overlapY<2,[ratio,mask,key,other,overlapX,overlapY].join(' '));
   }
  }
 }
});
