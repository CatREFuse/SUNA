<script setup lang="ts">
import {computed,onMounted,onBeforeUnmount,ref,watch} from 'vue'
import Core from '../grok/mark-core.mjs'
const props=withDefaults(defineProps<{seed:string;state?:string;shape?:string;color?:string;size?:number;active?:boolean;interactive?:boolean}>(),{state:'idle',shape:'sphere',color:'#777777',active:true,interactive:true})
const host=ref<HTMLElement>(),canvas=ref<HTMLElement>(),measured=ref(36)
let controller:ReturnType<typeof Core.create>|undefined,detach:(()=>void)|undefined,resize:ResizeObserver|undefined,visibility:IntersectionObserver|undefined,motion:MediaQueryList|undefined,visible=true,disposed=false,clicks=0,gazeValue:number[]|null=null
const state=computed(()=>Core.states.includes(props.state)?props.state:'idle')
const engineId=`suna-grok-${nextMarkId()}`
function nextMarkId(){return ++markSequence}
function options(){return {id:engineId,seed:props.seed,body:Core.shape(props.shape),appearance:Core.appearance(props.color),state:state.value,size:props.size??measured.value,resolution:192,fill:.6,maxFrameRate:60,isPlaying:props.active&&state.value!=='idle',isStatic:motion?.matches===true||!props.active,isFollowingPointer:false}}
function attach(){if(disposed||!host.value||!canvas.value||!controller||detach||document.hidden||!visible)return;detach=controller.attach({host:host.value,canvas:canvas.value});if(!props.active)pause()}
function pause(){detach?.();detach=undefined}
function rebuild(){pause();controller=Core.create(options());attach()}
function update(){controller?.update(options());if(props.active)attach();else pause()}
function pageVisibility(){if(document.hidden){leave();pause()}else attach()}
function gaze(event:PointerEvent){if(!props.interactive||motion?.matches||!props.active||!host.value)return;gazeValue=Core.gaze(host.value.getBoundingClientRect(),{x:event.clientX,y:event.clientY},.5);controller?.gaze(gazeValue);controller?.update({isEmphasized:true})}
function leave(){gazeValue=null;controller?.gaze(null);controller?.update({isEmphasized:false})}
function poke(){if(!props.interactive||motion?.matches||!props.active)return;controller?.poke(Core.pokes[clicks++%Core.pokes.length])}
function preference(){rebuild()}
onMounted(()=>{motion=matchMedia('(prefers-reduced-motion:reduce)');motion.addEventListener('change',preference);const measure=()=>{const width=host.value?.getBoundingClientRect().width;if(width&&width!==measured.value){measured.value=width;update()}};measure();rebuild();resize=new ResizeObserver(measure);resize.observe(host.value!);visibility=new IntersectionObserver(entries=>{visible=entries.at(-1)?.isIntersecting??true;if(visible)attach();else{leave();pause()}});visibility.observe(host.value!);document.addEventListener('visibilitychange',pageVisibility)})
watch(()=>props.seed,()=>{if(controller)rebuild()})
watch([()=>props.state,()=>props.shape,()=>props.color,()=>props.size,()=>props.active],update)
onBeforeUnmount(()=>{disposed=true;pause();controller=undefined;resize?.disconnect();visibility?.disconnect();motion?.removeEventListener('change',preference);document.removeEventListener('visibilitychange',pageVisibility)})
defineExpose({poke,inspect:()=>({id:engineId,state:state.value,attached:!!detach,visible,gaze:gazeValue,reduced:motion?.matches===true})})
</script>
<script lang="ts">let markSequence=0;</script>
<template><span ref="host" class="grok-mark" :data-mark-id="engineId" :data-mark-state="state" aria-hidden="true" @pointermove="gaze" @pointerleave="leave" @click="poke"><span ref="canvas" class="grok-mark-canvas"/></span></template>
<style scoped>.grok-mark{display:inline-flex;align-items:center;justify-content:center;width:100%;height:100%;min-width:0;min-height:0;color:var(--sand-text-primary,var(--text));flex:none}.grok-mark-canvas{display:block;width:100%;height:100%;pointer-events:none}.grok-mark-canvas :deep(svg){display:block;width:100%;height:100%;overflow:visible}</style>
