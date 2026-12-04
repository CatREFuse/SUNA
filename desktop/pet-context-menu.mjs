import {isSideState} from '../src/shared/pet-presentation.mjs';
const intervals=[5,10,20,30,60,120,300];
export function petMenuTemplate({settings,capabilities,change,chat,showMain,toggleThrough,hide,clickThrough,mainUnresponsive=false,reloadMain}){
  const choices=(kind,selected,field)=>[
    {label:'自动',type:'radio',checked:selected===null,click:()=>change({[field]:null})},
    ...kind.map(item=>({label:item.label,type:'radio',checked:selected===item.id,click:()=>change({[field]:item.id})})),
  ];
  const animations=capabilities.animations.filter(item=>!isSideState(item.id));
  const order=settings.idle.map(item=>item.animation);
  const arranged=[...animations].sort((a,b)=>{
    const ai=order.indexOf(a.id),bi=order.indexOf(b.id);
    return (ai===-1?Infinity:ai)-(bi===-1?Infinity:bi);
  });
  const idle=arranged.map(item=>{
    const index=settings.idle.findIndex(entry=>entry.animation===item.id),entry=settings.idle[index];
    const toggle=()=>change(current=>({...current,idle:entry?current.idle.filter(other=>other.animation!==item.id):[...current.idle,{animation:item.id,seconds:30}]}));
    const move=direction=>change(current=>{
      const items=[...current.idle],position=items.findIndex(other=>other.animation===item.id),next=position+direction;
      if(position>=0&&next>=0&&next<items.length)[items[position],items[next]]=[items[next],items[position]];
      return {...current,idle:items};
    });
    return {label:item.label+(entry?' · '+entry.seconds+' 秒':''),submenu:[
      {label:'加入编排',type:'checkbox',checked:!!entry,click:toggle},
      {label:'间隔',enabled:!!entry,submenu:intervals.map(seconds=>({label:seconds+' 秒',type:'radio',checked:entry?.seconds===seconds,
        click:()=>change(current=>({...current,idle:current.idle.map(other=>other.animation===item.id?{...other,seconds}:other)}))}))},
      {label:'向前移动',enabled:index>0,click:()=>move(-1)},
      {label:'向后移动',enabled:index>=0&&index<settings.idle.length-1,click:()=>move(1)},
    ]};
  });
  return [
    {label:'启动主面板',click:showMain},
    ...(mainUnresponsive?[{label:'重新加载无响应的主面板',click:reloadMain}]:[]),
    {type:'separator'},
    {label:'聊天',click:chat},
    {label:'持续状态',enabled:capabilities.states.length>0||settings.state!==null,submenu:choices(capabilities.states.filter(item=>!isSideState(item.id)),settings.state,'state')},
    {label:'表情',enabled:capabilities.expressions.length>0||settings.expression!==null,submenu:choices(capabilities.expressions,settings.expression,'expression')},
    {label:'大小',submenu:[.5,.75,1,1.25,1.5,2].map(scale=>({label:Math.round(scale*100)+'%',type:'radio',checked:settings.scale===scale,click:()=>change({scale})}))},
    {label:'待机编排',enabled:animations.length>0||settings.idle.length>0,submenu:[{label:'使用默认编排',type:'checkbox',checked:settings.idle.length===0,click:()=>change({idle:[]})},...idle]},
    {type:'separator'},
    {label:clickThrough?'恢复鼠标交互':'开启点击穿透',type:'checkbox',checked:clickThrough,click:toggleThrough},
    {label:'隐藏桌宠',click:hide},
  ];
}
