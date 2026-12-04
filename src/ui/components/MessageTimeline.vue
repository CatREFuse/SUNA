<script setup lang="ts">
import {computed,shallowReactive,nextTick,onMounted,onBeforeUnmount,ref,watch} from 'vue'
import {indexDirectInputs,directInputLabel,directInputNeedsQuery,directInputVisible} from '../direct-input-state.mjs'
import type {Message,Conversation,Character,SchedulerThought} from '../types'
import type {ObservabilityRound,ObservabilityItem} from '../conversation-observability'
import {latestOutgoingMessage,outgoingStatus,privateDisplayReadAt,privateProcessingInput,privateTypingDelay,ongoingPrivateInput} from '../outgoing-message-status.mjs'
import {conversationTime,messageOnRight} from '../conversation-state.mjs'
import {roundMessages} from '../round-message-association.mjs'
import {visibleSchedulerThoughts,schedulerTimelineItems} from '../channel-scheduler-projection.mjs'
import ProcessingDots from './ProcessingDots.vue'
import CharacterAvatar from './CharacterAvatar.vue'
import MessageContent from './MessageContent.vue'
import RoundUsage from './RoundUsage.vue'
import TooltipButton from './TooltipButton.vue'
import {localRoleMarker} from '../local-role-ui.mjs'
import {isVisibleHookMessage,isHiddenHookMessage} from '../hook-message-ui.mjs'
import {replyMotion,replyMask,createReplyQueue,paceReply,firstReplyBubble} from '../reply-motion.mjs'
import {sendMotion,bezier,clamp} from '../send-motion-tokens.mjs'
import {FollowController,motionConstants,sanitizeSnapshotIds} from '../grok-motion.mjs'
type TimelineMessage=Message&{renderKey?:string;localPending?:boolean;localStatus?:string;deliveryUncertain?:boolean;localAttachments?:Array<{key?:string;name:string;kind?:string;previewUrl?:string;width?:number;height?:number}>;replyPreview?:{messageId:string;sender:{name:string};text:string;kind:string}}
const props=withDefaults(defineProps<{messages:TimelineMessage[];personalAvatarUrl?:string;perspectiveId?:string;channelViewRole?:string;removeMessage?:(message:Message)=>Promise<void>;directInputs?:import('../types').DirectChatInput[];conversation?:Conversation;characters:Character[];activeRuns:Array<{characterId:string;conversationId?:string;runId?:string;privateInputId?:string;privateInputAdmitted?:boolean}>;pending:Array<{characterId:string;conversationId?:string}>;active:boolean;historyReady?:boolean;canReply?:boolean;privateInputBatch?:boolean;canQueryReceipt?:boolean;sendProgressVisible?:boolean;designPreview?:boolean;rounds?:ObservabilityRound[];perRound?:boolean;records?:ObservabilityItem[];schedulerThoughts?:SchedulerThought[]}>(),{rounds:()=>[],records:()=>[],schedulerThoughts:()=>[],perRound:false,historyReady:true,canReply:false,canQueryReceipt:false,designPreview:false})
const emit=defineEmits<{scroll:[Event];reply:[Message];queryReceipt:[Message]}>()
const element=ref<HTMLElement>()
const character=(id:string)=>props.characters.find(person=>person.id===id)
const associatedRounds=computed(()=>props.perRound?roundMessages(props.messages,props.rounds,props.records):new Map())
const thoughts=computed(()=>visibleSchedulerThoughts(props.channelViewRole?props.schedulerThoughts.filter(row=>row.characterId===props.channelViewRole):props.schedulerThoughts,props.conversation,props.characters))
const privateTimeline=computed(()=>props.conversation?.kind==='direct')
const thoughtsOnRight=computed(()=>messageOnRight({sender:{type:'character'}},props.conversation))
const queuedReplyKeys=ref(new Set<string>())
const visibleMessages=computed(()=>props.messages.filter(item=>!isHiddenHookMessage(item)&&!queuedReplyKeys.value.has(item.renderKey??item.id)))
const timelineItems=computed(()=>schedulerTimelineItems(visibleMessages.value,thoughts.value).map((item:any)=>
 item.kind==='message'?{...item,key:item.message.renderKey??item.key}:item))
const content=ref<HTMLElement>(),pinned=ref(true),dismissed=ref(''),actionNotice=ref('')
let processingTimer:ReturnType<typeof setTimeout>|undefined
const showProcessing=ref(false),pageVisible=ref(typeof document==='undefined'||!document.hidden)
function pageVisibility(){pageVisible.value=!document.hidden;if(!pageVisible.value)retireEntries()}
onMounted(()=>document.addEventListener('visibilitychange',pageVisibility))
onBeforeUnmount(()=>document.removeEventListener('visibilitychange',pageVisibility))
let renderedConversationId='',restorationPending=true,copyEpoch=0
let follow:FollowController|undefined,disposed=false,generation=0,dismissTimer:ReturnType<typeof setTimeout>|undefined
const deleteTarget=ref<TimelineMessage>(),deleting=ref(false),deletionKey=ref('')
const openingKeys=ref(new Set<string>())
const removalAnimations=new Set<Animation>()
const settlingRows=new WeakMap<Element,Animation>()
function cancelRemovalMotion(){for(const animation of removalAnimations)animation.cancel();removalAnimations.clear()}
function deletable(message:TimelineMessage){return !!props.removeMessage&&!message.localPending&&message.interaction?.status!=='pending'&&!localRoleMarker(message)&&!isVisibleHookMessage(message)}
const deleteSize=ref({width:0,height:0})
const rowFor=(message:TimelineMessage)=>messageNodes.get(message.renderKey??message.id)
async function askDelete(message:TimelineMessage){
 if(!props.active||deleting.value||!deletable(message))return
 const box=rowFor(message)?.querySelector('.message-content')?.getBoundingClientRect()
 deleteSize.value={width:box?.width??0,height:box?.height??0}
 deleteTarget.value=message
 await nextTick()
 rowFor(message)?.querySelector<HTMLButtonElement>('.cancel-delete')?.focus({preventScroll:true})
}
async function cancelDelete(){
 const target=deleteTarget.value
 if(!target||deleting.value)return
 deleteTarget.value=undefined
 await nextTick()
 rowFor(target)?.focus({preventScroll:true})
}
async function confirmDelete(){
 const target=deleteTarget.value,remove=props.removeMessage
 if(!target||!remove||deleting.value||target.conversationId!==props.conversation?.id)return
 deleting.value=true;deletionKey.value=target.renderKey??target.id
 const row=rowFor(target)
 const focusAfter=(row?.nextElementSibling??row?.previousElementSibling) as HTMLElement|null
 try{
  await remove(target);await nextTick()
  if(target.conversationId===props.conversation?.id){
   actionNotice.value=''
   if(!document.activeElement||document.activeElement===document.body)(focusAfter?.isConnected&&focusAfter.matches('[data-message]')?focusAfter:element.value)?.focus({preventScroll:true})
  }
 }catch(error){
  if(target.conversationId===props.conversation?.id){actionNotice.value=error instanceof Error?error.message:'删除失败，请重试';row?.focus({preventScroll:true})}
 }finally{deleteTarget.value=undefined;deleting.value=false;deletionKey.value=''}
}
function captureRemoval(){
 const viewport=element.value,container=content.value,target=messageNodes.get(deletionKey.value)
 if(!viewport||!container||!target||!props.active||document.hidden||morphKey.value||flowRunning)return
 const bubble=target.querySelector<HTMLElement>('.delete-confirmation')??target.querySelector<HTMLElement>('.message-content')
 if(!bubble)return
 const bounds=viewport.getBoundingClientRect(),box=bubble.getBoundingClientRect()
 if(box.bottom<=bounds.top||box.top>=bounds.bottom)return
 const prior:Array<{row:HTMLElement;top:number;visualTop:number}>=[]
 let anchor:HTMLElement|undefined,anchorTop=0,belowTarget=false
 for(const row of container.querySelectorAll<HTMLElement>('article[data-message]')){
  const rect=row.getBoundingClientRect()
  if(row===target){belowTarget=true;continue}
  if(belowTarget){anchor=row;anchorTop=rect.top;break}
  if(rect.bottom>bounds.top&&rect.top<bounds.bottom){
   const body=row.firstElementChild
   prior.push({row,top:rect.top,visualTop:body?.getBoundingClientRect().top??rect.top})
  }
 }
 const wasPinned=follow?.pinned??true
 const original=target.querySelector<HTMLElement>('[data-morph-target]')??bubble
 const clone=original.cloneNode(true) as HTMLElement
 clone.style.removeProperty('display')
 clone.querySelectorAll('iframe,video,audio,input,textarea,dialog').forEach(node=>node.remove())
 sanitizeSnapshotIds(clone)
 const ghost=document.createElement('div');ghost.className=target.className;ghost.classList.add('deleted-ghost')
 ghost.setAttribute('aria-hidden','true');ghost.inert=true;ghost.append(clone)
 return ()=>{
  if(!props.active||!viewport.isConnected)return
  // Keep the surviving row below the gap in place even while reading history.
  if(wasPinned)follow?.immediate()
  else if(anchor?.isConnected)follow?.immediate(viewport.scrollTop+anchor.getBoundingClientRect().top-anchorTop)
  else follow?.onResize()
  if(entryMedia?.matches||document.hidden||!ghost.animate)return
  const outer=container.getBoundingClientRect()
  const {width,height}=deleteSize.value
  const left=target.classList.contains('outgoing-message')?box.right-width:box.left
  Object.assign(ghost.style,{position:'absolute',margin:'0',left:left-outer.left+'px',top:box.top-outer.top+'px',width:width+'px',height:height+'px',pointerEvents:'none'})
  Object.assign(clone.style,{width:'100%',maxWidth:'none',height:'100%',boxSizing:'border-box'})
  container.append(ghost)
  const exit=ghost.animate([{opacity:1,transform:'scale(1)',filter:'blur(0px)'},{opacity:0,transform:'scale(1.12)',filter:'blur(24px)'}],{duration:380,easing:'ease-in',fill:'both'})
  removalAnimations.add(exit)
  exit.onfinish=exit.oncancel=()=>{ghost.remove();removalAnimations.delete(exit)}
  let delay=60
  for(const {row,top,visualTop} of prior.reverse()){
   if(!row.isConnected)continue
   const layoutTop=row.getBoundingClientRect().top
   if(Math.abs(top-layoutTop)<1&&Math.abs(visualTop-top)<1)continue
   for(const child of row.children)settlingRows.get(child)?.cancel()
   const dy=visualTop-(row.firstElementChild?.getBoundingClientRect().top??layoutTop)
   if(Math.abs(dy)<1)continue
   // Animate children so FollowController measures stable layout, not the moving paint.
   for(const child of row.children){
    const settle=child.animate([
     {translate:`0 ${dy}px`,easing:'cubic-bezier(.3,0,.65,1)'},
     {translate:'0 0',offset:.74,easing:'ease-out'},
     {translate:`0 ${Math.sign(dy)*Math.min(3,Math.abs(dy)*.05)}px`,offset:.86,easing:'ease-in-out'},
     {translate:'0 0'}
    ],{duration:350,delay,fill:'backwards'})
    settlingRows.set(child,settle);removalAnimations.add(settle)
    settle.onfinish=settle.oncancel=()=>{removalAnimations.delete(settle);if(settlingRows.get(child)===settle)settlingRows.delete(child)}
   }
   delay+=60
  }
 }
}
const enteringKeys=ref(new Set<string>()),morphKey=ref('')
const messageNodes=new Map<string,HTMLElement>()
const textEntities=shallowReactive(new Map<string,HTMLElement>())
function bindMessageNode(key:string,node:unknown){if(node&&typeof (node as HTMLElement).getBoundingClientRect==='function')messageNodes.set(key,node as HTMLElement);else messageNodes.delete(key)}
function reserveSendMorph(key:string){
 if(!element.value||!props.active||restorationPending)return null
 retireEntries();morphKey.value=key;follow?.cancel();follow?.setActive(false)
 const viewport=element.value,conversationId=props.conversation?.id
 let released=false
 const row=()=>messageNodes.get(key)
 const gap=()=>{const node=row();return node?.classList.contains('same')?4:16}
 return {viewport,row,gap,adoptEntity:(node:HTMLElement)=>{textEntities.set(key,node)},release:(completed=false)=>{
  if(released)return;released=true;const node=row()
  if(morphKey.value===key)morphKey.value=''
  void nextTick(()=>{
   if(node){node.style.removeProperty('height');node.style.removeProperty('margin-top')}
   if(props.active&&props.conversation?.id===conversationId&&!restorationPending&&!morphKey.value){if(enteringKeys.value.size)startFlowReveal();else{follow?.setActive(true);if(completed)follow?.immediate();else if(follow){follow.pinned=follow.bottomDistance()<=motionConstants.nearBottom;follow.capture()}}}
  })
 }}
}
let entryMedia:MediaQueryList|undefined
let flowFrame=0,flowRunning=false,flowTop=0,flowPinned=true
const replyQueue=createReplyQueue({onReady:(key:string)=>{const keys=new Set(queuedReplyKeys.value);keys.delete(key);queuedReplyKeys.value=keys;if(disposed||!props.active||document.hidden||entryMedia?.matches)return;enteringKeys.value=new Set([...enteringKeys.value,key]);void nextTick(()=>startFlowReveal())}})
const flowRows=new Map<string,{node:HTMLElement;start?:number}>()
function clearFlowStyles(node:HTMLElement){node.style.removeProperty('height');node.style.removeProperty('margin-top');node.style.removeProperty('--opening-width');node.style.removeProperty('--opening-height');for(const target of node.querySelectorAll<HTMLElement>('.entry-content,.message-body,.message-avatar'))for(const name of ['mask-image','-webkit-mask-image','transform','opacity'])target.style.removeProperty(name)}
function paintReplyReveal(node:HTMLElement,natural:number,progress:number){
 const inner=node.querySelector<HTMLElement>('.entry-content'),body=node.querySelector<HTMLElement>('.message-body'),avatar=node.querySelector<HTMLElement>('.message-avatar');if(!inner||!body)return;
 const contentHeight=inner.getBoundingClientRect().height||natural;
 inner.style.opacity='1';
 if(node.dataset.replyOpening==='true')return;
 if(node.dataset.replyFirst==='true'){inner.style.maskImage=replyMask(natural,progress);inner.style.webkitMaskImage=inner.style.maskImage;}
 else{body.style.maskImage=replyMask(natural,progress);body.style.webkitMaskImage=body.style.maskImage;if(avatar)avatar.style.transform=`translateY(${-contentHeight*(1-progress)}px)`;}
}
function retireEntries(){cancelRemovalMotion();openingKeys.value=new Set();replyQueue.reset();queuedReplyKeys.value=new Set();cancelAnimationFrame(flowFrame);flowFrame=0;flowRunning=false;for(const {node} of flowRows.values())clearFlowStyles(node);flowRows.clear();enteringKeys.value=new Set();if(!disposed&&!morphKey.value&&props.active&&!restorationPending)follow?.setActive(true)}
function startFlowReveal(){
 if(morphKey.value||!element.value||!props.active||restorationPending||entryMedia?.matches)return
 const viewport=element.value
 for(const key of enteringKeys.value){if(flowRows.has(key))continue;const node=messageNodes.get(key);if(node)flowRows.set(key,{node})}
 if(flowRunning||!flowRows.size)return
 flowRunning=true;flowTop=viewport.scrollTop;flowPinned=follow?.pinned??true;follow?.cancel();follow?.setActive(false)
 const conversationId=props.conversation?.id
 const tick=(now:number)=>{
  if(disposed||!props.active||document.hidden||props.conversation?.id!==conversationId||entryMedia?.matches){retireEntries();return}
  const finished:string[]=[]
  for(const [key,item] of flowRows){if(!item.node.isConnected){finished.push(key);continue}if(item.start===undefined)item.start=now
   const p=clamp((now-item.start)/replyMotion.durationMs),progress=bezier(p,replyMotion.curve),top=item.node.getBoundingClientRect().top,natural=Math.max(0,...[...item.node.children].map(child=>child.getBoundingClientRect().bottom-top)),gap=item.node.classList.contains('same')?4:16
   item.node.style.height=natural*progress+'px';item.node.style.marginTop=gap*progress+'px';paintReplyReveal(item.node,natural,progress)
   if(p===1)finished.push(key)
  }
  viewport.scrollTop=flowPinned?Math.max(0,viewport.scrollHeight-viewport.clientHeight):flowTop
  for(const key of finished){flowRows.delete(key);openingKeys.value.delete(key);const next=new Set(enteringKeys.value);next.delete(key);enteringKeys.value=next}
  void nextTick(()=>{for(const key of finished){const node=messageNodes.get(key);if(node)clearFlowStyles(node)}})
  if(flowRows.size)flowFrame=requestAnimationFrame(tick);else{flowRunning=false;follow?.setActive(true);if(flowPinned)follow?.immediate();else follow?.capture()}
 };flowFrame=requestAnimationFrame(tick)
}
function flowInput(event?:Event){if(event?.type==='keydown'&&!['ArrowUp','ArrowDown','PageUp','PageDown','Home','End',' '].includes((event as KeyboardEvent).key))return;if(!flowRunning)return;retireEntries();if(follow){follow.pinned=false;follow.capture()}}

function entryPreference(){if(entryMedia?.matches)retireEntries()}

const seenByConversation=new Map<string,Set<string>>(),positions=new Map<string,{top:number}>()
function onRight(message:Message){if(isVisibleHookMessage(message))return true;return props.perspectiveId ? message.sender.id===props.perspectiveId : messageOnRight(message,props.conversation,props.channelViewRole)}
function sameSender(a:Message|undefined,b:Message|undefined){return !!a&&!!b&&a.sender.type===b.sender.type&&a.sender.id===b.sender.id&&onRight(a)===onRight(b)}
const positionsByMessage=computed(()=>new Map(timelineItems.value.flatMap((item,index)=>item.kind==='message'?[[item.message.id,index] as const]:[])))
function joined(message:Message,step:number){
 const index=positionsByMessage.value.get(message.id)??-2,adjacent=timelineItems.value[index+step]
 if(localRoleMarker(message)||isVisibleHookMessage(message)||adjacent?.kind==='message'&&(localRoleMarker(adjacent.message)||isVisibleHookMessage(adjacent.message))||adjacent?.kind!=='message'||!sameSender(message,adjacent.message))return false
 const before=step<0?adjacent.message:message
 return !visibleInputFor(before)&&!(associatedRounds.value.get(before.id)?.length)&&!hasDeliveryIssue(before)&&!(before.id===latestOutgoing.value?.id&&latestStatus.value)
}
const findDirectInput=computed(()=>indexDirectInputs(props.directInputs??[],props.conversation?.id))
function inputFor(message:TimelineMessage){if(props.conversation?.channel!=='desktop'||props.conversation.kind!=='direct')return;const input=findDirectInput.value(message);return input&&props.conversation.participantIds.includes(input.characterId)?input:undefined}
function visibleInputFor(message:TimelineMessage){const input=inputFor(message);return directInputVisible(input)?input:undefined}
function hasDeliveryIssue(message:TimelineMessage){return !inputFor(message)&&(message.localPending?['failed','unknown'].includes(message.localStatus??''):message.deliveryUncertain||['failed','unknown'].includes(message.status))}
function queryInput(message:TimelineMessage){const input=inputFor(message);if(input)emit('queryReceipt',{...message,requestId:input.requestId})}
const latestOutgoing=computed(()=>latestOutgoingMessage((props.channelViewRole?props.messages.filter(row=>row.sender.id===props.channelViewRole||props.conversation?.kind==='direct'&&row.sender.type==='human'):props.messages).filter(row=>!isVisibleHookMessage(row)&&!isHiddenHookMessage(row)),props.conversation))
const displayTime=ref(Date.now())
watch(()=>props.active&&props.privateInputBatch?privateDisplayReadAt(latestOutgoing.value,props.conversation):undefined,(dueAt,_prior,cleanup)=>{
 displayTime.value=Date.now()
 if(dueAt===undefined)return
 const timers=[dueAt,dueAt+privateTypingDelay].filter(at=>at>displayTime.value).map(at=>
   setTimeout(()=>{displayTime.value=Math.max(at,Date.now())},at-displayTime.value))
 cleanup(()=>timers.forEach(timer=>clearTimeout(timer)))
},{immediate:true})
const latestStatus=computed(()=>latestOutgoing.value?outgoingStatus(latestOutgoing.value,inputFor(latestOutgoing.value),props.conversation,props.privateInputBatch?displayTime.value:undefined):'')
watch([()=>props.active,()=>props.conversation?.id,()=>latestOutgoing.value?.id,()=>latestStatus.value],
 ([active,id,messageId,status],previous,cleanup)=>{
   if(!active||!previous||!previous[0]||previous[1]!==id||previous[2]!==messageId||
      previous[3]!=='已发送'||status!=='已读'||!pageVisible.value||entryMedia?.matches)return
   const footer=element.value?.querySelector<HTMLElement>('.outgoing-status-line')
   const transition=footer?.animate?.([{opacity:0.18},{opacity:1}],{duration:160,easing:'ease-out'})
   cleanup(()=>transition?.cancel())
 },{flush:'post'})
function ownerPhoto(message:Message){
 return props.conversation?.channel==='desktop'&&message.sender.type==='human'&&message.sender.id==='local-owner'?props.personalAvatarUrl:undefined
}
function hasAvatar(message:Message){if(privateTimeline.value||localRoleMarker(message)||isVisibleHookMessage(message))return false;return !!ownerPhoto(message)||message.sender.type==='character'||props.conversation?.kind==='group'&&!messageOnRight(message,props.conversation)}
const typingRuns=computed(()=>props.activeRuns.filter(run=>{
 if(!privateTimeline.value||!run.privateInputId)return true
 if(!run.privateInputAdmitted)return false
 const latest=latestOutgoing.value
 if(!latest||latest.sender.type!=='human')return true
 return !!(latest.recipientReadAt||latest.roleReadAt||inputFor(latest)?.status==='admitted')
}))
const privateInputReceipt=computed(()=>latestOutgoing.value&&findDirectInput.value(latestOutgoing.value))
const visualInput=computed<import('../types').DirectChatInput|undefined>(previous=>{
 if(!props.active||!props.privateInputBatch||!privateTimeline.value)return
 if(latestStatus.value==='已读'){
   const next=privateProcessingInput({message:latestOutgoing.value,conversation:props.conversation,
     input:privateInputReceipt.value,activity:props.activeRuns,now:displayTime.value})
   if(next)return next
 }
 if(previous?.conversationId!==props.conversation?.id||!previous||!props.conversation?.participantIds.includes(previous.characterId))return
 // Keep the existing capsule through a steer, including its optimistic bubble,
 // send flight and receipt replacement. The original input must still be live.
 return ongoingPrivateInput(props.directInputs?.find(input=>input.id===previous.id),props.activeRuns)
})
const waitingForReadTiming=computed(()=>props.privateInputBatch&&privateDisplayReadAt(latestOutgoing.value,props.conversation)!==undefined&&
 !!privateInputReceipt.value&&typingRuns.value.some(run=>run.privateInputId===latestOutgoing.value?.id||run.runId===privateInputReceipt.value?.runId))
const isProcessing=computed(()=>!!visualInput.value||(!waitingForReadTiming.value&&showProcessing.value&&typingRuns.value.length>0))
const statusPeople=computed(()=>visualInput.value?[visualInput.value]:isProcessing.value?typingRuns.value:props.pending)
const statusNames=computed(()=>statusPeople.value.map(run=>character(run.characterId)?.name).filter(Boolean).join('、'))
const statusText=computed(()=>[statusNames.value,isProcessing.value?'正在处理':'等待处理'].filter(Boolean).join(' '))
const statusOnRight=computed(()=>messageOnRight({sender:{type:'character'}},props.conversation))
function leaveStatus(node:Element,done:()=>void){
 const sameConversation=node.getAttribute?.('data-conversation')===props.conversation?.id
 if(!sameConversation||!props.active||!pageVisible.value||entryMedia?.matches||openingKeys.value.size||morphKey.value||!node.animate){done();return}
 const animation=node.querySelector('.status-content')?.animate([
  {opacity:1,transform:'scale(1)',filter:'blur(0px)'},
  {opacity:0,transform:'scale(1.045)',filter:'blur(4px)'},
 ],{duration:160,easing:'ease-in',fill:'both'})
 if(!animation){done();return}
 removalAnimations.add(animation);animation.onfinish=animation.oncancel=()=>{removalAnimations.delete(animation);done()}
}
function markState(id:string){return props.activeRuns.some(run=>run.characterId===id)?'working':props.pending.some(run=>run.characterId===id)?'waiting':'idle'}
function suppressActions(id:string){clearTimeout(dismissTimer);dismissed.value=id;dismissTimer=setTimeout(()=>{dismissed.value=''},motionConstants.actionDismiss)}
async function copyMessage(message:Message){
 if(disposed||!props.active)return
 const ticket=++copyEpoch,id=props.conversation?.id
 const current=()=>!disposed&&props.active&&ticket===copyEpoch&&id===props.conversation?.id
 try{
  if(typeof window.sandbook?.writeClipboardText==='function')await window.sandbook.writeClipboardText(message.text)
  else await navigator.clipboard.writeText(message.text)
  if(current())actionNotice.value='消息已复制'
 }catch{if(current())actionNotice.value='复制失败，请重试'}
 if(current())suppressActions(message.id)
}
function quotable(message:TimelineMessage){return props.canReply&&!message.localPending&&['human','character'].includes(message.sender.type)&&message.status==='delivered'&&(props.conversation?.channel==='desktop'||!!message.externalId)}
function locateMessage(id?:string) {
 if (!id) return false
 const node=element.value?.querySelector<HTMLElement>(`[data-message="${CSS.escape(id)}"]`)
 if (!node) return false
 node.scrollIntoView({block:'center',behavior:'instant'})
 node.focus({preventScroll:true})
 return true
}
function jumpToQuote(message:TimelineMessage){
 if (!locateMessage(message.replyPreview?.messageId)) actionNotice.value='原消息不在当前记录中'
}
function rememberPosition(id=renderedConversationId){const node=element.value;if(!id||id!==renderedConversationId||!node||node.clientHeight<=0||!follow?.initialized||restorationPending)return;positions.set(id,{top:node.scrollTop})}
function restoreVisible(){
 const node=element.value,id=props.conversation?.id??''
 if(disposed||!restorationPending||!props.active||!node||node.clientHeight<=0||renderedConversationId!==id||!follow)return
 follow.setActive(true);follow.restore(positions.get(id)?.top);restorationPending=false
}
function timelineScrolled(event:Event){rememberPosition();emit('scroll',event)}
/** Explicit send/jump actions may follow; selection and activation only restore. */
function scrollToEnd({immediate=false,force=true}={}){if(morphKey.value)return;if(!follow||!props.active||restorationPending)return;if(force)follow.pinned=true;if(immediate&&(force||follow.pinned))follow.immediate();else if(force)follow.contentChanged();else follow.onResize()}
function followLatest(){scrollToEnd({force:true})}
watch(()=>({id:props.conversation?.id??'',historyReady:props.historyReady,visibleRuns:isProcessing.value&&!morphKey.value?typingRuns.value.map(run=>run.runId):[],active:props.active,ids:props.messages.map(item=>item.renderKey??item.id)}),async(next,previous)=>{
 const ticket=++generation,changed=next.id!==previous?.id
 const removedHere=!changed&&next.active&&deletionKey.value&&previous?.ids.includes(deletionKey.value)&&!next.ids.includes(deletionKey.value)
 const playRemoval=removedHere?captureRemoval():undefined
 let loaderOrigin:DOMRect|undefined,openingKey=''
 if(changed||!next.active||deleteTarget.value&&!next.ids.includes(deleteTarget.value.renderKey??deleteTarget.value.id))deleteTarget.value=undefined
 if(changed||previous?.active&&!next.active)rememberPosition(previous?.id)
 for(const key of textEntities.keys())if(changed||!next.ids.includes(key))textEntities.delete(key)
 const restoring=changed||next.active!==previous?.active
 if(restoring){copyEpoch++;restorationPending=true;follow?.setActive(false)}else if(!follow?.pinned)follow?.capture()
 let seen=seenByConversation.get(next.id),entering:string[]=[]
 if(!seen){seen=new Set(next.ids);seenByConversation.set(next.id,seen)}else{const tail=previous?.id===next.id?(previous.ids.at(-1)??''):null,index=tail?next.ids.indexOf(tail):-1;entering=props.active&&previous?.active&&previous.historyReady&&!changed&&pageVisible.value&&!entryMedia?.matches?next.ids.filter((id,position)=>!seen!.has(id)&&(tail===null?false:tail===''||index>=0&&position>index)):[];for(const id of next.ids)seen.add(id)}
 if(changed){dismissed.value='';actionNotice.value='';if(dismissTimer)clearTimeout(dismissTimer);follow?.cancel();retireEntries()}
 if(restoring||!pageVisible.value||entryMedia?.matches)retireEntries()
 else{
  const delayed=new Set(queuedReplyKeys.value),immediate:string[]=[];
  for(const key of [...delayed]){const message=props.messages.find(item=>(item.renderKey??item.id)===key);if(!message||!paceReply(message)){replyQueue.remove(key);delayed.delete(key)}}
  for(const key of entering){if(key===morphKey.value)continue;const message=props.messages.find(item=>(item.renderKey??item.id)===key);if(message&&paceReply(message)){
    if(message.runId&&previous?.visibleRuns.includes(message.runId)&&firstReplyBubble(message,props.messages)){
     if(!next.visibleRuns.length){
      loaderOrigin=element.value?.querySelector('.timeline-status .processing-capsule')?.getBoundingClientRect()
      openingKey=key;openingKeys.value.add(key)
     }
     immediate.push(key)
    }else{delayed.add(key);replyQueue.add(key,message)}
   }else immediate.push(key)}
  queuedReplyKeys.value=delayed;enteringKeys.value=new Set([...enteringKeys.value].filter(key=>next.ids.includes(key)).concat(immediate))
 }
 // New rows grow their own flow extent instead of triggering a second follow animation.
 await nextTick();if(disposed||ticket!==generation||!element.value)return
 renderedConversationId=next.id;restoreVisible();playRemoval?.()
 if(loaderOrigin&&openingKey){
  const dots=messageNodes.get(openingKey)?.querySelector<HTMLElement>('.reply-dots-handoff')
  if(dots?.animate){
   const target=dots.getBoundingClientRect()
   const row=messageNodes.get(openingKey)!
   row.style.setProperty('--opening-width',loaderOrigin.width+'px');row.style.setProperty('--opening-height',loaderOrigin.height+'px')
   dots.animate([{transform:`translate(${loaderOrigin.left-target.left}px,${loaderOrigin.top-target.top}px)`,opacity:1},{transform:'none',opacity:0}],{duration:220,easing:'ease-out'})
  }
 }

 if(!morphKey.value&&!restorationPending&&props.active){if(enteringKeys.value.size)startFlowReveal();else if(!flowRunning)follow?.onResize()}
},{immediate:true})
watch(()=>thoughts.value.map(item=>`${item.id}:${item.updatedAt}`).join('|'),async()=>{await nextTick();if(props.active)follow?.onResize()})
watch([()=>props.active,()=>props.conversation?.id,()=>typingRuns.value.length>0,()=>privateTimeline.value?latestOutgoing.value?.id:''],()=>{if(processingTimer)clearTimeout(processingTimer);showProcessing.value=false;const id=props.conversation?.id;if(props.active&&typingRuns.value.length)processingTimer=setTimeout(()=>{if(props.active&&props.conversation?.id===id&&typingRuns.value.length)showProcessing.value=true},motionConstants.loadingReveal)},{immediate:true})
onMounted(()=>{window.addEventListener('resize',retireEntries);entryMedia=typeof matchMedia==='function'?matchMedia('(prefers-reduced-motion:reduce)'):undefined;entryMedia?.addEventListener('change',entryPreference);if(!element.value||!content.value)return;follow=new FollowController(element.value,content.value,{active:false,initialized:false,autoFollow:false,onLayout:restoreVisible,onState:(value:boolean)=>{pinned.value=value}});renderedConversationId=props.conversation?.id??'';restoreVisible()})
onBeforeUnmount(()=>{window.removeEventListener('resize',retireEntries);entryMedia?.removeEventListener('change',entryPreference);rememberPosition();disposed=true;generation++;follow?.destroy();if(processingTimer)clearTimeout(processingTimer);retireEntries();replyQueue.close();if(dismissTimer)clearTimeout(dismissTimer)})
defineExpose({element,scrollToEnd,followLatest,reserveSendMorph,locateMessage})
</script>
<template>
<div ref="element" class="timeline grok-timeline" tabindex="-1" :class="{'private-timeline':privateTimeline,'motion-paused':!active||!pageVisible}" @scroll="timelineScrolled" @keydown="flowInput" @pointerdown="flowInput" @wheel.passive="flowInput" @touchstart.passive="flowInput" role="log" aria-label="聊天记录" aria-live="polite">
 <div ref="content" class="transcript-content">
 <slot v-if="!conversation||!timelineItems.length" name="empty"><slot/></slot>
 <template v-else>
  <div v-if="conversation.kind==='group'&&messages.length" class="date-divider">{{designPreview?'示例对话 · 仅用于设计预览':conversationTime(messages[0]!.createdAt,true)}}</div>
  <template v-for="item in timelineItems" :key="item.key">
   <article v-if="item.kind==='thought'" class="message scheduler-thought message-has-avatar" :data-message="item.thought.id" :class="{'from-user':thoughtsOnRight,'outgoing-message':thoughtsOnRight}" :aria-label="`${character(item.thought.characterId)?.name??'角色'}的群聊调度状态`">
    <div class="entry-content message-inner"><CharacterAvatar class="small message-avatar" shape="role" :person="character(item.thought.characterId)" :active="active"/>
    <div class="message-body"><div v-if="conversation.kind==='group'" class="message-meta"><span>{{character(item.thought.characterId)?.name}} · {{item.thought.kind==='result'?'调度结果':'调度状态'}}</span></div><div v-else class="scheduler-thought-source">{{item.thought.sourceConversationName}}</div><div class="scheduler-thought-bubble"><p class="scheduler-thought-text">{{item.thought.text}}</p><template v-if="item.thought.kind==='result'"><dl v-if="item.thought.decision" class="scheduler-decision"><div><dt>是否启动回复</dt><dd>{{item.thought.decision.shouldReply?'是':'否'}}</dd></div><div><dt>简短原因</dt><dd>{{item.thought.decision.reason}}</dd></div><div><dt>指代消解</dt><dd><ul v-if="item.thought.decision.resolvedReferences.length"><li v-for="(reference,index) in item.thought.decision.resolvedReferences" :key="index">{{reference.expression}}：{{reference.referent}}</li></ul><span v-else>无待消解指代</span></dd></div></dl><p v-else class="scheduler-decision-missing">原因未记录</p></template></div><span class="scheduler-thought-dot" aria-hidden="true"></span></div></div><div class="message-footer"><time class="scheduler-thought-time" :datetime="item.thought.updatedAt">{{conversationTime(item.thought.updatedAt)}}</time></div>
   </article>
   <template v-else v-for="message in [item.message]" :key="message.renderKey??message.id">
   <article v-if="isVisibleHookMessage(message)" class="message hook-message-row outgoing-message from-user" :ref="node=>bindMessageNode(message.renderKey??message.id,node)" :data-message="message.id" :data-hook-message="message.source?.messageId??message.id">
    <div class="entry-content message-inner"><p class="hook-message-line" role="note">{{message.text}}</p></div>
   </article>
   <article v-else class="message" :ref="node=>bindMessageNode(message.renderKey??message.id,node)" :data-message="message.id" :data-render-key="message.renderKey??message.id" :data-send-morph="morphKey===(message.renderKey??message.id)||undefined" :data-reply-first="firstReplyBubble(message,props.messages)||undefined" :data-flow-enter="enteringKeys.has(message.renderKey??message.id)||undefined"  :data-reply-opening="openingKeys.has(message.renderKey??message.id)||undefined" :tabindex="deletable(message)?0:-1" @keydown.delete.self.prevent="askDelete(message)" :class="{'role-communication-row':!!localRoleMarker(message),'channel-message':conversation.channel!=='desktop','from-user':onRight(message),'outgoing-message':onRight(message),same:joined(message,-1),connected:joined(message,1),'message-has-avatar':hasAvatar(message)}">
    <div class="entry-content message-inner">
    <CharacterAvatar v-if="hasAvatar(message)" class="small message-avatar" shape="role" :person="message.sender.type==='character'?character(message.sender.id):undefined" :mark-state="markState(message.sender.id)" :active="active" :personal-photo="ownerPhoto(message)" :image-url="message.sender.avatarUrl" :fallback="message.sender.name"/>
    <div class="message-body" :class="{dismissed:dismissed===message.id}">
     <div v-if="!localRoleMarker(message)&&conversation.kind==='group'&&!joined(message,-1)&&(message.sender.type==='character'||!onRight(message))" class="message-meta"><span>{{message.sender.name}}</span></div>
     <button v-if="message.replyPreview" type="button" class="message-quote" @click="jumpToQuote(message)" :aria-label="`查看引用：${message.replyPreview.sender.name}`"><strong>{{message.replyPreview.sender.name}}</strong><span>{{message.replyPreview.text||'附件'}}</span></button>
     <div class="message-bubble-row"><MessageContent v-show="deleteTarget?.id!==message.id" data-morph-target :message="message" :people="characters" :plain-text="!!perspectiveId" :conversation-participants="conversation.participantIds" :local-pending="message.localPending" :local-attachments="message.localAttachments" :text-entity="textEntities.get(message.renderKey??message.id)" :text-flying="morphKey===(message.renderKey??message.id)" :channel="conversation.channel!=='desktop'" :active="active&&historyReady"/><div v-if="deleteTarget?.id===message.id" class="message-content delete-confirmation" role="group" aria-label="是否删除" :style="{minWidth:deleteSize.width+'px',minHeight:deleteSize.height+'px'}" @keydown.esc.stop.prevent="cancelDelete"><span>是否删除</span><button type="button" class="delete-choice" :aria-label="conversation.channel==='desktop'?'确认删除消息':'仅删除本机消息'" :disabled="deleting" @click="confirmDelete">删除</button><button type="button" class="cancel-delete" :disabled="deleting" @click="cancelDelete">取消</button></div><ProcessingDots v-if="openingKeys.has(message.renderKey??message.id)" class="reply-dots-handoff"/><div v-if="deleteTarget?.id!==message.id&&!localRoleMarker(message)&&(message.text.trim()||quotable(message)||deletable(message))" class="message-actions" aria-label="消息操作"><TooltipButton v-if="message.text.trim()" label="复制消息" icon="copy" :size="16" @click="copyMessage(message)"/><TooltipButton v-if="quotable(message)" label="引用消息" icon="reply" :size="16" @click="emit('reply',message)"/><TooltipButton v-if="deletable(message)" label="删除消息" icon="delete" :size="16" :disabled="deleting" @click="askDelete(message)"/></div><time v-if="message.createdAt && !localRoleMarker(message)" class="message-time" :datetime="message.createdAt">{{conversationTime(message.createdAt)}}</time></div>
    </div></div>
    <div v-if="message.id===latestOutgoing?.id && latestStatus" class="message-footer outgoing-status-line" :class="{'incoming-role-receipt':conversation.channel!=='desktop'&&message.sender.type==='human'}" :aria-label="latestStatus==='已读'&&conversation.channel!=='desktop'?'本地显示已读':undefined" role="status">{{latestStatus}}</div>
    <div v-if="visibleInputFor(message)||associatedRounds.get(message.id)?.length||hasDeliveryIssue(message)" class="message-footer">
     <span v-if="visibleInputFor(message)" class="message-receipt direct-input-receipt inline-error" role="status">{{directInputLabel(inputFor(message))}}<button v-if="canQueryReceipt&&directInputNeedsQuery(inputFor(message))" type="button" class="text-button" @click="queryInput(message)">检查状态</button></span><template v-else-if="!inputFor(message)"><span v-if="message.localPending" class="message-receipt inline-error">{{message.localStatus==='unknown'?'发送结果待确认':'消息发送失败'}}</span><span v-else-if="message.status==='unknown'||message.deliveryUncertain" class="message-receipt">发送结果待确认<button v-if="canQueryReceipt&&message.requestId" type="button" class="text-button" @click="emit('queryReceipt',message)">检查状态</button></span><span v-else-if="message.status==='failed'" class="inline-error">消息发送失败</span></template>
     <RoundUsage v-for="round in associatedRounds.get(message.id)??[]" :key="round.roundId" class="timeline-round-usage" :round="round"/>
    </div>
   </article>
   </template>
  </template>
 </template>
 <div class="timeline-status-slot" :style="{'--processing-extent':replyMotion.statusHeightPx+'px'}" :data-occupied="!!(active && statusPeople.length && (!morphKey || visualInput))||undefined" :data-handoff="openingKeys.size>0||undefined"><Transition :css="false" @leave="leaveStatus"><div v-if="statusPeople.length" :data-conversation="conversation?.id" class="timeline-status" :class="{'outgoing-status':statusOnRight,typing:isProcessing,'pending-line':!isProcessing,'processing-held':!!morphKey&&!visualInput}">
  <div class="status-content">
   <ProcessingDots v-if="isProcessing"/>
   <span class="status-copy" :class="{'processing-label':isProcessing}">{{statusText}}</span>
  </div>
 </div></Transition></div>
<p v-if="actionNotice" class="message-action-status" role="status">{{actionNotice}}</p>
</div></div>

</template>
<style src="../grok-chat.css"></style>

<style scoped>
.timeline-status-slot{height:0;flex:none;display:flex;align-items:flex-end;overflow:clip;transition:height 240ms cubic-bezier(.22,1,.36,1)}
.timeline-status-slot[data-occupied]{height:var(--processing-extent)}
.timeline-status-slot[data-handoff]{transition-duration:480ms;transition-timing-function:cubic-bezier(.222,1,.54,1)}
@media(prefers-reduced-motion:reduce){.timeline-status-slot{transition:none}}
.timeline.grok-timeline .timeline-status{margin-top:0;width:100%}.timeline.grok-timeline .timeline-status-slot .status-copy{display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:2;overflow:hidden}.timeline-status{animation:status-appear 180ms ease-out both}@keyframes status-appear{from{opacity:0}to{opacity:1}}@media(prefers-reduced-motion:reduce){.timeline-status{animation:none}}
.timeline-status.processing-held{visibility:hidden}.timeline-status.processing-held :deep(*){animation-play-state:paused!important}

.timeline.grok-timeline .message:is([data-send-morph],[data-flow-enter]){height:0;margin-top:0;min-height:0}.timeline.grok-timeline .message[data-send-morph]{overflow:hidden}.timeline.grok-timeline .message[data-flow-enter]{overflow:visible}.timeline.grok-timeline .message[data-flow-enter] .entry-content{opacity:0}.timeline.grok-timeline .message[data-send-morph]{visibility:hidden}.timeline.grok-timeline .message:is([data-send-morph],[data-flow-enter]) .entry-content{animation:none!important}
.local-message-content p{margin:0;white-space:pre-wrap;overflow-wrap:anywhere}.local-message-attachment img{display:block;max-width:min(384px,100%);max-height:360px;height:auto;object-fit:contain;border-radius:8px}.local-message-attachment+.local-message-attachment,.local-message-attachment+p{margin-top:8px}.message-quote{display:flex;flex-direction:column;gap:4px;max-width:100%;padding:8px 12px;margin-bottom:4px;text-align:left;background:var(--hover);color:var(--muted);border:0;border-radius:8px;font:inherit;cursor:pointer}.message-quote strong{font-weight:500;color:var(--text)}.message-quote span{display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;overflow-wrap:anywhere}
</style>

<style scoped>
.delete-confirmation{box-sizing:border-box;display:flex;align-items:center;justify-content:center;flex-wrap:wrap;gap:8px;max-width:100%}.delete-confirmation>button{appearance:none;border:0;background:transparent;color:inherit;font:inherit;text-decoration:underline;cursor:pointer;padding:0 4px;line-height:inherit}.delete-confirmation>button:disabled{opacity:.6;cursor:wait}
.timeline.grok-timeline .message:focus-visible .message-bubble-row .message-actions,.timeline.grok-timeline .message:focus-within .message-bubble-row .message-actions{visibility:visible;opacity:1}
[data-reply-opening] .message-bubble-row{isolation:isolate}
.reply-dots-handoff{position:absolute;top:0;left:0;animation:dots-handoff 220ms ease-out both}
.outgoing-message .reply-dots-handoff{left:auto;right:0}
[data-reply-opening] .message-content{animation:reply-open 480ms cubic-bezier(.22,1,.36,1) both;--clip-left:0px;--clip-right:max(0px,calc(100% - var(--opening-width,56px)))}
[data-reply-opening].outgoing-message .message-content{--clip-left:max(0px,calc(100% - var(--opening-width,56px)));--clip-right:0px}
@keyframes dots-handoff{to{opacity:0}}
@keyframes reply-open{from{clip-path:inset(0 var(--clip-right) max(0px,calc(100% - var(--opening-height,40px))) var(--clip-left) round 18px);opacity:.2}to{clip-path:inset(0 round 0);opacity:1}}
@media(prefers-reduced-motion:reduce){.reply-dots-handoff{display:none}[data-reply-opening] .message-content{animation:none}}
</style>
