import { createHash } from 'node:crypto';
import { nextRun } from './background.mjs';
import { mergeMoments, momentDue, nextMomentAt, hashIdentity, MOMENT_PLUGIN, zonedMinute, MINUTE } from './role-activity-time.mjs';
import { momentInput } from './role-moment-publication.mjs';

const BUILTINS = new Set(['moments','dream','diary']);
const iso = instant => new Date(instant).toISOString();
const fail = (code,message) => { throw Object.assign(new Error(message),{code}); };
const time = value => value == null ? NaN : Date.parse(value);
function object(value, keys, message='设置格式无效') {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !keys.includes(key))) fail('INVALID_ARGUMENT',message);
  return value;
}
function version(value) {
  if (!Number.isSafeInteger(value) || value < 1) fail('INVALID_ARGUMENT','请提供当前设置版本');
  return value;
}
function parsePage(characterId,before,limit) {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) fail('INVALID_ARGUMENT','分页数量必须为 1–100');
  if (before === null || before === undefined) return [null,null];
  if (typeof before !== 'string' || before.length > 1024 || !/^[A-Za-z0-9_-]+$/.test(before)) fail('INVALID_ARGUMENT','分页游标无效');
  try {
    const bytes = Buffer.from(before,'base64url'), value = JSON.parse(bytes);
    if (bytes.toString('base64url') !== before || !Array.isArray(value) || value.length !== 3 || value[0] !== characterId ||
        typeof value[1] !== 'string' || iso(value[1]) !== value[1] || typeof value[2] !== 'string' || !/^moment_[a-f0-9]{64}$/.test(value[2])) throw Error();
    return value.slice(1);
  } catch { fail('INVALID_ARGUMENT','分页游标无效'); }
}
export function projectMomentSettings(person,effective) {
  const policy=mergeMoments(person.background?.moments);
  return {...policy,timeZone:effective.timeZone,effectiveEnabled:policy.enabled&&effective.enabled,version:person.version};
}
const projectPost = ({id,characterId,text,images,location,createdAt,scheduledAt})=>({id,characterId,text,images,location,createdAt,scheduledAt});
function scheduleChange(input) {
  const {enabled,expectedVersion}=object(input,['enabled','expectedVersion']);
  version(expectedVersion);
  if(typeof enabled!=='boolean')fail('INVALID_ARGUMENT','启用状态必须为布尔值');
  return {enabled,expectedVersion};
}
const triggerKeys = taskId => {
  const digest=createHash('sha256').update(taskId).digest('hex');
  return [`em_${digest}`,`ttm_${digest}`];
};

/** Authoritative views and mutations share Book's stores and existing timer. */
export function createRoleActivities({ db, clock, read, put, transaction, character, hasCharacter, conversation, canDeliverGroupCron, getSettings, effectiveBackground,
  primary, busy, dispatchTTM, changeBackground, toggleCron, hasMessages, defaultDreamCron, emit, log }) {
  const raw = db.prepare("SELECT payload FROM entities WHERE kind='cron' AND json_extract(payload,'$.characterId')=? ORDER BY id");
  db.exec(`CREATE INDEX IF NOT EXISTS role_moment_feed ON entities(json_extract(payload,'$.characterId'),json_extract(payload,'$.createdAt') DESC,id DESC) WHERE kind='moment-post';
    CREATE INDEX IF NOT EXISTS role_schedule_tasks ON entities(json_extract(payload,'$.characterId'),id) WHERE kind='cron';
    CREATE INDEX IF NOT EXISTS group_schedule_tasks ON entities(json_extract(payload,'$.conversationId'),id) WHERE kind='cron';
    CREATE INDEX IF NOT EXISTS role_moment_runs ON runs(character_id,json_extract(payload,'$.startedAt') DESC) WHERE json_type(payload,'$.momentOccurrenceId')='text';`);
  const groupTasks = db.prepare("SELECT payload FROM entities WHERE kind='cron' AND json_extract(payload,'$.conversationId')=? ORDER BY id");
  const pages = [false,true].map(onlyImages=>db.prepare(`SELECT payload FROM entities WHERE kind='moment-post' AND json_extract(payload,'$.characterId')=?
    ${onlyImages?"AND json_array_length(payload,'$.images')>0":''}
    AND (json_extract(payload,'$.createdAt'),id)<(?,?) ORDER BY json_extract(payload,'$.createdAt') DESC,id DESC LIMIT ?`));
  const recentMomentRun = db.prepare(`SELECT json_extract(payload,'$.startedAt') AS startedAt FROM runs
    WHERE character_id=? AND json_type(payload,'$.momentOccurrenceId')='text' AND json_extract(payload,'$.startedAt') IS NOT NULL
    ORDER BY json_extract(payload,'$.startedAt') DESC LIMIT 1`);
  const runStarted = db.prepare("SELECT json_extract(payload,'$.startedAt') AS startedAt FROM runs WHERE conversation_id=? AND character_id=? AND trigger_id IN (?,?) ORDER BY startedAt DESC LIMIT 1");
  const diaryRun = db.prepare(`SELECT MAX(json_extract(payload,'$.startedAt')) AS startedAt FROM entities WHERE kind='worker-task'
    AND json_extract(payload,'$.args.characterId')=? AND json_extract(payload,'$.type')='diary_cycle' AND id LIKE 'diary:%'`);
  const dreamRun = db.prepare(`SELECT MAX(json_extract(payload,'$.startedAt')) AS startedAt FROM entities WHERE kind='worker-task'
    AND json_extract(payload,'$.args.characterId')=? AND json_extract(payload,'$.type')='dream_cycle' AND json_extract(payload,'$.args.source.type')='dream_schedule'`);
  function listPosts(characterId,{limit=30,before=null}={},onlyImages=false) {
    character(characterId);
    const [createdAt,id]=parsePage(characterId,before,limit);
    const rows=pages[onlyImages?1:0].all(characterId,createdAt??'9999',id??'',limit+1).map(row=>JSON.parse(row.payload));
    const items=rows.slice(0,limit).map(projectPost), last=items.at(-1);
    return {items,nextCursor:rows.length>limit?Buffer.from(JSON.stringify([characterId,last.createdAt,last.id])).toString('base64url'):null};
  }
  function listPublishedMomentImages(characterId,options) {
    const {items,nextCursor}=listPosts(characterId,options,true);
    return {items:items.map(post=>({characterId,postId:post.id,createdAt:post.createdAt,
      images:post.images.map(({url})=>({url,sha256:url.slice('/media-local/'.length,'/media-local/'.length+64)}))})),nextCursor};
  }
  const settingsFor = person => projectMomentSettings(person,effectiveBackground(person));
  const policyStamp = (person,settings=settingsFor(person)) => hashIdentity([settings.enabled,settings.effectiveEnabled,settings.timeZone,
    settings.startTime,settings.endTime,settings.intervalMinutes,person.background?.momentsGeneration??0]);
  function getMomentSettings(characterId){return settingsFor(character(characterId));}
  function updateMomentSettings(characterId,input) {
    const {expectedVersion,...patch}=object(input,['enabled','startTime','endTime','intervalMinutes','expectedVersion']);
    version(expectedVersion);
    const person=character(characterId), policy=mergeMoments(person.background?.moments,patch);
    if (!Object.keys(patch).length) fail('INVALID_ARGUMENT','请选择要修改的动态设置');
    return settingsFor(changeBackground(characterId,{moments:policy,momentsGeneration:(person.background?.momentsGeneration??0)+1},expectedVersion));
  }
  function tickMoment(person, instant) {
    const settings=settingsFor(person);
    if (!settings.effectiveEnabled) return;
    const slot=momentDue(settings,instant,settings.timeZone);
    if (!slot) return;
    const id='moment_'+hashIdentity([person.id,slot.date,slot.minute]);
    const conv=primary(person.id);
    const entry=transaction(()=>{
      if (read('moment-occurrence',id)) return null;
      const reason=!conv?'no-primary':busy(person.id,conv.id)?'busy':null;
      return put('moment-occurrence',id,{...slot,characterId:person.id,conversationId:conv?.id??null,timeZone:settings.timeZone,
        policyStamp:policyStamp(person,settings),status:reason?'skipped':'reserved',...(reason?{reason}:{})});
    });
    if (!entry || entry.status!=='reserved') return;
    try {
      dispatchTTM({characterId:person.id,conversationId:conv.id,content:momentInput(entry),taskId:id,
        source:{type:'role-moments',internal:true,pluginId:MOMENT_PLUGIN,deliveryId:id}});
      put('moment-occurrence',id,{...entry,status:'accepted'});
    } catch (error) {
      put('moment-occurrence',id,{...entry,status:'failed',code:error.code??'MOMENT_DISPATCH_FAILED'});
      log('moments.dispatch_failed',{characterId:person.id,code:error.code??'MOMENT_DISPATCH_FAILED'});
    }
  }
  function canRunOccurrence(id,characterId,conversationId,{fresh=false}={}) {
    const occurrence=read('moment-occurrence',id);
    if (!occurrence || !['reserved','accepted'].includes(occurrence.status) || occurrence.characterId!==characterId ||
        occurrence.conversationId!==conversationId || primary(characterId)?.id!==conversationId) return false;
    const person=character(characterId), settings=settingsFor(person), lag=time(clock())-time(occurrence.scheduledAt);
    return settings.effectiveEnabled && policyStamp(person,settings)===occurrence.policyStamp &&
      (!fresh || lag>=0&&lag<MINUTE);
  }
  function occurrenceFor(trigger,person,conv) {
    const source=trigger.source, id=source?.deliveryId;
    if (!['ttm', 'event-message'].includes(trigger.kind) || source?.type!=='role-moments' || source.internal!==true || source.pluginId!==MOMENT_PLUGIN ||
        typeof id!=='string' || !triggerKeys(id).includes(trigger.id) || !canRunOccurrence(id,person.id,conv.id)) return null;
    return read('moment-occurrence',id);
  }
  const storePost = post => put('moment-post',post.id,post);
  const notifyPost = post => emit('moments.changed',{characterId:post.characterId});
  function writePost(post) {
    const stored=storePost(post);
    notifyPost(stored);
    return stored;
  }
  function createManualMoment(characterId,input) {
    character(characterId);
    const {text,location,requestId}=object(input,['text','location','requestId'],'动态内容格式无效');
    if(typeof text!=='string'||text.length>4000||!text.trim())fail('INVALID_ARGUMENT','请输入 1–4000 字的动态正文');
    if(location!==undefined&&(typeof location!=='string'||location.length>120))fail('INVALID_ARGUMENT','地点最多 120 字');
    if(typeof requestId!=='string'||!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(requestId))fail('INVALID_ARGUMENT','请求标识无效');

    const content=text.trim(), place=location?.trim()||null;
    const id='moment_'+hashIdentity(['manual-moment-v1',characterId,requestId]);
    const fingerprint=hashIdentity([content,place]);
    const {post,created}=transaction(()=>{
      const prior=read('moment-post',id);
      if(prior){
        if(prior.fingerprint!==fingerprint)fail('IDEMPOTENCY_CONFLICT','请求标识已用于另一条动态');
        return {post:prior,created:false};
      }
      return {post:storePost({id,characterId,text:content,location:place,images:[],
        createdAt:iso(clock()),scheduledAt:null,fingerprint}),created:true};
    });
    if(created)notifyPost(post);
    return projectPost(post);
  }
  function cronView(task,now,deliveryAvailable=true) {
    const global=getSettings(), timeZone=task.timezone??global.timeZone??effectiveBackground(character(task.characterId)).timeZone;
    const once=task.scheduleType==='once';
    if (once && !(time(task.runAt)>time(now))) return null;
    const enabled=task.enable!==false, effectiveEnabled=enabled&&global.background?.enabled!==false&&deliveryAvailable;
    const title=String(task.content??'').trim().slice(0,200)||'定时任务';
    let nextRunAt=null;
    if(effectiveEnabled)try{nextRunAt=once?task.runAt:time(task.next_run_at)>time(now)?task.next_run_at:nextRun(task.cron,{after:now,timeZone});}catch{}
    return {id:task.id,characterId:task.characterId,kind:'cron',scheduleType:once?'once':'cron',title,enabled,effectiveEnabled,
      nextRunAt,lastRunAt:task.last_event_id?runStarted.get(task.conversationId,task.characterId,...triggerKeys(task.last_event_id))?.startedAt??null:null,
      version:task.version,timeZone,...(once?{runAt:task.runAt}:{cron:task.cron})};
  }
  function listSchedule(characterId) {
    const person=character(characterId), background=effectiveBackground(person), {timeZone}=background, now=iso(clock());
    const common={characterId,timeZone,version:person.version};
    const moments=settingsFor(person), conv=primary(characterId);
    const dreamEnabled=person.background?.dreamEnabled!==false&&Boolean(background.dreamCron);
    const diaryEnabled=person.background?.diaryEnabled!==false;
    const dream=read('meta','dream-schedule:'+characterId);
    const {date,minute}=zonedMinute(now,timeZone), diary=read('meta','diary-schedule:'+characterId+':'+date);
    const diaryRunnable=background.diaryEnabled&&conv&&hasMessages(conv.id);
    const momentRunnable=moments.effectiveEnabled&&!!conv;
    let dreamNext=null;
    if(background.dreamEnabled)try{
      dreamNext=dream?.cron===background.dreamCron&&dream?.timeZone===timeZone&&time(dream.next_run_at)>time(now)?dream.next_run_at:nextRun(background.dreamCron,{after:now,timeZone});
    }catch{}
    const diaryNext=diaryRunnable&&diary&&!diary.queued&&diary.minute>minute
      ?nextRun(`${diary.minute%60} ${Math.floor(diary.minute/60)} * * *`,{after:now,timeZone}):null;
    return {timeZone,items:[
      {...common,id:'moments',kind:'moments',scheduleType:'daily',title:'动态',enabled:moments.enabled,effectiveEnabled:momentRunnable,
        nextRunAt:momentRunnable?nextMomentAt(moments,now,timeZone):null,lastRunAt:recentMomentRun.get(characterId)?.startedAt??null},
      {...common,id:'dream',kind:'dream',scheduleType:'cron',title:'梦境',enabled:dreamEnabled,effectiveEnabled:background.dreamEnabled,
        cron:background.dreamCron,nextRunAt:dreamNext,lastRunAt:dreamRun.get(characterId)?.startedAt??null},
      {...common,id:'diary',kind:'diary',scheduleType:'daily',title:'日记',enabled:diaryEnabled,effectiveEnabled:!!diaryRunnable,
        nextRunAt:diaryNext,lastRunAt:diaryRun.get(characterId)?.startedAt??null},
      ...raw.all(characterId).map(row=>cronView(JSON.parse(row.payload),now)).filter(Boolean),
    ]};
  }
  function groupForSchedule(conversationId) {
    const group=conversation(conversationId);
    if(group.kind!=='group')fail('GROUP_CONVERSATION_REQUIRED','请选择群聊');
    return group;
  }
  function belongsToGroup(task,group) {
    return task?.conversationId===group.id&&group.participantIds.includes(task.characterId)&&hasCharacter(task.characterId);
  }
  function groupCronView(task,group,now) {
    return cronView(task,now,group.channel==='desktop'||canDeliverGroupCron(group,task.characterId));
  }
  function listGroupSchedule(conversationId) {
    const group=groupForSchedule(conversationId), now=iso(clock());
    const items=groupTasks.all(group.id).map(row=>JSON.parse(row.payload))
      .filter(task=>belongsToGroup(task,group)).map(task=>groupCronView(task,group,now)).filter(Boolean);
    return {timeZone:effectiveBackground(null).timeZone,items};
  }
  function setGroupScheduleEnabled(conversationId,taskId,input) {
    const group=groupForSchedule(conversationId), {enabled,expectedVersion}=scheduleChange(input);
    const task=read('cron',taskId), now=iso(clock());
    if(!belongsToGroup(task,group)||task.scheduleType==='once'&&!(time(task.runAt)>time(now)))fail('TASK_NOT_FOUND','定时任务不存在');
    return groupCronView(toggleCron(task,enabled,expectedVersion),group,now);
  }
  function setScheduleEnabled(characterId,taskId,input) {
    const person=character(characterId), {enabled,expectedVersion}=scheduleChange(input);
    if(!BUILTINS.has(taskId)){
      const task=read('cron',taskId);
      if (!task || task.characterId!==person.id || !cronView(task,iso(clock()))) fail('TASK_NOT_FOUND','定时任务不存在');
      return cronView(toggleCron(task,enabled,expectedVersion),iso(clock()));
    }
    if(taskId==='moments')updateMomentSettings(characterId,{enabled,expectedVersion});
    else if(taskId==='dream')changeBackground(characterId,{dreamEnabled:enabled,
      ...(enabled&&!effectiveBackground(person).dreamCron?{dreamCron:defaultDreamCron}:{})},expectedVersion);
    else changeBackground(characterId,{diaryEnabled:enabled},expectedVersion);
    return listSchedule(characterId).items.find(task=>task.id===taskId);
  }
  return {getMomentSettings,updateMomentSettings,listCharacterMoments:listPosts,createManualMoment,listPublishedMomentImages,listSchedule,setScheduleEnabled,listGroupSchedule,setGroupScheduleEnabled,tickMoment,canRunOccurrence,occurrenceFor,writePost};
}
