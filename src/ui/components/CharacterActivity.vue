<script setup lang="ts">
import ImageViewer from "./OpenImageViewer.vue"
import {computed, nextTick, onBeforeUnmount, ref, watch} from 'vue'
import {request} from '../api'
import type {Character, AlbumSource, MomentDraft} from '../types'
import CharacterAvatar from './CharacterAvatar.vue'
import Icon from './Icon.vue'
import ToggleSwitch from './ToggleSwitch.vue'

type Moment = {id:string;characterId:string; text:string; images:{id:string;url:string;alt?:string}[]; location?:string;createdAt:string}
type AlbumItem = {id:string;url:string;createdAt:string;source:AlbumSource}
type ScheduleItem = {id:string;characterId?:string;title:string;enabled:boolean;effectiveEnabled:boolean;scheduleType:string;nextRunAt?:string;version:number}
type SkillMetadata = {id:string;name:string;description?:string}
type ManagedSkill = SkillMetadata & {kind:'skill';enabled:boolean;builtin?:boolean}
type McpConnector = SkillMetadata & {kind:'mcp';status:'configured'|'unavailable'|'disabled';scope:'runtime'}
type Skill = ManagedSkill|McpConnector
const connectorStatusLabels = {
  configured: '已配置',
  unavailable: '状态不可用',
  disabled: '已停用',
}
function connectorStatus(status:McpConnector['status']) {
  return Object.hasOwn(connectorStatusLabels,status) ? connectorStatusLabels[status] : connectorStatusLabels.unavailable
}
type SkillList = {status:'ready'|'unavailable';items:Skill[];version:number}
type Page<T> = {items:T[];nextCursor?:string|null}
const props = defineProps<{
  pane:'moments'|'album'|'schedule'|'skills'; person?:Character; groupParticipants?:Character[]; conversationId:string;
  active:boolean; readOnly?:boolean; developerMode?:boolean; draft?:MomentDraft; revision?:number; albumAccessRevision?:number; targetPost?:{id:string}; timeZone?:string
}>()
const emit = defineEmits<{source:[AlbumSource]}>()
const moments = ref<Moment[]>([])
const album = ref<AlbumItem[]>([])
const schedules = ref<ScheduleItem[]>([])
const skills = ref<SkillList>()
const timeZone = ref('')
const cursor = ref<string|null>(null)
const preview = ref<{id?:string;url:string;alt:string;source?:AlbumSource}>()
const previewTrigger = ref<HTMLElement>()
const root = ref<HTMLElement>()
const checkingAlbumAccess = ref(false)
let albumDepth = 1
const loading = ref(false)
const loaded = ref(false)
const saving = ref('')
const error = ref('')
let disposed = false
let focusedPost: {id:string}|undefined
let previewScroll = 0
let generation = 0
let controller:AbortController|undefined

const url = computed(() => {
  const conversation = encodeURIComponent(props.conversationId)
  if (props.pane === 'schedule' && props.groupParticipants) return `/conversations/${conversation}/schedule`
  if (!props.person) return ''
  const person = encodeURIComponent(props.person.id)
  if (props.pane === 'album') return `/conversations/${conversation}/album?characterId=${person}&limit=40`
  if (props.pane === 'skills') return `/conversations/${conversation}/role-skills/${person}`
  if (props.pane === 'schedule') return `/characters/${person}/schedule`
  return `/characters/${person}/moments?limit=30`
})
const canWrite = computed(() => props.pane === 'moments' && props.developerMode && !props.readOnly && props.active)
const editor = ref<HTMLTextAreaElement>()
const writeButton = ref<HTMLButtonElement>()
async function openDraft() {
  if (!canWrite.value || !props.draft) return
  props.draft.open = true
  await nextTick()
  if (canWrite.value) editor.value?.focus()
}
async function closeDraft() {
  if (!props.draft || props.draft.busy) return
  props.draft.open = false
  await nextTick()
  if (canWrite.value) writeButton.value?.focus()
}
async function publishDraft() {
  const draft = props.draft
  if (!canWrite.value || !draft || !draft.open || draft.busy || !props.person) return
  const text = draft.text.trim(), location = draft.location.trim(), characterId = props.person.id
  if (!text || text.length > 4000 || location.length > 120) return
  if (draft.attempt?.text !== text || draft.attempt.location !== location) {
    draft.attempt = {requestId:crypto.randomUUID(),text,location}
  }
  const {requestId} = draft.attempt
  draft.busy = true
  draft.error = ''
  try {
    const saved = await request<Moment>(`/characters/${encodeURIComponent(characterId)}/moments`,
      {text,...(location ? {location} : {}),requestId}, 'POST')
    if (saved.characterId !== characterId || saved.text !== text || (saved.location ?? '') !== location ||
        !saved.id || !saved.createdAt || !Array.isArray(saved.images)) throw Error('动态发布未确认')
    Object.assign(draft,{text:'',location:'',open:false,attempt:undefined})
    if (!disposed && props.active && props.person?.id === characterId) {
      controller?.abort()
      moments.value = append([saved],moments.value)
      loaded.value = true
      void load(false,true)
      await nextTick()
      if (canWrite.value) writeButton.value?.focus()
    }
  } catch {
    draft.error = '未能确认发布，请重试'
  } finally {
    draft.busy = false
  }
}
function safeImage(value:string) {
  return typeof value === 'string' && /^\/(?!\/)/.test(value) && !/[\\\x00-\x1f]/.test(value) ? value : ''
}
function dateTime(value?:string) {
  if (!value) return ''
  const date = new Date(value)
  if (!Number.isFinite(+date)) return ''
  try {
    return new Intl.DateTimeFormat('zh-CN',{month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit',timeZone:timeZone.value||props.timeZone}).format(date)
  } catch { return '' }
}
function append<T extends {id:string}>(old:T[], items:T[]) {
  const rows = new Map(old.map(item => [item.id,item]))
  for (const item of items) rows.set(item.id,item)
  return [...rows.values()]
}

async function load(more=false, quiet=false) {
  if (disposed || !props.active || !url.value || (more && (!cursor.value || loading.value))) return
  if (more && props.pane === 'album') albumDepth++
  controller?.abort()
  const abort = new AbortController()
  controller = abort
  const valid = () => !abort.signal.aborted && props.active
  loading.value = true
  if (!quiet) error.value = ''
  const query = (key:string,value:string) => `${url.value}&${key}=${encodeURIComponent(value)}`
  const get = <T,>(path:string) => request<T>(path,undefined,undefined,false,abort.signal)
  try {
    switch (props.pane) {
      case 'album': {
        const old = album.value, boundary = old.at(-1), oldCursor = cursor.value
        let next = more ? cursor.value : null
        const result:AlbumItem[] = [], visited = new Set<string>()
        const older = (item:AlbumItem, end:AlbumItem) => {
          const difference = Date.parse(item.createdAt) - Date.parse(end.createdAt)
          return difference < 0 || (difference === 0 && item.id < end.id)
        }
        let pages = 0
        do {
          const page = await get<Page<AlbumItem>>(next ? query('cursor',next) : url.value)
          if (!valid()) return
          result.push(...page.items)
          next = page.nextCursor ?? null
          if (next && visited.has(next)) throw Error('图片分页游标重复')
          if (next) visited.add(next)
          pages++
          if (more || !next || !page.items.length) break
          if (pages >= albumDepth && (!boundary?.createdAt || !older(boundary,page.items.at(-1)!))) break
        } while (true)
        // New pictures can push the previously visible tail onto an extra page.
        // Reuse its scoped cursor so the next click starts at that original boundary.
        if (!more && boundary && oldCursor && result.length > albumDepth * 40) {
          const cut = result.findIndex((item,index) => index >= albumDepth * 40 && older(item,boundary))
          if (cut >= 0) { result.splice(cut); next = oldCursor }
        }
        const port = root.value?.parentElement
        const visible = !more && port && !preview.value ? [...port.querySelectorAll<HTMLElement>('[data-photo-id]')]
          .find(node=>node.getBoundingClientRect().bottom>port.getBoundingClientRect().top) : undefined
        const top = visible?.getBoundingClientRect().top
        album.value = append(more ? old : [],result)
        cursor.value = next
        if (preview.value?.source) {
          const photo = album.value.find(item=>item.id===preview.value?.id)
          if (photo) preview.value={...preview.value,url:photo.url,source:photo.source}
          else void closeImage()
        }
        checkingAlbumAccess.value = false
        error.value = ''
        if (visible && port && top !== undefined) {
          await nextTick()
          if (valid() && visible.isConnected) port.scrollTop += visible.getBoundingClientRect().top - top
        }
        break
      }
      case 'moments': {
        const response = await get<Page<Moment>>(more ? query('before',cursor.value!) : url.value)
        if (!valid()) return
        let items = append(more ? moments.value : [], response.items)
        let next = response.nextCursor ?? null
        const target = props.targetPost?.id
        const seen = new Set<string>()
        while (target && !items.some(item => item.id === target) && next && !seen.has(next)) {
          seen.add(next)
          const page = await get<Page<Moment>>(query('before',next))
          if (!valid()) return
          items = append(items,page.items)
          next = page.nextCursor ?? null
        }
        moments.value = items
        cursor.value = next
        if (target && focusedPost !== props.targetPost) {
          await nextTick()
          if (!valid()) return
          const post = root.value?.querySelector<HTMLElement>(`[data-post-id="${CSS.escape(target)}"]`)
          if (post) { focusedPost=props.targetPost; post.scrollIntoView({block:'nearest'}); post.focus({preventScroll:true}) }
          else error.value = '找不到原动态'
        }
        break
      }
      case 'schedule': {
        const response = await get<{items:ScheduleItem[];timeZone:string}>(url.value)
        if (!valid()) return
        schedules.value = response.items
        timeZone.value = response.timeZone
        break
      }
      case 'skills': {
        const response = await get<SkillList>(url.value)
        if (!valid()) return
        skills.value = response
        break
      }
    }
    loaded.value = true
  } catch (cause) {
    if (valid() && props.pane === 'album') {
      if (more) albumDepth--
      const failure = cause as {status?:number;code?:string}|null
      if (checkingAlbumAccess.value || !loaded.value || [401,403,404].includes(failure?.status ?? 0) ||
          ['TARGET_DENIED','CONVERSATION_NOT_FOUND','CHARACTER_NOT_FOUND'].includes(failure?.code ?? '')) {
        album.value = []; preview.value = undefined; cursor.value = null
      }
      checkingAlbumAccess.value = false
      error.value = '加载失败，请重试'
    } else if (valid() && !quiet) error.value = '加载失败，请重试'
  } finally {
    if (controller === abort) loading.value = false
  }
}

watch(() => props.active, active => {
  if (active) { if (props.pane==='album') checkingAlbumAccess.value = true; void load() }
  else { generation++; controller?.abort(); loading.value = false; preview.value = undefined }
}, {immediate:true})
watch(() => props.targetPost, () => { if (props.active && props.pane === 'moments') void load() })
watch([() => props.revision, () => props.albumAccessRevision], ([,access],[,previous]) => {
  if (props.active && !saving.value) {
    if (props.pane === 'album' && access !== previous) checkingAlbumAccess.value = true
    void load(false,true)
  }
})
onBeforeUnmount(() => { disposed = true; generation++; controller?.abort() })

function scheduleRole(task:ScheduleItem) {
  return props.groupParticipants?.find(person => person.id === task.characterId)?.name
}
function scheduleLabel(task:ScheduleItem) {
  const role = scheduleRole(task)
  return role ? `${role} · ${task.title}` : task.title
}
async function toggle(item:ScheduleItem|Skill, enabled:boolean) {
  if ('kind' in item && (item.kind !== 'skill' || item.builtin)) return
  if (!props.active || props.readOnly || saving.value || loading.value) return
  const revision = generation
  saving.value = item.id
  error.value = ''
  try {
    if ('scheduleType' in item) {
      const updated = await request<ScheduleItem>(`${url.value}/${encodeURIComponent(item.id)}`,{enabled,expectedVersion:item.version},'POST')
      if (updated.id !== item.id || updated.enabled !== enabled || (props.groupParticipants && updated.characterId !== item.characterId)) throw Error('日程保存未确认')
      if (revision === generation) schedules.value = schedules.value.map(row => row.id === item.id ? updated : row)
    } else {
      if (!skills.value || skills.value.status !== 'ready') return
      const updated = await request<SkillList>(url.value,{id:item.id,enabled,expectedVersion:skills.value.version},'PATCH')
      if (!updated.items.some(row => row.kind === 'skill' && row.id === item.id && row.enabled === enabled)) throw Error('技能保存未确认')
      if (revision === generation) skills.value = updated
    }
  } catch {
    if (revision === generation) error.value = '未能保存更改，请重试'
  } finally {
    saving.value = ''
    if (!disposed && props.active) void load(false,true)
  }
}
function openImage(item:{id?:string;url:string;alt:string;source?:AlbumSource},event:MouseEvent) {
  previewScroll = root.value?.parentElement?.scrollTop ?? 0
  previewTrigger.value = event.currentTarget as HTMLElement
  preview.value = item
}
async function closeImage() {
  preview.value = undefined
  await nextTick()
  if (root.value?.parentElement) root.value.parentElement.scrollTop = previewScroll
  if (previewTrigger.value?.isConnected) previewTrigger.value.focus({preventScroll:true})
}
function openSource() {
  const source = preview.value?.source
  if (!source) return
  void closeImage()
  emit('source',source)
}
</script>

<template>
  <div ref="root" class="character-activity" :style="checkingAlbumAccess ? {visibility:'hidden'} : undefined" :inert="checkingAlbumAccess" :aria-busy="loading">
    <ImageViewer v-if="preview && !checkingAlbumAccess" :src="preview.url" :alt="preview.alt" :source-label="preview.source ? (preview.source.kind==='moment' ? '查看动态' : '定位消息') : undefined" @source="openSource" @close="closeImage"/>
    <div v-show="!preview" :inert="!!preview">
      <p v-if="loading && !loaded" class="muted" role="status">正在加载…</p>
      <div v-if="error" class="activity-error" role="alert">
        <span>{{error}}</span><button class="text-button" type="button" :disabled="loading" @click="load()">重试</button>
      </div>
      <template v-if="pane === 'moments'">
        <div v-if="canWrite && draft" class="moment-compose">
          <form v-if="draft.open" aria-label="写动态" @submit.prevent="publishDraft">
            <label class="field">正文
              <textarea ref="editor" v-model="draft.text" rows="4" maxlength="4000" :disabled="draft.busy" required/>
            </label>
            <label class="field">地点（可选）
              <input v-model="draft.location" type="text" maxlength="120" :disabled="draft.busy"/>
            </label>
            <p v-if="draft.error" role="alert">{{draft.error}}</p>
            <div class="moment-compose-actions">
              <button type="button" class="button" :disabled="draft.busy" @click="closeDraft">收起</button>
              <button type="submit" class="button primary" :disabled="draft.busy || !draft.text.trim()">{{draft.busy ? '发布中…' : '发布'}}</button>
            </div>
          </form>
          <button v-else ref="writeButton" type="button" class="button" @click="openDraft"><Icon name="plus" :size="16"/>写动态</button>
        </div>
        <article v-for="post in moments" :key="post.id" class="moment" :data-post-id="post.id" tabindex="-1">
          <CharacterAvatar :person="person" :active="active"/>
          <div class="moment-body">
            <strong>{{person?.name}}</strong>
            <p v-if="post.text">{{post.text}}</p>
            <div v-if="post.images?.length" class="moment-images">
              <button v-for="photo in post.images.filter(item => safeImage(item.url))" :key="photo.id" class="moment-image" type="button"
                :aria-label="photo.alt || '预览动态图片'" @click="openImage({url:photo.url,alt:photo.alt || '动态图片'},$event)">
                <img :src="photo.url" :alt="photo.alt || ''" loading="lazy"/>
              </button>
            </div>
            <div class="activity-meta"><time :datetime="post.createdAt">{{dateTime(post.createdAt)}}</time><span v-if="post.location">{{post.location}}</span></div>
          </div>
        </article>
        <p v-if="loaded && !moments.length" class="muted">暂无动态</p>
      </template>
      <template v-else-if="pane === 'album'">
        <div v-if="album.length" class="album-grid">
          <button v-for="photo in album.filter(item => safeImage(item.url))" :key="photo.id" :data-photo-id="photo.id" type="button"
            :aria-label="`预览${photo.source.kind === 'moment' ? '动态' : '会话'}图片 ${dateTime(photo.createdAt)}`"
            @click="openImage({id:photo.id,url:photo.url,alt:photo.source.kind === 'moment' ? '动态图片' : '会话图片',source:photo.source},$event)">
            <img :src="photo.url" alt="" loading="lazy"/>
          </button>
        </div>
        <p v-else-if="loaded" class="muted">暂无图片</p>
      </template>
      <template v-else-if="pane === 'schedule'">
        <div v-if="schedules.length" class="activity-list">
          <div v-for="task in schedules" :key="task.id" class="activity-row">
            <div>
              <strong>{{task.title}}</strong>
              <p v-if="scheduleRole(task)" class="activity-meta">{{scheduleRole(task)}}</p>
              <p v-if="task.enabled && !task.effectiveEnabled" class="activity-meta">当前未生效</p>
              <p v-else-if="task.nextRunAt" class="activity-meta">下次 {{dateTime(task.nextRunAt)}}</p>
              <p v-else-if="task.scheduleType === 'once'" class="activity-meta">一次性</p>
            </div>
            <ToggleSwitch :aria-label="scheduleLabel(task)" :model-value="task.enabled" :disabled="!!saving || loading || readOnly" @update:model-value="toggle(task,$event)"/>
          </div>
        </div>
        <p v-else-if="loaded" class="muted">暂无日程</p>
      </template>
      <template v-else>
        <p v-if="skills?.status === 'unavailable'" class="muted">技能管理暂不可用</p>
        <div v-if="skills?.items.length" class="activity-list">
          <div v-for="skill in skills.items" :key="skill.id" class="activity-row">
            <div>
              <div class="activity-name"><strong>{{skill.name}}</strong><span class="activity-kind">{{skill.kind === 'mcp' ? 'MCP 连接器' : skill.builtin ? '内置 Skill' : 'Skill'}}</span></div>
              <p v-if="skill.description" class="activity-meta">{{skill.description}}</p>
            </div>
            <span v-if="skill.kind === 'mcp'" class="activity-meta">{{connectorStatus(skill.status)}}</span>
            <ToggleSwitch v-else-if="!skill.builtin" :aria-label="skill.name" :model-value="skill.enabled" :disabled="!!saving || loading || readOnly" @update:model-value="toggle(skill,$event)"/>
          </div>
        </div>
        <p v-else-if="loaded && skills?.status === 'ready'" class="muted">暂无可管理技能</p>
      </template>
      <button v-if="cursor" type="button" class="button activity-more" :disabled="loading" @click="load(true)">加载更多</button>
    </div>
  </div>
</template>

<style scoped>
.character-activity{font-size:14px;line-height:20px;min-width:0}
.moment-compose{margin-bottom:12px}
.moment-compose form{display:grid;gap:12px;padding:12px;border-radius:12px;background:var(--sand-bg-secondary,var(--hover))}
.moment-compose .field{margin:0;min-width:0}
.moment-compose .field :is(input,textarea){width:100%;min-width:0}
.moment-compose textarea{resize:vertical}
.moment-compose p{margin:0;color:var(--error)}
.moment-compose-actions{display:flex;justify-content:flex-end;gap:8px}
.moment{display:grid;grid-template-columns:32px minmax(0,1fr);gap:12px;padding:12px 0;border-bottom:.5px solid var(--faint)}
.moment:first-child{padding-top:0}.moment>.avatar{width:32px;height:32px}
.moment-body{min-width:0;overflow-wrap:anywhere}.moment-body p{white-space:pre-wrap;margin:4px 0 8px}
.moment-body strong,.activity-row strong{font-weight:500}
.activity-meta{display:flex;flex-wrap:wrap;gap:4px 8px;margin:4px 0 0;color:var(--sand-text-secondary,var(--muted));font-size:12px;line-height:16px}
.moment-images{display:flex;flex-wrap:wrap;gap:8px;margin:8px 0}
.moment-image{width:min(100%,112px);aspect-ratio:4/3;overflow:hidden;border-radius:8px;background:var(--hover)}
.album-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(80px,1fr));gap:4px}
.album-grid button{aspect-ratio:1;min-width:0;overflow:hidden;border-radius:8px;background:var(--hover)}
.album-grid img,.moment-image img{width:100%;height:100%;object-fit:cover;display:block}
.activity-list{border-radius:12px;background:var(--sand-bg-secondary,var(--hover));padding:0 12px}
.activity-row{display:grid;grid-template-columns:minmax(0,1fr) auto;align-items:center;gap:12px;padding:12px 0;overflow-wrap:anywhere}
.activity-row+.activity-row{border-top:.5px solid var(--faint)}
.activity-name,.activity-error{display:flex;flex-wrap:wrap;align-items:center;gap:4px 8px}
.activity-kind{padding:0 4px;border-radius:4px;background:var(--hover);font-size:12px}
.activity-more{margin-top:12px;width:100%}.activity-error{margin-bottom:12px}
</style>
