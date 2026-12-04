<script setup lang="ts">
import {ref,shallowRef,useId,watch,onBeforeUnmount,nextTick} from 'vue'
import Icon from './Icon.vue'
defineOptions({inheritAttrs:false})
const props=withDefaults(defineProps<{label:string;icon?:string;tooltip?:string;tooltipDisabled?:boolean;richTooltip?:boolean;size?:number;stateful?:boolean}>(),{size:20})
const button=ref<HTMLButtonElement>(),visible=ref(false),position=ref({left:'0px',top:'0px'}),id=useId()
const hovered=ref(false),focused=ref(false),tip=ref<HTMLElement>(),teleportTarget=shallowRef<Element|string>('body')
let openTimer:ReturnType<typeof setTimeout>|undefined,closeTimer:ReturnType<typeof setTimeout>|undefined
function clearDelays(){clearTimeout(openTimer);clearTimeout(closeTimer)}
function dismissNow(){clearDelays();hoveringTip.value=false;visible.value=false}
let observer:MutationObserver|undefined,resizeObserver:ResizeObserver|undefined
const hoveringTip=ref(false)
function available(){const node=button.value;return !props.tooltipDisabled&&!!node?.isConnected&&!document.hidden&&!node.closest('[inert],[hidden],[aria-hidden="true"]')&&node.getClientRects().length>0&&getComputedStyle(node).visibility!=='hidden'}
function place(){
 const box=button.value?.getBoundingClientRect()
 if(!box)return
 if(props.richTooltip&&tip.value){
  const room=Math.max(box.top-8,window.innerHeight-box.bottom-8)
  tip.value.style.maxHeight=Math.max(0,room)+'px'
 }
 const width=tip.value?.offsetWidth??148,height=tip.value?.offsetHeight??24;const gap=props.richTooltip?0:8;const above=box.top-height-gap;position.value={left:`${Math.max(8,Math.min(window.innerWidth-width-8,box.left+(box.width-width)/2))}px`,top:`${Math.max(8,Math.min(window.innerHeight-height-8,above>=8?above:box.bottom+gap))}px`}}
function check(){if(!available()){dismissNow();hovered.value=false;focused.value=false}else place()}
function show(){clearDelays();if(!available())return;if(visible.value){place();return}openTimer=setTimeout(()=>{if(!available()||(!hovered.value&&!focused.value))return;teleportTarget.value=button.value?.closest('dialog[open]')??'body';place();visible.value=true;void nextTick(()=>{if(!visible.value||!available())return;tip.value?.showPopover();place();if(props.richTooltip&&tip.value){resizeObserver=new ResizeObserver(place);resizeObserver.observe(tip.value)}})},300)}
function scheduleClose(){clearTimeout(openTimer);clearTimeout(closeTimer);closeTimer=setTimeout(()=>{if(!hovered.value&&!focused.value&&!hoveringTip.value)visible.value=false},100)}
function stopObserving(){resizeObserver?.disconnect();resizeObserver=undefined;window.removeEventListener('keydown',dismiss);observer?.disconnect();observer=undefined;window.removeEventListener('resize',check);window.removeEventListener('scroll',check,true);document.removeEventListener('visibilitychange',check)}
// Teleport is outside a v-show/inert ancestor; blur alone does not cover those changes.
watch(visible,open=>{stopObserving();if(!open)return;if(props.richTooltip)window.addEventListener('keydown',dismiss);observer=new MutationObserver(check);for(let node:HTMLElement|null=button.value??null;node;node=node.parentElement)observer.observe(node,{attributes:true,attributeFilter:['style','class','hidden','inert','aria-hidden']});window.addEventListener('resize',check);window.addEventListener('scroll',check,true);document.addEventListener('visibilitychange',check)},{flush:'sync'})
watch(()=>props.tooltipDisabled,disabled=>{if(disabled)dismissNow();else if(hovered.value||focused.value)show()})
watch(()=>props.tooltip,()=>{if(visible.value)void nextTick(place)})
function leave(){hovered.value=false;if(!focused.value)scheduleClose()}
function blur(){focused.value=false;if(!hovered.value)scheduleClose()}
function dismiss(event:KeyboardEvent){
 if(event.key==='Escape'){dismissNow();return}
 const card=tip.value
 if(!props.richTooltip||event.target!==button.value||!card||card.scrollHeight<=card.clientHeight)return
 const distance:Record<string,number>={ArrowDown:36,ArrowUp:-36,PageDown:card.clientHeight,PageUp:-card.clientHeight}
 if(event.key in distance){event.preventDefault();event.stopPropagation();card.scrollTop+=distance[event.key]}
}
defineExpose({focus:()=>button.value?.focus()})
onBeforeUnmount(()=>{clearDelays();stopObserving();visible.value=false})
</script>
<template><button ref="button" type="button" class="icon-button" :class="{'text-tooltip-button':!icon}" v-bind="$attrs" :aria-label="label" :aria-describedby="visible?id:undefined" @mouseenter="hovered=true;show()" @mouseleave="leave" @focus="focused=true;show()" @blur="blur" @keydown="dismiss" @click="dismissNow"><Icon v-if="icon" :name="icon" :size="size" :stateful="stateful"/><slot/></button><Teleport :to="teleportTarget"><span v-if="visible" popover="manual" ref="tip" :id="id" role="tooltip" class="control-tooltip" :class="{'rich-tooltip':richTooltip}" :style="position" @mouseenter="hoveringTip=true;clearDelays()" @mouseleave="hoveringTip=false;scheduleClose()"><slot name="tooltip">{{tooltip??label}}</slot></span></Teleport></template>
<style scoped>
.icon-button{display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;min-width:28px;min-height:28px;padding:0;border:0;border-radius:6px;background:transparent;color:var(--sand-icon-secondary);transition:background-color 120ms ease-out,color 120ms ease-out}.icon-button:not(:disabled):hover{background:var(--sand-bg-secondary);color:var(--sand-icon-primary)}.icon-button:not(:disabled):active{background:var(--sand-bg-secondary-hover)}.icon-button:is(.selected,[aria-pressed=true],[aria-selected=true]){background:var(--sand-bg-secondary-hover)}.icon-button:focus-visible{outline:2px solid var(--sand-border-focus-primary);outline-offset:1px}.icon-button:disabled{color:var(--sand-icon-quaternary);opacity:1;cursor:default}.text-tooltip-button{width:auto;min-width:0;flex-shrink:0;padding-inline:4px}.control-tooltip{position:fixed;inset:auto;margin:0;z-index:2000;max-width:220px;padding:4px 4px;border:.5px solid var(--sand-border-secondary-translucent);border-radius:6px;background:var(--sand-bg-elevated);color:var(--sand-text-primary);font-size:12px;line-height:16px;font-weight:420;pointer-events:none;overflow-wrap:anywhere;white-space:pre-line;box-shadow:0 4px 12px -1px var(--sand-shadow-inline-ambient,#0002),0 2px 4px -2px var(--sand-shadow-inline-key,#0002)}.control-tooltip::backdrop{background:transparent;pointer-events:none}@media(prefers-reduced-motion:reduce){.icon-button{transition:none}}
.rich-tooltip{width:340px;max-width:calc(100vw - 16px);max-height:calc(100vh - 16px);overflow:auto;overscroll-behavior:contain;box-sizing:border-box;pointer-events:auto;border-radius:14px;padding:0;white-space:normal}
</style>
