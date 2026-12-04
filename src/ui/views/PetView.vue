<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import PetRenderer from '../components/PetRenderer.vue'
import PetUnreadPreview from '../components/PetUnreadPreview.vue'
import type {Snapshot} from '../types'
import {defaultPetPresentation} from '../../shared/pet-presentation.mjs'

type Choice={id:string;label:string}
type Presentation={state:string|null;expression:string|null;scale:number;idle:Array<{animation:string;seconds:number}>}
type Capabilities={states:Choice[];expressions:Choice[];animations:Choice[]}
type DesktopPetApi=NonNullable<Window['sandbook']>&{
  openPetChat?:(id:string)=>Promise<unknown>
  getPetPresentation?:()=>Promise<{characterId:string;presentation:Presentation;side:string|null;edgeX:number|null}>
  petEvent?:(input:{characterId:string;action:string})=>Promise<unknown>
  openPetContextMenu?:(input:Capabilities&{characterId:string})=>Promise<unknown>
  onPetPresentation?:(callback:(value:{characterId:string;presentation:Presentation})=>void)=>()=>void
  onPetDisplay?:(callback:(value:{characterId:string;side:string|null;edgeX:number|null})=>void)=>()=>void
  onPetOperationError?:(callback:(value:string)=>void)=>()=>void
}
const props=defineProps<{state:Snapshot}>()
const emit=defineEmits<{error:[error:unknown]}>()
const query=new URLSearchParams(location.search)
const requested=query.get('character'),interactive=query.get('capture')!=='1'
const renderer=ref<InstanceType<typeof PetRenderer>>()
const character=computed(()=>props.state.characters.find(person=>person.id===requested)??props.state.characters.find(person=>person.id==='aiko')??props.state.characters[0])
const speaking=computed(()=>props.state.activity.some(run=>run.characterId===character.value?.id))
const presentation=ref<Presentation>(defaultPetPresentation()),sideState=ref<string|null>(null),edgeX=ref<number|null>(null)
const capabilities=ref<Capabilities>({states:[],expressions:[],animations:[]})
const captureWindow=window as unknown as {__sandbookCapturePet?:()=>unknown}
const desktop=()=>window.sandbook as DesktopPetApi|undefined
const cleanups:Array<()=>void>=[]
let request=0
async function action(task:()=>Promise<unknown>|undefined){try{await task()}catch(error){emit('error',error)}}
const moveDesktopPet=interactive&&desktop()?.movePetWindow?(x:number,y:number)=>{void action(()=>desktop()?.movePetWindow?.(x,y))}:undefined
const readDesktopPetPointer=desktop()?.readPetPointer
function openPetChat(){return action(()=>character.value&&desktop()?.openPetChat?.(character.value.id))}
function touch(input:{part:'head'|'hand'|'body'}){
  if(interactive&&character.value)void action(()=>desktop()?.petEvent?.({characterId:character.value!.id,action:'touch_'+input.part}))
}
function contextMenu(event:MouseEvent){
  event.preventDefault()
  if(interactive&&character.value)void action(()=>desktop()?.openPetContextMenu?.({characterId:character.value!.id,states:capabilities.value.states.map(({id,label})=>({id,label})),expressions:capabilities.value.expressions.map(({id,label})=>({id,label})),animations:capabilities.value.animations.map(({id,label})=>({id,label}))}))
}
async function loadPresentation(){
  const current=++request,id=character.value?.id
  presentation.value=defaultPetPresentation();sideState.value=null;edgeX.value=null
  try{
    const value=interactive?await desktop()?.getPetPresentation?.():undefined
    if(current===request&&value?.characterId===id){presentation.value=value.presentation;sideState.value=value.side;edgeX.value=value.edgeX}
  }catch(error){if(current===request)emit('error',error)}
}
watch(()=>character.value?.id,loadPresentation)
onMounted(()=>{
  document.documentElement.classList.add('pet-window');void loadPresentation()
  const api=desktop()
  const presentationCleanup=api?.onPetPresentation?.(value=>{if(value.characterId===character.value?.id)presentation.value=value.presentation})
  const displayCleanup=api?.onPetDisplay?.(value=>{if(value.characterId===character.value?.id){sideState.value=value.side;edgeX.value=value.edgeX}})
  const errorCleanup=api?.onPetOperationError?.(value=>emit('error',Error(value)))
  for(const cleanup of [presentationCleanup,displayCleanup,errorCleanup])if(cleanup)cleanups.push(cleanup)
  captureWindow.__sandbookCapturePet=()=>{
    if(!character.value?.pet||!renderer.value)throw Error('当前角色没有可用形象')
    const result=renderer.value.capture();return {...result,source:{...result.source,characterId:character.value.id}}
  }
})
onBeforeUnmount(()=>{request++;for(const cleanup of cleanups)cleanup();document.documentElement.classList.remove('pet-window');delete captureWindow.__sandbookCapturePet})
</script>

<template>
  <main class="desktop-pet" :aria-label="`${character?.name??'角色'}的桌宠`" @contextmenu="contextMenu">
    <div class="pet-window-drag" aria-hidden="true"/>
    <PetUnreadPreview v-if="interactive&&character" :state="state" :character-id="character.id" :open-chat="openPetChat" :side-state="sideState" :edge-x="edgeX"/>
    <PetRenderer v-if="character?.pet" ref="renderer" :pet="character.pet" :character-id="character.id" :model-state="state" :move-desktop-pet="moveDesktopPet" :read-desktop-pet-pointer="readDesktopPetPointer" :speaking="speaking" :emotion="character.state?.emotion" :presentation="presentation" :side-state="sideState" :edge-x="edgeX" @touch="touch" @double-tap="openPetChat" @capabilities="capabilities=$event" @error="emit('error',$event)"/>
    <div v-else class="pet-empty"><p>未设置桌面形象</p><button type="button" @click="action(()=>desktop()?.showMain())">前往角色设置</button></div>
  </main>
</template>

<style scoped>
:global(html.pet-window),:global(html.pet-window body),:global(html.pet-window #app){background:transparent!important;margin:0;overflow:hidden;min-width:0!important;width:100%;height:100%}
.desktop-pet{position:fixed;inset:0;overflow:hidden;background:transparent;user-select:none;padding:24px 8px 8px;color:var(--text)}
.pet-window-drag{position:absolute;top:0;left:8px;right:8px;height:24px;-webkit-app-region:drag}
.pet-empty{position:absolute;left:20px;right:20px;bottom:24px;padding:16px;border-radius:14px;background:var(--sand-bg-elevated,var(--surface));box-shadow:inset 0 0 0 .5px var(--sand-border-secondary-translucent,var(--faint));color:var(--text);font-size:13px;line-height:20px}
.pet-empty p{margin:0 0 8px}
.pet-empty button{appearance:none;background:var(--sand-bg-secondary,var(--hover));color:inherit;border:0;border-radius:15px;font:inherit;font-weight:420;min-height:30px;padding:4px 12px;cursor:pointer}
.pet-empty button:hover{background:var(--sand-bg-secondary-hover,var(--selected))}
</style>
