<script setup lang="ts">
import {onBeforeUnmount,ref,watch} from 'vue'
import {executionElapsed,type CurrentWork} from '../character-work'

const props=defineProps<{tasks:CurrentWork[]}>()
const now=ref(Date.now())
let clock:ReturnType<typeof setInterval>|undefined
watch(()=>props.tasks.some(({receipt})=>receipt.startedAt&&!receipt.finishedAt&&receipt.execution==='running'),running=>{
  clearInterval(clock)
  if(running){
    now.value=Date.now()
    clock=setInterval(()=>{now.value=Date.now()},1000)
  }
},{immediate:true})
onBeforeUnmount(()=>clearInterval(clock))
</script>

<template>
  <span class="work-card">
    <span v-for="task in tasks" :key="task.id" class="work-card-item">
      <strong>{{task.label}}</strong>
      <span class="work-card-meta"><span>{{task.status}}</span><span>执行耗时 <b>{{executionElapsed(task.receipt,now)}}</b></span></span>
      <span v-if="task.receipt.kind==='delegated'&&task.receipt.latestMessage" class="work-card-message"><small>最新消息</small>{{task.receipt.latestMessage}}</span>
    </span>
  </span>
</template>

<style scoped>
.work-card,.work-card-item,.work-card-message,.work-card-message small{display:block}
.work-card-item{padding:12px 16px}
.work-card-item+.work-card-item{border-top:1px solid var(--sand-border-secondary-translucent)}
.work-card-item strong{font-size:14px;line-height:20px;font-weight:600;white-space:pre-wrap}
.work-card-meta{display:flex;flex-wrap:wrap;justify-content:space-between;gap:4px 12px;margin-top:4px;color:var(--sand-text-secondary);font-size:12px;line-height:16px}
.work-card-meta b{font-weight:500;font-variant-numeric:tabular-nums}
.work-card-message{margin-top:8px;white-space:pre-wrap;font-size:13px;line-height:18px}
.work-card-message small{font-size:12px;line-height:16px;color:var(--sand-text-secondary);margin-bottom:4px}
</style>
