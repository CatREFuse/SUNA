<script setup lang="ts">
import {computed,nextTick,onBeforeUnmount,reactive,ref,watch} from 'vue'
import type {DevelopmentProject, DevelopmentProjectsState} from '../types'
import Icon from './Icon.vue'
import SettingsGroup from './SettingsGroup.vue'

const props=defineProps<{characterId:string;active:boolean}>()
const emit=defineEmits<{notice:[message:string]}>()
const native=window.sandbook?.developmentProjects
const addButton=ref<HTMLButtonElement>()

type Editor={saved?:DevelopmentProjectsState;draft:DevelopmentProject[];pending?:'read'|'choose'|'save';error:string;needsReload:boolean}
const editors=reactive(new Map<string,Editor>())
const editor=computed(()=>editors.get(props.characterId))
const ids=(projects:DevelopmentProject[])=>projects.map(project=>project.id)
const changed=(entry:Editor)=>!!entry.saved&&JSON.stringify(ids(entry.saved.projects))!==JSON.stringify(ids(entry.draft))
const dirty=computed(()=>!!editor.value&&changed(editor.value))
let disposed=false
const current=(characterId:string)=>!disposed&&props.active&&props.characterId===characterId

function apply(entry:Editor,value:DevelopmentProjectsState){
  entry.saved=value
  entry.draft=[...value.projects]
  entry.error=''
  entry.needsReload=false
}

async function readProjects(characterId=props.characterId){
  if(!native||!characterId)return
  if(!editors.has(characterId))editors.set(characterId,{draft:[],error:'',needsReload:false})
  const entry=editors.get(characterId)!
  if(entry.pending)return
  entry.pending='read';entry.error=''
  try{
    const reply=await native({action:'read',characterId})
    if(reply.ok&&reply.value.characterId===characterId){apply(entry,reply.value);return}
    entry.error=!reply.ok&&reply.status===403?'开发项目授权需要桌面应用':!reply.ok&&reply.status===404?'当前服务不支持开发项目授权':'无法读取开发项目，请重试'
  }catch{entry.error='无法读取开发项目，请重试'}
  finally{entry.pending=undefined}
}

async function choose(){
  const characterId=props.characterId, entry=editor.value
  if(!native||!entry?.saved||entry.pending||entry.needsReload||!current(characterId))return
  entry.pending='choose';entry.error=''
  try{
    const reply=await native({action:'choose',characterId})
    if(!current(characterId))return
    if(!reply.ok){entry.error='无法打开目录选择器，请重试';return}
    if(!reply.value)return
    if(entry.draft.some(project=>project.directory===reply.value?.directory))return
    entry.draft.push(reply.value)
  }catch{if(current(characterId))entry.error='无法打开目录选择器，请重试'}
  finally{
    entry.pending=undefined
    await nextTick()
    if(current(characterId))addButton.value?.focus({preventScroll:true})
  }
}

async function remove(id:string){
  const entry=editor.value, characterId=props.characterId
  if(!entry||entry.pending||entry.needsReload)return
  entry.draft=entry.draft.filter(project=>project.id!==id);entry.error=''
  await nextTick()
  if(current(characterId))addButton.value?.focus({preventScroll:true})
}

function discard(){
  const entry=editor.value
  if(entry?.saved&&!entry.pending)apply(entry,entry.saved)
}

async function save(){
  const characterId=props.characterId,entry=editor.value
  if(!native||!entry?.saved||entry.pending||entry.needsReload||!changed(entry)||!current(characterId))return
  entry.pending='save';entry.error=''
  try{
    const expectedVersion=entry.saved.version
    const reply=await native({action:'save',characterId,expectedVersion,projectIds:ids(entry.draft)})
    if(reply.ok&&reply.value.characterId===characterId&&reply.value.version>expectedVersion){
      apply(entry,reply.value)
      if(current(characterId))emit('notice','开发项目已保存')
      return
    }
    const status=reply.ok?0:reply.status
    entry.needsReload=!status||status===409||status>=500
    entry.error=status===409?'开发项目已更新，请重新读取':entry.needsReload?'保存结果待确认，请重新读取':status===400?'无法保存所选目录，请重新选择':'开发项目保存失败'
  }catch{entry.needsReload=true;entry.error='保存结果待确认，请重新读取'}
  finally{entry.pending=undefined}
}

watch([()=>props.characterId,()=>props.active],([characterId,active])=>{
  if(!native||!active||!characterId)return
  const entry=editors.get(characterId)
  if(!entry?.pending&&(!entry||(!changed(entry)&&!entry.needsReload)))void readProjects(characterId)
},{immediate:true})
onBeforeUnmount(()=>{disposed=true})
</script>

<template>
  <SettingsGroup title="开发项目" class="development-projects" :aria-busy="Boolean(editor?.pending)">
    <div v-if="!editor?.saved" class="settings-card-row">
      <span class="project-status" :role="editor?.error?'alert':'status'">{{editor?.error||'正在读取开发项目…'}}</span>
      <button v-if="editor?.error" type="button" class="button" @click="readProjects()">重试</button>
    </div>
    <template v-else>
      <div v-for="project in editor.draft" :key="project.id" class="settings-card-row project-row">
        <div class="project-copy"><strong>{{project.label}}</strong><span dir="auto">{{project.directory}}</span></div>
        <button type="button" class="text-button" :aria-label="`移除开发目录：${project.label}`" :disabled="Boolean(editor.pending)||editor.needsReload" @click="remove(project.id)">移除</button>
      </div>
      <div class="settings-card-row project-actions">
        <span v-if="!editor.draft.length" class="project-status">{{dirty?'将撤回全部目录':'暂无已授权目录'}}</span>
        <button ref="addButton" type="button" class="button" :disabled="Boolean(editor.pending)||editor.needsReload" @click="choose"><Icon name="plus" :size="16"/>{{editor.pending==='choose'?'正在选择…':'添加目录'}}</button>
      </div>
    </template>
    <template v-if="editor?.saved&&(dirty||editor.error)" #footer>
      <p v-if="editor.error" class="inline-error project-feedback" role="alert">{{editor.error}}</p>
      <span v-else class="project-feedback" role="status">未保存</span>
      <button v-if="editor.needsReload" type="button" class="button" :disabled="Boolean(editor.pending)" @click="readProjects()">放弃修改并重新读取</button>
      <template v-else>
        <button type="button" class="button" :disabled="Boolean(editor.pending)||!dirty" @click="discard">放弃修改</button>
        <button type="button" class="button primary" :disabled="Boolean(editor.pending)||!dirty" @click="save"><Icon name="save" :size="16"/>{{editor.pending==='save'?'保存中…':'保存'}}</button>
      </template>
    </template>
  </SettingsGroup>
</template>

<style scoped>
.project-copy,.project-feedback{flex:1;min-width:0;overflow-wrap:anywhere}
.project-copy strong{display:block;font-weight:500}
.project-copy span,.project-status{display:block;font-size:12px;line-height:16px}
.project-copy span{margin-top:4px;user-select:text}
.project-copy span,.project-status:not([role="alert"]){color:var(--sand-text-secondary)}
.project-row button,.project-actions button{flex:none}
.project-actions button{margin-inline-start:auto}
</style>
