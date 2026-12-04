import {channelConversationName,channelPlatformName} from './channel-display.mjs';
import {countTextTokens} from './text-token-count.mjs';

export const workMemoryEntryRule = '记录亲历且值得之后回忆的一件事，写 who（具体参与者）、where（事件地点）、what（具体事实）、feel（角色感受）。宿主按事件来源自动标注本地或频道、群聊或私聊。未知写“未知”，不推测。四字段 JSON 合计最多 100 个 o200k_base tokens；超限须精简后重试。';
const fields = ['who','where','what','feel'];
export const workMemoryEntryProperties = Object.fromEntries(fields.map(key=>[key,{type:'string',minLength:1}]));
export const workMemoryWriteParameters = {
  type:'object',additionalProperties:false,
  properties:{...workMemoryEntryProperties,content:{type:'string'},text:{type:'string'},score:{},impression_score:{}},
  anyOf:[{required:fields},{required:['content']},{required:['text']}],
};

function invalid(message) {throw Object.assign(new Error(message),{code:'WORK_MEMORY_ENTRY_INVALID'});}
export function workMemoryFields(row) {
  return Object.hasOwn(row,'what') ? Object.fromEntries(fields.map(key=>[key,row[key]])) : {};
}

export function workMemorySourceChannel(conv){
  if(!conv?.id)return null;
  const target=conv.channelTarget??{},local=conv.channel==='desktop',kind=conv.kind==='group'?'group':'private';
  const platform=local?'desktop':target.platform??conv.channel;
  const name=channelConversationName(conv),type=(local?'本地':channelPlatformName(platform))+(kind==='group'?'群聊':'私聊');
  const label=name&&!name.includes('（名称未获取）')?type+'·'+[...name].slice(0,24).join(''):type;
  return {conversationId:conv.id,platform,kind,label,...(target.accountId?{accountId:target.accountId}:{}),
    ...(target.externalTargetId||target.targetId?{targetId:target.externalTargetId||target.targetId}:{})};
}

export function normalizeWorkMemoryEntry(input,{legacyWho='未知',channel}={}) {
  let note;
  if (fields.some(key=>Object.hasOwn(input,key))) {
    if (!fields.every(key=>typeof input[key]==='string' && input[key].trim())) invalid(workMemoryEntryRule);
    note=Object.fromEntries(fields.map(key=>[key,input[key].trim()]));
  } else {
    const content=input.content??input.text;
    if(typeof content!=='string'||!content.trim())invalid(workMemoryEntryRule);
    note={who:legacyWho,where:'未知',what:content.trim(),feel:'未知'};
  }
  if(channel && note.where!==channel.label&&!note.where.startsWith(channel.label+' / ')){
    note.where=note.where==='未知'?channel.label:channel.label+' / '+note.where;
  }
  if(countTextTokens(JSON.stringify(note))>100)
    throw Object.assign(new Error('工作记忆超过 100 tokens；请精简四个字段并重新提交。'),{code:'WORK_MEMORY_ENTRY_TOO_LONG'});
  return note;
}

export function dreamWorkMemoryEntry(content,characterName) {
  const note={who:characterName,where:'梦中',what:'梦境（虚构）\n'+content,feel:'未知'};
  try {return normalizeWorkMemoryEntry(note);}
  catch(error) {if(error.code!=='WORK_MEMORY_ENTRY_TOO_LONG')throw error;}
  const title=content.match(/^#{1,6}\s+([^\n]+)/u)?.[1]?.trim();
  if (title) {
    try {return normalizeWorkMemoryEntry({...note,what:'做了一个梦（虚构）：'+title});}
    catch(error) {if(error.code!=='WORK_MEMORY_ENTRY_TOO_LONG')throw error;}
  }
  return normalizeWorkMemoryEntry({who:'我',where:'梦中',what:'做了一个梦（虚构），全文已存入梦境记录。',feel:'未知'});
}
