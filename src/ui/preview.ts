import type {Snapshot} from './types'
// Design-only, never used in a production session or exported as conversation history.
export const preview:Snapshot={
characters:[{id:'aiko',name:'助手',role:'administrator',persona:'通用协作助手。',avatar:'助',avatarUrl:'/mockup/avatars/sample-1.jpg',color:'#64748b',version:1,proactiveMessagesEnabled:false,state:{emotion:'平静'}},{id:'companion-a',name:'同行者 A',role:'companion',persona:'通用对话角色示例。',avatar:'甲',avatarUrl:'/mockup/avatars/sample-2.jpg',color:'#568795',version:1,proactiveMessagesEnabled:false,state:{emotion:'期待'}},{id:'companion-b',name:'同行者 B',role:'companion',persona:'通用对话角色示例。',avatar:'乙',avatarUrl:'/mockup/avatars/sample-3.jpg',color:'#81709a',version:1,proactiveMessagesEnabled:false,state:{emotion:'放松'}}],
conversations:[{id:'welcome',title:'单聊示例',kind:'direct',participantIds:['aiko'],channel:'desktop',lastMessage:'每个会话保留独立的消息记录。',lastMessageAt:'2026-10-29T06:26:08Z',scheduler:{enabled:true},version:1},{id:'shared',title:'群聊示例',kind:'group',participantIds:['aiko','companion-a','companion-b'],channel:'desktop',lastMessage:'如何添加参与角色？',lastMessageAt:'2026-10-29T06:20:00Z',scheduler:{enabled:true},version:1}],
messages:[{id:'1',conversationId:'welcome',text:'想确认一下多角色群聊的设置。',role:'user',sender:{id:'owner',name:'你',type:'human'},createdAt:'2026-10-29T06:26:00Z',status:'delivered'},{id:'2',conversationId:'welcome',text:'先添加参与角色，再在设置中开启角色自主参与对话。',role:'assistant',sender:{id:'aiko',name:'助手',type:'character'},createdAt:'2026-10-29T06:26:04Z',status:'delivered'},{id:'3',conversationId:'welcome',text:'每个会话保留独立的消息记录。',role:'assistant',sender:{id:'aiko',name:'助手',type:'character'},createdAt:'2026-10-29T06:26:08Z',status:'delivered'}],
prompts:[],settings:{taskWorkspaceRetentionHours:24,memoryUpdateInterval:5,version:1,developerMode:false,theme:'dark',accentColor:'#116dd2',accentTextMode:'auto',appearance:{transparency:50,blur:'system'},timeZone:'Asia/Shanghai',petEnabled:false},activity:[]}

const photo={id:'sample-portrait',url:'/mockup/avatars/sample-1.jpg',alt:'角色头像样张'}
const moment={
  id:'sample-moment',characterId:'aiko',text:'整理了今天的头像样张。',images:[photo],
  createdAt:'2026-10-29T01:00:00Z',
}
const schedule={
  id:'sample-schedule',characterId:'aiko',title:'整理相册',enabled:true,effectiveEnabled:true,
  scheduleType:'once',nextRunAt:'2026-10-29T10:00:00Z',version:1,
}
const unconfigured={available:false,status:'unconfigured'}
const emptySearchOperation=(supportedProviders:string[])=>({
  enabled:false,order:[],providers:[],available:false,supportedProviders,state:{...unconfigured},
})

// URLs correspond to the conversations in the design snapshot above. An
// unimplemented panel must fail locally, even when the backend is available.
export function readPreviewResource(path:string):unknown {
  const url=new URL(path,'http://preview.invalid')
  if(url.origin!=='http://preview.invalid')throw new Error('预览数据不存在')
  switch(url.pathname){
    case '/snapshot': return structuredClone(preview)
    case '/bootstrap': return {}
    case '/settings': return structuredClone(preview.settings)
    case '/runtime/status': return {status:'stopped',mode:'bundled',ok:false,modelConfigured:false}
    case '/runtime/native-tools': return {status:'disconnected',version:1,targetId:'preview',generation:null,catalogRevision:null,tools:[]}
    case '/plugins': return {plugins:[]}
    case '/channels': return {plugins:[],connections:[]}
    case '/model-providers': return {version:1,providers:[],assignments:{conversation:null,tone:null,worker:null,groupScheduler:null,workerOverrides:{}}}
    case '/search/status':
      return {version:1,schemaVersion:4,available:false,fetchAvailable:false,search:{...unconfigured},fetch:{...unconfigured},
        operations:{search:emptySearchOperation(['tavily','deepseek']),fetch:emptySearchOperation(['deepseek'])}}
    case '/characters/aiko/moments':
      return structuredClone({items:[moment],nextCursor:null})
    case '/conversations/welcome/album':
      if(url.searchParams.get('characterId')!=='aiko')break
      return {items:[{...photo,createdAt:moment.createdAt,source:{kind:'moment',momentId:moment.id,imageIndex:0}}],nextCursor:null}
    case '/characters/aiko/emojis':
    case '/characters/companion-a/emojis':
    case '/characters/companion-b/emojis':
      return {items:[],total:0,offset:0,limit:30}
    case '/characters/aiko/schedule':
      return {items:[{...schedule}],timeZone:'Asia/Shanghai'}
    case '/conversations/shared/schedule':
      return {items:[{...schedule,id:'sample-group-task',title:'群聊日程提醒'}],timeZone:'Asia/Shanghai'}
    case '/conversations/welcome/role-skills/aiko':
      return {status:'ready',items:[{id:'sample-album',kind:'skill',name:'图片整理',description:'整理相册中的图片。',enabled:true}],version:1}
  }
  throw new Error('预览数据不存在')
}
