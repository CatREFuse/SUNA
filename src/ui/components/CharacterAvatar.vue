<script setup lang="ts">
import {computed,inject,ref,watch} from 'vue'
import type {Character} from '../types'
import {localSenderAvatar} from '../message-avatar.mjs'
import GrokMark from './GrokMark.vue'
const props=withDefaults(defineProps<{person?:Character;fallback?:string;imageUrl?:string;personalPhoto?:string;shape?:'role'|'channel';markState?:string;active?:boolean}>(),{active:true})
const contextualState=inject<((id:string)=>string|undefined)|undefined>('grok-character-state',undefined)
const resolvedMarkState=computed(()=>props.markState??(props.person?contextualState?.(props.person.id):undefined)??'idle')
const failed=ref(false)
const url=computed(()=>props.person?.avatarUrl||(props.personalPhoto&&/^\/assets-local\/[a-f0-9-]{36}\/image\.png$/.test(props.personalPhoto)?props.personalPhoto:'')||localSenderAvatar(props.imageUrl))
watch(url,()=>{failed.value=false})
</script>

<template><span class="avatar" :class="shape==='channel'?'channel-person-avatar':'role-person-avatar'" :style="{'--avatar-color':person?.color}" aria-hidden="true"><img v-if="url&&!failed" :src="url" alt="" decoding="async" @error="failed=true"/><GrokMark v-else-if="person&&shape!=='channel'" :seed="person.id" :color="person.color||'#777777'" :state="resolvedMarkState" :active="active!==false"/><template v-else>{{person?.avatar||person?.name.slice(0,1)||fallback?.slice(0,1)||'·'}}</template></span></template>

<style scoped>.avatar{overflow:hidden;font-size:13px;font-weight:500;flex-shrink:0;display:inline-flex;align-items:center;justify-content:center;background:var(--sand-bg-secondary,var(--hover))}.avatar.role-person-avatar{border-radius:50%;clip-path:circle(50%)}.avatar.role-person-avatar:has(.grok-mark){background:transparent;clip-path:none;overflow:visible}.avatar.channel-person-avatar{border-radius:10px}.avatar>img{display:block;width:100%;height:100%;object-fit:cover}</style>
