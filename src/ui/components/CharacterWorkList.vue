<script setup lang="ts">
import {computed} from 'vue'
import type {Conversation,TaskReceipt} from '../types'
import {workTitle} from '../character-work'
import {channelConversationName} from '../../core/channel-display.mjs'

const props=defineProps<{
 receipts:TaskReceipt[]
 conversations:Conversation[]
 roleName?:string
 timeZone?:string
}>()
const phases:Record<TaskReceipt['phase'],string>={
 accepted:'已受理',running:'进行中',waiting:'等待中',awaiting_callback:'等待交付',
 execution_failed:'执行失败',callback_failed:'投递失败',delivery_unknown:'投递待确认',
 delivered:'已交付',cancelled:'已取消',suppressed:'已停止投递',
}
const callbacks:Record<TaskReceipt['callback'],string>={pending:'待投递',partial:'部分附件已送达',delivered:'已送达',unknown:'待确认',failed:'投递失败',suppressed:'已停止'}
const executions:Record<TaskReceipt['execution'],string>={queued:'排队中',running:'进行中',completed:'已完成',failed:'失败',stopped:'已停止'}
const names=computed(()=>new Map(props.conversations.map(row=>[row.id,channelConversationName(row)])))
const timeFormat=computed(()=>{
 const options={dateStyle:'short',timeStyle:'short'} as const
 try{return new Intl.DateTimeFormat('zh-CN',{...options,timeZone:props.timeZone})}
 catch{return new Intl.DateTimeFormat('zh-CN',options)}
})
function formatTime(date:string){
 const value=Date.parse(date)
 return Number.isFinite(value)?timeFormat.value.format(value):''
}
</script>

<template>
 <div class="work-list">
  <p v-if="!receipts.length" class="work-empty">暂无工作</p>
  <details v-for="task in receipts" :key="task.uid" :data-task-uid="task.uid">
   <summary>
    <div class="work-title"><strong>{{workTitle(task)}}</strong><span>{{phases[task.phase]??'状态待确认'}}<i aria-hidden="true"/></span></div>
    <div class="work-meta"><span>{{names.get(task.conversationId)}}</span><time :datetime="task.acceptedAt">{{formatTime(task.acceptedAt)}}</time></div>
   </summary>
   <dl>
    <dt>任务编号</dt><dd>{{task.uid}}</dd>
    <template v-if="roleName"><dt>角色</dt><dd>{{roleName}}</dd></template>
    <dt>执行</dt><dd>{{executions[task.execution]??'状态待确认'}}</dd>
    <dt>回执投递</dt><dd>{{callbacks[task.callback]??'待确认'}}</dd>
    <template v-if="task.waitingFor"><dt>等待原因</dt><dd>{{task.waitingFor}}</dd></template>
    <template v-if="task.executionCode"><dt>执行错误码</dt><dd>{{task.executionCode}}</dd></template>
    <template v-if="task.errorCode"><dt>投递或任务错误码</dt><dd>{{task.errorCode}}</dd></template>
   </dl>
  </details>
 </div>
</template>

<style scoped>
.work-list{min-width:0}
.work-list details{border-bottom:.5px solid var(--sand-border-secondary-translucent,var(--faint))}
.work-title,.work-meta{display:flex;align-items:baseline;justify-content:space-between;gap:8px}
.work-list summary{padding:8px}
.work-list summary{border-radius:6px;cursor:pointer;list-style:none}
.work-list summary::-webkit-details-marker{display:none}
.work-list summary:hover{background:var(--hover)}
.work-list summary:focus:not(:focus-visible){outline:none}
.work-list summary:focus-visible{outline:2px solid var(--sand-focus-ring,var(--accent));outline-offset:-2px}
.work-title strong{font-size:14px;line-height:20px;font-weight:500;overflow-wrap:anywhere}
.work-title span,.work-meta,.work-empty,.work-list dt{color:var(--muted);font-size:12px;line-height:16px}
.work-title span,.work-meta time{flex:none}
.work-title span{display:inline-flex;gap:8px;align-items:center}
.work-title i{height:5px;width:5px;border:solid currentColor;border-width:0 1px 1px 0;transform:rotate(45deg);margin:-3px 2px 0 0}
details[open] .work-title i{transform:rotate(225deg);margin-top:3px}
.work-meta{margin-top:4px}
.work-meta span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.work-list dl{display:grid;grid-template-columns:auto minmax(0,1fr);gap:4px 12px;margin:0;padding:0 8px 12px;font-size:12px;line-height:16px}
.work-list dd{margin:0;overflow-wrap:anywhere;text-align:right}
.work-empty{margin:8px}
</style>
