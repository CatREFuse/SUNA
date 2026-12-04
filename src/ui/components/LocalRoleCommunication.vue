<script setup lang="ts">
import {computed,nextTick,ref,watch} from 'vue'
import Icon from './Icon.vue'
import Modal from './Modal.vue'
import CharacterAvatar from './CharacterAvatar.vue'
import MessageTimeline from './MessageTimeline.vue'
import {localRoleMarkerStatus} from '../local-role-ui.mjs'
import type {LocalRoleCommunicationSource} from '../local-role-contract'
import type {Character,Conversation,Message} from '../types'
const props=withDefaults(defineProps<{source:LocalRoleCommunicationSource;people?:Character[];participants?:string[];active?:boolean}>(),{people:()=>[],participants:()=>[],active:true})
const open=ref(false),trigger=ref<HTMLButtonElement>()
async function close(){
 open.value=false
 await nextTick()
 if(trigger.value?.isConnected && props.active)trigger.value.focus({preventScroll:true})
}
const events=computed(()=>[...props.source.events].sort((a,b)=>a.ordinal-b.ordinal))
const person=(id:string)=>props.people.find(item=>item.id===id)
const name=(id:string)=>person(id)?.name||id
const parties=computed(()=>[props.source.rootActorId,props.source.rootTargetId])
const viewer=computed(()=>props.source.viewerActorId||(props.participants.length===1?props.participants[0]:props.source.rootActorId))
const participantsInChain=computed(()=>[...new Set([...parties.value,...events.value.flatMap(event=>[event.actorId,event.targetId])])])
const title=computed(()=>parties.value.map(name).join(' → '))
const conversation=computed<Conversation>(()=>({id:props.source.anchorId,title:title.value,channel:'desktop',kind:'direct',participantIds:parties.value,scheduler:{enabled:false},version:0}))
const messages=computed<Message[]>(()=>events.value.map(event=>({
 id:event.id,conversationId:conversation.value.id,text:event.content,role:'assistant',createdAt:'',status:event.status,
 sender:{type:'character',id:event.actorId,name:name(event.actorId)},
})))
watch([()=>props.source.anchorId,()=>props.active],()=>open.value=false)
</script>
<template>
 <button ref="trigger" type="button" class="marker-heading" :aria-label="'角色通信：'+title+'，'+localRoleMarkerStatus(source.status)" aria-haspopup="dialog" :aria-expanded="open" @click="open=true">
  <CharacterAvatar :person="person(source.rootActorId)" :fallback="name(source.rootActorId)" :active="active"/>
  <Icon name="arrow-right-stroke" :size="16"/>
  <CharacterAvatar :person="person(source.rootTargetId)" :fallback="name(source.rootTargetId)" :active="active"/>
 </button>
 <Teleport to="body"><Modal v-if="open" class="role-chat-dialog" :open="open" :title="title" @close="close">
  <template #heading>
   <div class="role-chat-parties" aria-label="参与角色" role="list">
    <div v-for="id in participantsInChain" :key="id" class="conversation-heading" role="listitem">
     <CharacterAvatar :person="person(id)" :fallback="name(id)" :active="active"/>
     <span class="conversation-name">{{name(id)}}</span>
    </div>
   </div>
  </template>
  <MessageTimeline :messages="messages" :conversation="conversation" :perspective-id="viewer" :characters="people" :active-runs="[]" :pending="[]" :active="active"><template #empty><p class="dialog-empty">暂无通信内容</p></template></MessageTimeline>
 </Modal></Teleport>
</template>
<style scoped src="../conversation-heading.css"></style>
<style scoped>
.marker-heading{display:inline-flex;align-items:center;gap:8px;max-width:100%;border-radius:999px;padding:4px 8px;color:var(--sand-text-secondary);vertical-align:middle}
.marker-heading:hover,.marker-heading:focus-visible{background:var(--hover);color:var(--text)}
.marker-heading>.avatar{width:24px;height:24px}
.role-chat-dialog{width:min(680px,calc(100vw - 24px));height:min(640px,calc(100dvh - 48px))}
.role-chat-dialog :deep(.modal-heading){position:absolute;inset:0 0 auto;z-index:5;min-height:60px;padding:8px 48px;justify-content:center;background:linear-gradient(var(--sand-bg-chrome) 50%,transparent);pointer-events:none}
.role-chat-dialog :deep(.close-button){position:absolute;right:8px;pointer-events:auto}
.role-chat-parties{display:flex;align-items:center;justify-content:safe center;gap:8px;max-width:100%;min-width:0;overflow-x:auto;pointer-events:auto}
.role-chat-parties .conversation-heading{min-width:0}
.role-chat-dialog :deep(.modal-content){padding:0;display:flex;flex:1;overflow:hidden}
.dialog-empty{margin:auto;color:var(--sand-text-secondary);font-size:14px}
</style>
