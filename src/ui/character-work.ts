import {channelConversationName} from '../core/channel-display.mjs'
import type {Snapshot,TaskReceipt} from './types'

const kindNames:Record<string,string>={image_tool:'异步生图',image_edit:'图片编辑',delegated:'委派任务'}
export function workTitle(task:TaskReceipt){return task.title?.trim()||kindNames[task.kind]}
export function characterWorkReceipts(receipts:TaskReceipt[]|undefined,characterId?:string){
  const latest=new Map<string,TaskReceipt>()
  for(const receipt of receipts??[]){
    if(!Object.hasOwn(kindNames,receipt.kind)||!characterId||!receipt.uid||receipt.characterId!==characterId)continue
    const previous=latest.get(receipt.uid)
    if(!previous||receipt.revision>previous.revision||
      (receipt.revision===previous.revision&&receipt.updatedAt>=previous.updatedAt))latest.set(receipt.uid,receipt)
  }
  return [...latest.values()].sort((a,b)=>b.acceptedAt.localeCompare(a.acceptedAt)||a.uid.localeCompare(b.uid))
}

export interface CurrentWork {id:string;conversationId:string;label:string;status:string;receipt:TaskReceipt}
const openPhases:Partial<Record<TaskReceipt['phase'],string>>={
  accepted:'已受理',running:'进行中',waiting:'等待中',awaiting_callback:'等待交付',
}
export function characterCurrentWork(snapshot:Snapshot,characterId?:string):CurrentWork[]{
  if(!characterId)return []
  const tasks:CurrentWork[]=[]
  for(const receipt of characterWorkReceipts(snapshot.taskReceipts,characterId)){
    const status=openPhases[receipt.phase]
    if(status)tasks.push({id:receipt.uid,conversationId:receipt.conversationId,label:workTitle(receipt),status:receipt.waitingFor||status,receipt})
  }
  const byLabel=new Map<string,CurrentWork[]>()
  for(const task of tasks){
    const group=byLabel.get(task.label)??[]
    group.push(task)
    byLabel.set(task.label,group)
  }
  for(const group of byLabel.values()){
    if(group.length<2)continue
    const titles=group.map(task=>{
      const conversation=snapshot.conversations?.find(row=>row.id===task.conversationId)
      return conversation?channelConversationName(conversation):''
    })
    const shortIds=group.map(task=>task.id.slice(-6))
    for(const [index,task] of group.entries()){
      const title=titles[index]
      if(title)task.label+=' · '+title
      if(!title||titles.indexOf(title)!==titles.lastIndexOf(title)){
        const short=shortIds[index]
        task.label+=' #'+(shortIds.indexOf(short)===shortIds.lastIndexOf(short)?short:task.id)
      }
    }
  }
  return tasks
}

export function executionElapsed(task:TaskReceipt,now:number){
  if(!task.startedAt)return '—'
  const start=Date.parse(task.startedAt)
  const end=task.finishedAt?Date.parse(task.finishedAt):task.execution==='running'?now:NaN
  if(!Number.isFinite(end-start)||end<start)return '—'
  const seconds=Math.floor((end-start)/1000)
  return [Math.floor(seconds/3600),Math.floor(seconds/60)%60,seconds%60].map(value=>String(value).padStart(2,'0')).join(':')
}
