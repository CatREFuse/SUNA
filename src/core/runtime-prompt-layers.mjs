// Client-owned prompt content only. Never recover or enable DSH's native sections.
export {wrapClientDeveloperPrompt} from '../../plugins/suna-dsh/client-prompt-xml.mjs';
import {assembleRuntimePrompts} from './prompts.mjs';
const copy=value=>structuredClone(value);
const text=value=>{if(typeof value!=='string')throw new TypeError('提示词正文必须为文本');return value;};
const protectedRegions=/```[^\n]*\n[\s\S]*?(?:```|$)|~~~[^\n]*\n[\s\S]*?(?:~~~|$)|<(persona_immutable|persona_mutable|backgrounds|temper|trait|habit|dialogue|source_persona)(?:\s[^>]*)?>[\s\S]*?<\/\1>/g;
const substitutions=[
  ['，当前通过沙之书的业务 Client 与真实 DeepSeek Harness（DSH）core 插件运行','', '当前通过沙之书的业务 Client 与真实 DeepSeek Harness（DSH）core 插件运行。'],
  ['“DSH 角色 Agent 执行者”','“工具任务执行者”',null],
  ['，通过沙之书 Client 和真实 DSH 插件交流。','。','通过沙之书 Client 和真实 DSH 插件交流。'],
];
const append=(base,blocks)=>blocks.reduce((result,block)=>!block||result.includes(block)?result:`${result}${result?'\n\n':''}${block}` ,base);

/** Move only recognized Client-authored runtime guidance; unknown and persona text stay literal. */
export function splitClientRuntimePrompts({system,developer='',developerEnabled=true}={}){
  text(system);text(developer);
  const protectedSpans=[...system.matchAll(protectedRegions)].map(match=>[match.index,match.index+match[0].length]);
  // The role's literal source in section 10 is data even when it mentions Harness.
  const role=/^# 10\. 当前角色设定[^\n]*/m.exec(system);
  if(role)protectedSpans.push([role.index,system.length]);
  const protectedAt=(start,end)=>protectedSpans.some(([left,right])=>start<right&&end>left);
  const edits=[],moved=[];
  for(const match of system.matchAll(/^## 5\.2 DSH 运行环境与宿主授权[^\n]*\n[\s\S]*?(?=^#{1,2} |$(?![\s\S]))/gm)){
    if(protectedAt(match.index,match.index+match[0].length))continue;
    edits.push({start:match.index,end:match.index+match[0].length,replacement:''});
    moved.push(match[0].trimEnd());
  }
  for(const [needle,replacement,guidance] of substitutions){
    for(let start=system.indexOf(needle);start>=0;start=system.indexOf(needle,start+needle.length)){
      const end=start+needle.length;
      if(protectedAt(start,end)||edits.some(edit=>start<edit.end&&end>edit.start))continue;
      edits.push({start,end,replacement});if(guidance)moved.push(guidance);
    }
  }
  let cleaned=system;
  for(const edit of edits.sort((a,b)=>b.start-a.start))cleaned=cleaned.slice(0,edit.start)+edit.replacement+cleaned.slice(edit.end);
  const blocks=[...new Set(moved)];
  return {system:cleaned,developer,migratedDeveloper:blocks.join('\n\n'),developerPrompt:append(developerEnabled?developer:'',blocks),moved:blocks,changed:edits.length>0};
}

/** Requires the reviewed separateDeveloper extension in the Client assembler. */
export function assembleClientRuntimePrompts({system,developer='',developerEnabled=true,...input},options={}){
  const layers=splitClientRuntimePrompts({system,developer,developerEnabled});
  const rendered=assembleRuntimePrompts({...input,system:layers.system,developer:layers.developerPrompt},{...options,separateDeveloper:true});
  if(typeof rendered.developerPrompt!=='string')throw Object.assign(new Error('Client 提示词分层组装器尚未接入'),{code:'CLIENT_PROMPT_LAYERS_UNAVAILABLE'});
  return rendered;
}

/** Project executable defaults without touching immutable sourceRecord or input objects. */
export function projectClientPromptDefaults(entries){
  const result=copy(entries),system=result.find(row=>row.scope==='runtime'&&row.name==='system'),dev=result.find(row=>row.scope==='runtime'&&row.name==='dev');
  if(!system||!dev)throw new TypeError('缺少系统或开发提示词');
  const layers=splitClientRuntimePrompts({system:system.content,developer:dev.content});
  if(!layers.changed)return result;
  if(dev.content&&dev.metadata?.enabled===false)throw new Error('开发提示词包含已停用的自定义内容，不能自动启用');
  system.content=layers.system;dev.content=layers.developerPrompt;dev.metadata={...dev.metadata,enabled:true};
  return result;
}

/** Reviewable CAS plan; the caller owns backup, transaction, publication and dirty-draft restoration. */
export function planClientPromptLayerMigration(records){
  const rows=copy(records).filter(row=>row.scope==='runtime'&&['system','dev'].includes(row.name));
  const scopeOf=row=>row.characterId??null;
  const systems=rows.filter(row=>row.name==='system'&&row.revision>0).sort((a,b)=>a.characterId?b.characterId?a.characterId.localeCompare(b.characterId):1:-1);
  const planned=new Map(),changes=[],blocked=[];
  for(const system of systems){
    const scope=scopeOf(system),ownDev=rows.find(row=>row.name==='dev'&&scopeOf(row)===scope);
    const effective=ownDev??planned.get(null)??rows.find(row=>row.name==='dev'&&!row.characterId);
    const devContent=effective?.content??'',devDraft=ownDev?.draft??devContent;
    const published=splitClientRuntimePrompts({system:system.content,developer:devContent});
    const draft=splitClientRuntimePrompts({system:system.draft??system.content,developer:devDraft});
    if(!published.changed&&!draft.changed)continue;
    if(effective?.metadata?.enabled===false&&devContent){blocked.push({characterId:scope,reason:'disabled-developer-has-content'});continue;}
    const descriptor={...(scope?{characterId:scope}:{}),scope:'runtime'};
    const systemChanged=published.system!==system.content||draft.system!==(system.draft??system.content);
    if(systemChanged)changes.push({...descriptor,name:'system',expectedRevision:system.revision,expectedVersion:system.version,publicationChanged:published.system!==system.content,
      label:system.label,content:published.system,metadata:copy(system.metadata??{}),draft:draft.system,
      draftLabel:system.draftLabel??system.label,draftMetadata:copy(system.draftMetadata??system.metadata??{})});
    const metadata={...effective?.metadata,...(published.moved.length?{enabled:true}:{})};
    const draftMetadata={...ownDev?.draftMetadata??metadata,...(draft.moved.length?{enabled:true}:{})};
    if(published.developerPrompt!==devContent||draft.developerPrompt!==devDraft){
      const entry={...descriptor,name:'dev',expectedRevision:ownDev?.revision??0,expectedVersion:ownDev?.version??0,
        label:ownDev?.label??effective?.label??'开发提示词',content:published.developerPrompt,metadata,publicationChanged:published.developerPrompt!==devContent,
        draft:draft.developerPrompt,draftLabel:ownDev?.draftLabel??ownDev?.label??effective?.label??'开发提示词',draftMetadata};
      changes.push(entry);planned.set(scope,entry);
    }
  }
  return {changes,blocked};
}
