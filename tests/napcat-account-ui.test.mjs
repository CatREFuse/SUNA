import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { webcrypto } from 'node:crypto';
import { readFile } from 'node:fs/promises';

const html = await readFile(new URL('../plugins/channels/napcat/ui.html', import.meta.url), 'utf8');
const source = html.match(/<script>([\s\S]*?)<\/script>/)[1];
const avatar = 'data:image/png;base64,aW1hZ2U=';
const flush = async () => { for (let i = 0; i < 4; i++) await new Promise(setImmediate); };
async function fixture({ available = true, create, rpc = {} } = {}) {
  const elements = new Map(), all = [], calls = [], timers = [];
  let doc;
  class Element {
    constructor(tag = 'div') { this.tagName = tag; this.children = []; this.dataset = {}; this.attributes = {}; this.events = {}; this.style = { setProperty() {} }; this.className = ''; this.classList = { add: value => { this.className += ' ' + value; } }; this.open = false; this.hidden = false; this.disabled = false; this.isConnected = true; this.value = ''; all.push(this); }
    set textContent(text) { this.content = text; this.children = []; }
    get textContent() { return String(this.content ?? '') + this.children.map(c => c.textContent).join(''); }
    append(...children) { this.children.push(...children); for (const child of children) { child.isConnected = true; child.parentElement = this; } }
    replaceChildren(...children) { for (const child of this.children) child.isConnected = false; this.children = []; this.content = ''; this.append(...children); }
    replaceWith(other) { this.isConnected = false; }
    setAttribute(key, value) { this.attributes[key] = value; }
    removeAttribute(key) { delete this.attributes[key]; }
    addEventListener(name, callback) { this.events[name] = callback; }
    focus() { doc.activeElement = this; }
    async click() { if (this.disabled) return; this.focus(); return this.onclick?.({ target: this }); }
    showModal() { this.open = true; }
    close() { this.open = false; }
    getBoundingClientRect() { return { left: 20, top: 20, right: 800, bottom: 600 }; }
    getContext() { return new Proxy({ measureText: value => ({ width: String(value).length * 7 }) }, { get: (object, key) => object[key] ?? (() => {}) }); }
  }
  for (const match of html.matchAll(/<([a-z]+)[^>]*\bid="([^"]+)"[^>]*>/g)) { const element = new Element(match[1]); element.hidden = /\bhidden\b/.test(match[0]); elements.set(match[2], element); }
  elements.get('topology').parentElement = { clientWidth: 900 };
  doc = { activeElement: null, documentElement: new Element(), hidden: false, getElementById: id => elements.get(id), createElementNS: (_, tag) => new Element(tag), createTextNode: text => { const e = new Element('#text'); e.textContent = text; return e; }, querySelectorAll: () => all.filter(e => e.tagName === 'button' && e.isConnected) };
  const ui = {
    element(tag, text, className) { const e = new Element(tag); if (text !== undefined) e.textContent = text; if (className) e.className = className; return e; },
    button(text, onClick) { const e = this.element('button', text); e.onclick = onClick; return e; },
    select(options) { const e = new Element(); e.options = options; return e; },
  };
  const context = { managedNapcat: { available, canCreate: available, reason: available ? '' : '缺少独立运行环境' }, characters: [{ id: 'role', name: '测试角色', avatar: '角' }], accounts: [{ accountId: 'old', characterId: 'role', selfId: '12345', status: 'connected', administratorStatus: { supported: true }, config: { transport: 'webui-action', receiveEvents: true, webuiUrl: 'http://127.0.0.1:6200' } }] };
  const request = async (method, params = {}) => {
    calls.push({ method, params });
    if (rpc[method]) return rpc[method](params, context);
    if (method === 'context') return structuredClone(context);
    if (method === 'characters.avatar' || method === 'channels.avatar') return { dataUrl: avatar };
    if (method === 'channels.poll' || method === 'channels.qr') return { online: params.accountId === 'old', selfId: params.accountId === 'old' ? '12345' : undefined, nickname: params.accountId === 'old' ? '原账号' : undefined, status: params.accountId === 'old' ? 'confirmed' : 'wait', qrImage: params.accountId === 'old' ? undefined : avatar };
    if (method === 'channels.managed.create') { await create?.(); const account = { ...context.accounts[0], accountId: 'new', selfId: undefined, status: 'waiting-login' }; context.accounts.push(account); return account; }
    throw Error('Unexpected fixture request: ' + method);
  };
  const observer = class { observe() {} };
  vm.runInNewContext(source, { document: doc, suna: { ui, request, configure: async () => {} }, ResizeObserver: observer, MutationObserver: observer, Image: class { complete = true; naturalWidth = 1; set src(value) { this.url = value; queueMicrotask(() => this.onload?.()); } }, Path2D: class {}, getComputedStyle: () => ({ getPropertyValue: () => '#292929' }), devicePixelRatio: 1, crypto: webcrypto, setInterval: fn => timers.push(fn), queueMicrotask, console });
  await flush();
  return { get: id => elements.get(id), calls, context, doc, timers, flush };
}

test('initial view keeps account details closed and renders actual role/QQ avatar slots and brand marks', async () => {
  const s = await fixture(); assert.equal(s.get('details').open, false); assert.equal(s.get('create-dialog').open, false);
  const card = s.get('cards').children[0]; assert.equal(card.attributes['aria-haspopup'], 'dialog'); assert.equal(card.attributes['aria-pressed'], 'false');
  assert.match(card.textContent, /QQ/); assert.equal(card.children.some(c => c.className.includes('account-watermark')), true);
  assert.ok(s.calls.some(c => c.method === 'characters.avatar' && c.params.characterId === 'role'));
  assert.ok(card.children.find(c => c.className === 'account-copy').children.at(-1).children.some(c => c.className === 'role-avatar'));
});

test('click opens details; Escape and backdrop close with focus returned; polling never opens it again', async () => {
  const s = await fixture(); await s.get('cards').children[0].click(); assert.equal(s.get('details').open, true); assert.equal(s.get('dialog-title').textContent, '原账号');
  s.get('details').events.cancel({ preventDefault() {} }); assert.equal(s.get('details').open, false); assert.equal(s.doc.activeElement.dataset.accountId, 'old');
  await s.timers[0](); await s.flush(); assert.equal(s.get('details').open, false);
  await s.get('cards').children[0].click(); s.get('details').events.click({ target: s.get('details'), clientX: 0, clientY: 0 }); assert.equal(s.get('details').open, false);
});

test('managed startup uses selected role, prevents duplicate submit, opens new account and obtains QR after success', async () => {
  let release; const s = await fixture({ create: () => new Promise(resolve => { release = resolve; }) });
  await s.get('add-account').click(); assert.equal(s.get('create-dialog').open, true); const starting = s.get('start-account').click();
  await s.flush(); assert.equal(s.get('start-account').disabled, true); await s.get('start-account').click(); release(); await starting; await s.flush();
  const creates = s.calls.filter(c => c.method === 'channels.managed.create'); assert.equal(creates.length, 1); assert.equal(creates[0].params.characterId, 'role'); assert.match(creates[0].params.requestId, /^[a-f0-9-]{36}$/);
  assert.equal(s.get('create-dialog').open, false); assert.equal(s.get('details').open, true); assert.equal(s.get('qr').hidden, false);
  assert.ok(s.calls.some(c => c.method === 'channels.poll' && c.params.accountId === 'new'));
});

test('missing managed runtime displays actual reason and cannot create a reused account', async () => {
  const s = await fixture({ available: false }); s.context.managedNapcat.reason='RUNTIME_MISSING'; await s.timers[0](); await s.flush(); await s.get('add-account').click(); assert.equal(s.get('start-account').disabled, true); assert.equal(s.get('create-state').textContent, '未安装独立 NapCat 运行环境');
  await s.get('start-account').click(); assert.equal(s.calls.some(c => c.method === 'channels.managed.create'), false);
});

test('startup failure keeps the form and binding for retry; closing during a slow startup prevents a late modal', async () => {
  const failed = await fixture({ create: () => { throw Error('启动失败'); } }); await failed.get('add-account').click(); await failed.get('start-account').click(); assert.equal(failed.get('create-dialog').open, true); assert.equal(failed.get('create-error').textContent, '启动失败'); assert.equal(failed.get('start-account').disabled, false);
  let release; const s = await fixture({ create: () => new Promise(resolve => { release = resolve; }) }); await s.get('add-account').click(); const pending = s.get('start-account').click(); await s.flush(); await s.get('close-create').click(); release(); await pending; await s.flush();
  assert.equal(s.get('create-dialog').open, false); assert.equal(s.get('details').open, false); assert.equal(s.calls.some(c => c.method === 'channels.qr'), false);
});

test('unknown managed runtime reason never leaks a machine exception or local path', async () => { const s=await fixture({available:false});s.context.managedNapcat.reason='/private/secret fixture-token';await s.timers[0]();await s.flush();await s.get('add-account').click();assert.equal(s.get('create-state').textContent,'当前无法启动独立 NapCat'); });

test('administrator save validates acknowledgement, preserves failed draft and reports the real saved state',async()=>{
 let invalid=true;const s=await fixture({rpc:{'channels.administrator.save':(params,context)=>{if(invalid)return {};const saved={...context.accounts[0],administratorUid:params.administratorUid.trim()};context.accounts[0]=saved;return structuredClone(saved);}}});
 await s.get('cards').children[0].click();s.get('administrator-uid').value='234567';s.get('administrator-uid').oninput();await s.get('save-administrator').click();
 assert.equal(s.get('administrator-uid').value,'234567');assert.match(s.get('detail-error').textContent,/回执无效/);assert.equal(s.get('save-administrator').disabled,false);
 invalid=false;await s.get('save-administrator').click();assert.equal(s.get('detail-error').textContent,'');assert.equal(s.get('administrator-uid').value,'234567');assert.equal(s.get('administrator-status').textContent,'已保存');assert.equal(s.get('save-administrator').disabled,true);
});

test('context polled before a save cannot overwrite its confirmed administrator receipt',async()=>{
 let hold=false,release;const s=await fixture({rpc:{context:(_params,context)=>{const snapshot=structuredClone(context);return hold?new Promise(resolve=>release=()=>resolve(snapshot)):snapshot;},'channels.administrator.save':(params,context)=>{context.accounts[0]={...context.accounts[0],administratorUid:params.administratorUid};return structuredClone(context.accounts[0]);}}});
 await s.get('cards').children[0].click();hold=true;s.timers[0]();await s.flush();
 s.get('administrator-uid').value='234567';s.get('administrator-uid').oninput();await s.get('save-administrator').click();release();await s.flush();
 assert.equal(s.get('administrator-uid').value,'234567');assert.equal(s.get('administrator-status').textContent,'已保存');assert.equal(s.get('save-administrator').disabled,true);
});

test('polling updates clean administrator baselines but retains a dirty edit',async()=>{
 const s=await fixture();await s.get('cards').children[0].click();s.context.accounts[0].administratorUid='234567';s.timers[0]();await s.flush();assert.equal(s.get('administrator-uid').value,'234567');
 s.get('administrator-uid').value='345678';s.get('administrator-uid').oninput();s.context.accounts[0].administratorUid='456789';s.timers[0]();await s.flush();assert.equal(s.get('administrator-uid').value,'345678');assert.equal(s.get('administrator-status').textContent,'未保存');
});

test('QQ login is independent of the application connection and contradictory error responses never show logged in',async()=>{
 let conflict=false;const s=await fixture({rpc:{'channels.poll':()=>({online:true,status:conflict?'offline':'confirmed',selfId:'12345',error:conflict?'登录异常':null})}});s.context.accounts[0].status='disconnected';s.context.accounts[0].config.autoReply=false;s.timers[0]();await s.flush();await s.get('cards').children[0].click();
 assert.equal(s.get('connect').textContent,'连接');assert.match(s.get('login-detail').textContent,/已登录/);assert.match(s.get('transport-note').textContent,/沙之书未连接/);
 conflict=true;await s.get('check-login').click();assert.doesNotMatch(s.get('login-detail').textContent,/已登录/);assert.equal(s.get('login-error').textContent,'登录异常');
});

test('late login success cannot replace a newer failed status check',async()=>{
 let mode='online',release;const s=await fixture({rpc:{'channels.poll':()=>{if(mode==='hold')return new Promise(resolve=>release=()=>resolve({online:true,status:'confirmed',selfId:'12345'}));if(mode==='error')throw Error('状态读取失败');return {online:true,status:'confirmed',selfId:'12345'};}}});
 await s.get('cards').children[0].click();mode='hold';s.timers[0]();await s.flush();mode='error';
 await s.get('check-login').click();release();await s.flush();
 assert.equal(s.get('login-detail').textContent,'无法读取登录状态');assert.equal(s.get('login-error').textContent,'状态读取失败');assert.equal(s.get('refresh-qr').disabled,false);
});

test('administrator transport failure keeps the UID and permits retry',async()=>{
 const s=await fixture({rpc:{'channels.administrator.save':()=>{throw Error('保存失败');}}});await s.get('cards').children[0].click();s.get('administrator-uid').value='234567';s.get('administrator-uid').oninput();await s.get('save-administrator').click();
 assert.equal(s.get('administrator-uid').value,'234567');assert.equal(s.get('administrator-status').textContent,'未保存');assert.equal(s.get('detail-error').textContent,'保存失败');assert.equal(s.get('save-administrator').disabled,false);
});
