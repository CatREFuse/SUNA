import {resolveSunaCue} from './suna-plana.js';

const descriptions=[
  [/害羞|脸红|不好意思/,'shy'],[/欣喜|开心|高兴|快乐/,'happy'],[/惊讶|惊喜|吃惊/,'surprised'],
  [/愤怒|生气|恼火/,'angry'],[/难过|悲伤|沮丧/,'sad'],[/困倦|困了|打哈欠/,'sleepy'],
  [/疑惑|困惑/,'confused'],[/好奇|观察/,'inspecting'],[/平静|沉静|安心/,'calm']
];
export function emotionKey(emotion){
  const raw=typeof emotion==='string'?emotion:emotion?.key??emotion?.desc??emotion?.description;
  if(typeof raw==='string'){
    const key=raw.trim().toLowerCase();
    if(resolveSunaCue({state:key,expression:key}))return key;
    for(const [pattern,id] of descriptions)if(pattern.test(key))return id;
  }
  const pad=emotion?.pad;
  if(Number.isFinite(pad?.p)&&Number.isFinite(pad?.a)){
    if(pad.p>.55)return 'happy';
    if(pad.p<-.5)return pad.a>.5?'angry':'sad';
    if(pad.a<-.55)return 'sleepy';
  }
  return 'idle';
}
