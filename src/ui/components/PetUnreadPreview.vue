<script setup lang="ts">
import {computed,ref,watch,onBeforeUnmount} from 'vue'
import type {Snapshot} from '../types'
import {petUnreadLayout} from '../../shared/pet-unread-layout.mjs'
import {petChatConversation} from '../../shared/pet-chat.mjs'

const props=defineProps<{
  state:Snapshot
  characterId:string
  sideState?:string|null
  edgeX?:number|null
  openChat:(characterId:string)=>Promise<unknown>
}>()
const busy=ref(false)
const failure=ref('')
const root=ref<HTMLElement>(),size=ref({width:0,height:0})
let observer:ResizeObserver|undefined
watch(root,element=>{
 observer?.disconnect()
 const parent=element?.parentElement
 if(!parent)return
 const measure=()=>{const rect=parent.getBoundingClientRect();size.value={width:rect.width,height:rect.height}}
 observer=new ResizeObserver(measure);observer.observe(parent);measure()
},{flush:'post'})
onBeforeUnmount(()=>observer?.disconnect())
const layout=computed(()=>petUnreadLayout({...size.value,side:props.sideState,edgeX:props.edgeX}))
const position=computed(()=>layout.value?{top:'auto',right:'auto',left:layout.value.left+'px',width:layout.value.width+'px',bottom:layout.value.bottom+'px',alignItems:layout.value.align,'--preview-lines':layout.value.lines}:undefined)
const compactCount=computed(()=>Math.min(99,conversation.value?.unreadCount??1)+(conversation.value?.unreadCount>99?'+':''))
const conversation=computed(()=>petChatConversation(props.state.conversations,props.characterId))
const unread=computed(()=>(conversation.value?.unreadCount??0)>0&&!!conversation.value?.display?.unreadPreview)
const preview=computed(()=>conversation.value?.display?.unreadPreview?.text?.trim()||'收到新消息')
async function open(){
  if(busy.value)return
  busy.value=true
  failure.value=''
  try{await props.openChat(props.characterId)}
  catch(error){failure.value=error instanceof Error?error.message:'打开私聊失败'}
  finally{busy.value=false}
}
</script>

<template>
  <div v-if="unread" ref="root" class="pet-unread-preview" :class="{'pet-unread-edge':!!layout,'pet-unread-compact':layout?.compact}" :style="position" :data-visible="layout?.visible!==false">
    <button class="pet-unread-bubble" type="button" :disabled="busy" :aria-label="'打开私聊回复：'+preview" @click.stop="open" @pointerdown.stop @dblclick.stop @contextmenu.stop>
      <span>{{layout?.compact?compactCount:preview}}</span>
    </button>
    <span v-if="failure" class="pet-unread-error" role="status">{{failure}}</span>
  </div>
</template>

<style scoped>
.pet-unread-preview{position:absolute;top:8px;left:16px;right:16px;z-index:10;display:flex;flex-direction:column;align-items:center;gap:4px;pointer-events:none}
.pet-unread-bubble{max-width:100%;border:0;border-radius:18px;background:var(--sand-bg-bubble-neutral,var(--sand-bg-elevated,#2c2c2c));color:var(--sand-text-primary,#f5f5f5);padding:8px 12px;font:inherit;font-size:14px;line-height:20px;text-align:left;box-shadow:0 4px 16px #0002;cursor:pointer;pointer-events:auto;-webkit-app-region:no-drag}
.pet-unread-bubble>span{display:-webkit-box;-webkit-line-clamp:var(--preview-lines,2);-webkit-box-orient:vertical;overflow:hidden;overflow-wrap:anywhere;white-space:pre-wrap}
.pet-unread-bubble:focus-visible{outline:2px solid var(--sand-focus-ring,#1884fc);outline-offset:2px}
.pet-unread-bubble:disabled{cursor:default;opacity:.7}
.pet-unread-preview[data-visible=false]{visibility:hidden}
.pet-unread-compact .pet-unread-bubble{padding:4px 6px;min-width:20px;min-height:28px;text-align:center;box-sizing:border-box}
.pet-unread-error{max-width:100%;padding:4px 8px;border-radius:8px;background:var(--sand-bg-elevated,#2c2c2c);color:var(--error);font-size:12px;line-height:16px;overflow-wrap:anywhere;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
</style>
