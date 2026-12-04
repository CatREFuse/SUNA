export const defaultPetPresentation = () => ({state:null,expression:null,scale:1,idle:[]});
const key = value => typeof value==='string' && value.length>0 && value.length<=200 && !/[\x00-\x1f]/u.test(value);
export function normalizePetPresentation(value={}) {
  if(!value||typeof value!=='object'||Array.isArray(value))throw Error('桌宠设置无效');
  const result=defaultPetPresentation();
  for(const name of ['state','expression']){
    if(value[name]!==undefined&&value[name]!==null&&!key(value[name]))throw Error('桌宠状态无效');
    result[name]=value[name]??null;
  }
  if(value.scale!==undefined){
    if(typeof value.scale!=='number'||!Number.isFinite(value.scale)||value.scale<.5||value.scale>2)throw Error('桌宠大小无效');
    result.scale=value.scale;
  }
  if(value.idle!==undefined){
    if(!Array.isArray(value.idle)||value.idle.length>128)throw Error('待机编排无效');
    const used=new Set();
    result.idle=value.idle.map(item=>{
      if(!item||!key(item.animation)||used.has(item.animation)||!Number.isFinite(item.seconds)||item.seconds<1||item.seconds>3600)throw Error('待机动画或频率无效');
      used.add(item.animation);return {animation:item.animation,seconds:item.seconds};
    });
  }
  return result;
}
export function sideForPet(bounds,workArea,tolerance=20){
  const left=bounds.x-workArea.x,right=workArea.x+workArea.width-bounds.x-bounds.width;
  if(left>tolerance&&right>tolerance)return null;
  return left<=right?'st_side_left':'st_side_right';
}
export function animationStateName(value){return value.replace(/^Plana_Personal_/u,'');}
export function isSideState(value){return /^(?:st_)?side[_-](?:left|right)$/iu.test(animationStateName(value));}

export function isPersistentPetState(value){const name=animationStateName(value);return !isSideState(name)&&(/^(?:st_|state[_-])/iu.test(name)||/^(?:Idle|Listen|Breathe|MacBook|Tablet|BedSleep|GroundWatch|UmbrellaRest)$/iu.test(name));}

// Pick only capabilities the current outfit really has. A side/manual change
// resets the idle clock so leaving an edge restores the sequence immediately.
export function createPetMotionSelector(){
 let signature='',index=0,until=0,current=null;
 return (presentation,side,has,time)=>{
  const direct=side&&has(side)?side:presentation?.state&&has(presentation.state)?presentation.state:null;
  const entries=(presentation?.idle??[]).filter(item=>has(item.animation));
  const next=JSON.stringify([direct,entries]);
  if(next!==signature){signature=next;index=0;until=0;current=null;}
  if(direct)return direct;
  if(!entries.length)return null;
  if(time>=until||!current){const entry=entries[index++%entries.length];current=entry.animation;until=time+entry.seconds;}
  return current;
 };
}
