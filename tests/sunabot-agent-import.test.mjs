import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { deflateSync } from 'node:zlib';
import { crc32 } from '../src/channels/archive.mjs';
import { inspectSunabotAgent, importSunabotAgent } from '../scripts/import-sunabot-agent.mjs';
import { createBookService } from '../src/core/book-service.mjs';
import { createCharacterLibrary } from '../src/core/character-library.mjs';
import { SEMANTIC_BUBBLE_RULES } from '../src/core/chat-bubble-rules.mjs';
const gif = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');
const digest = b => createHash('sha256').update(b).digest('hex');
async function setup(t) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'suna-import-test-'))), source = path.join(root, 'source'), target = path.join(root, 'target');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const role = path.join(source, 'workspace/business/agents/plana'), data = path.join(source, 'workspace/business/data');
  await fs.mkdir(path.join(role, 'workbench/emoji'), { recursive: true }); await fs.mkdir(path.join(role, 'assets'), { recursive: true }); await fs.mkdir(data, { recursive: true });
  const put = (name, value) => fs.writeFile(path.join(role, name), Buffer.isBuffer(value) ? value : JSON.stringify(value));
  await put('agent.json', { id: 'plana', name: '同行者B', createdAt: '2026-10-01T00:00:00Z' });
  await put('identity.json', { avatarPath: 'assets/avatar.gif' }); await put('assets/avatar.gif', gif);
  await fs.writeFile(path.join(role, 'SOUL.md'), '角色原文'); await fs.writeFile(path.join(role, 'WORKING_MEMORY.md'), '工作摘要');
  await put('workbench/emoji/a.gif', gif); await put('workbench/emoji/emojis.jsonl', { key: '开心', currentFileName: 'a.gif', versions: [{ fileName: 'a.gif' }] });
  const sourceDb = path.join(data, 'sunabot.sqlite'), db = new DatabaseSync(sourceDb);
  db.exec(`CREATE TABLE memory_records(row_id INTEGER PRIMARY KEY,source TEXT,record_id TEXT,data_json TEXT);CREATE TABLE conversations(id TEXT PRIMARY KEY,data_json TEXT);CREATE TABLE agents(id TEXT,name TEXT,workspace TEXT,avatar_path TEXT);CREATE TABLE agent_accounts(id TEXT,agent_id TEXT,qq_id TEXT,webui_port INTEGER);CREATE TABLE dream_runs(id TEXT,status TEXT,dream_text TEXT,created_at TEXT,generated_at TEXT,completed_at TEXT);CREATE TABLE admin_sessions(secret TEXT);`);
  db.prepare('INSERT INTO agents VALUES(?,?,?,?)').run('plana','同行者B','workspace/business/agents/plana','assets/avatar.gif');
  db.prepare('INSERT INTO agents VALUES(?,?,?,?)').run('other','其他','private','private');
  db.prepare('INSERT INTO agent_accounts VALUES(?,?,?,?)').run('primary','plana','123456789',6099);
  db.prepare('INSERT INTO agent_accounts VALUES(?,?,?,?)').run('other','other','987654321',6100);
  db.prepare('INSERT INTO admin_sessions VALUES(?)').run('never-copy-session-secret');
  for (const [index, sourceKind, value] of [[1,'working',{id:'w1',fact:'工作事实',conversationId:'private:111111',createdAt:'2026-10-01'}],[2,'long_term',{data:{id:'l1',fact:'长期事实',createdAt:'2026-10-01'}}],[3,'user_profile',{data:{id:'same',fact:'用户事实一'}}],[4,'user_profile',{data:{id:'same',fact:'用户事实二'}}]]) db.prepare('INSERT INTO memory_records VALUES(?,?,?,?)').run(index,sourceKind,sourceKind==='user_profile'?'same':String(index),JSON.stringify(value));
  const messages=[{id:'old1',role:'user',text:'历史提问',userId:'111111',at:'2026-10-02'},{id:'private-event',role:'assistant',text:'内部不显示',visibility:'internal',at:'2026-10-02'},{id:'old2',role:'assistant',text:'历史回复',at:'2026-10-02'},{id:'old2',role:'assistant',text:'重复源ID仍保留独立原记录',at:'2026-10-02'}];
  db.prepare('INSERT INTO conversations VALUES(?,?)').run('private:111111',JSON.stringify({id:'private:111111',agentId:'plana',scope:'private',userId:'111111',title:'联系人',lastAt:'2026-10-02',messages}));
  db.prepare('INSERT INTO dream_runs VALUES(?,?,?,?,?,?)').run('dream1','completed','实际梦境','2026-10-01','2026-10-01','2026-10-01');
  db.close();
  const config = path.join(root,'webui.json'); await fs.writeFile(config,JSON.stringify({token:'never-print-napcat-token',autoLoginAccount:'123456789'}));
  return {root,source,target,role,sourceDb,config};
}

test('nondefault role reads only its private business DB and its exact central registry account; source persona and Tone are active', async t => {
  const f = await setup(t), role = path.join(f.source, 'workspace/business/agents/arona');
  await fs.rename(f.role, role); await fs.mkdir(path.join(role, 'data'));
  const original = JSON.parse(await fs.readFile(path.join(role, 'agent.json')));
  await fs.writeFile(path.join(role, 'agent.json'), JSON.stringify({ ...original, id: 'arona', name: '同行者A', avatarPath: 'assets/avatar.gif' }));
  await fs.writeFile(path.join(role, 'identity.json'), JSON.stringify({ avatarPath: 'assets/removed-default.png' }));
  const files = { 'AGENTS.md': '仅以同行者A身份回复，不替同行者B发言。', 'PREFERENCE.md': '可以使用波浪号～，情绪活泼。', 'RELATION.md': '同行者B是独立后辈。', 'USER.md': '唯一老师使用老师称呼。', 'DIALOGUE_STYLE_EXAMPLES.md': '嘿嘿，老师～' };
  for (const [name, text] of Object.entries(files)) await fs.writeFile(path.join(role, name), text);
  const localPath = path.join(role, 'data/sunabot.sqlite'); await fs.copyFile(f.sourceDb, localPath);
  const local = new DatabaseSync(localPath);
  local.exec('DELETE FROM agents; DELETE FROM agent_accounts;');
  const conversation = JSON.parse(local.prepare('SELECT data_json FROM conversations').get().data_json); conversation.agentId = 'arona';
  local.prepare('UPDATE conversations SET data_json=?').run(JSON.stringify(conversation));
  const profile = { id: 'typed-profile', fact: '用户事实一', userId: '111111', addressNames: ['保留的第一称呼', '保留的第二称呼'], userIds: ['111111'] };
  local.prepare("UPDATE memory_records SET data_json=? WHERE row_id=3").run(JSON.stringify(profile));
  local.prepare("UPDATE memory_records SET data_json=? WHERE row_id=2").run(JSON.stringify({ data: { id: 'l1', fact: '具备主体与场域的长期事实', userIds: ['111111'], addressNames: ['记忆中的称呼'], conversationId: conversation.id, factuality: 'confirmed', occurredEndAt: '2026-10-01T01:00:00Z' } }));
  local.exec('CREATE TABLE scheduled_tasks(id TEXT,schedule_kind TEXT,run_at TEXT,targets_json TEXT,context_text TEXT)');
  local.prepare('INSERT INTO scheduled_tasks VALUES(?,?,?,?,?)').run('once-source', 'once', '2027-01-01T00:00:00Z', JSON.stringify([{ conversationId: conversation.id }]), '原始任务内容'); local.close();
  const registry = new DatabaseSync(f.sourceDb);
  registry.prepare('INSERT INTO agents VALUES(?,?,?,?)').run('arona', '同行者A', 'workspace/business/agents/arona', 'assets/avatar.gif');
  registry.prepare('INSERT INTO agent_accounts VALUES(?,?,?,?)').run('arona-account', 'arona', '222222222', 6100);
  registry.prepare('INSERT INTO memory_records VALUES(?,?,?,?)').run(99, 'long_term', 'private-plana', JSON.stringify({ fact: 'PRIVATE_PLANA_ONLY' })); registry.close();
  await fs.mkdir(path.join(f.source, 'workspace/business/config'));
  await fs.writeFile(path.join(f.source, 'workspace/business/config/sunabot.json'), JSON.stringify({ bot: { adminQq: '111111111', adminName: '唯一老师' }, apiKey: 'never-copy-global-provider-secret' }));
  const config = path.join(f.root, 'arona-webui.json'); await fs.writeFile(config, JSON.stringify({ token: 'never-print-arona-token', autoLoginAccount: '222222222' }));
  const before = digest(await fs.readFile(localPath));
  const source = await inspectSunabotAgent({ sourceRoot: f.source, agentId: 'arona' });
  assert.equal(source.accounts.length, 1); assert.equal(source.accounts[0].qq_id, '222222222'); assert.equal(source.counts.longMemories, 1);
  const result = await importSunabotAgent({ sourceRoot: f.source, agentId: 'arona', targetDataDir: f.target, offline: true, napcatConfig: config });
  const book = createBookService({ dataDir: path.join(f.target, 'book') });
  const character = book.snapshot().characters.find(item => item.id === 'arona');
  assert.equal(character.persona, '角色原文'); assert.equal(character.personality.immutable.temper, files['PREFERENCE.md']);
  assert.match(character.workSummary, /保留的第一称呼/); assert.match(character.workSummary, /保留的第二称呼/);
  const memory = book.getCharacterMemories({ characterId: 'arona', source: 'long' }).items[0];
  assert.match(memory.desc, /sunabot_memory_metadata/); assert.match(memory.desc, /111111/); assert.match(memory.desc, /记忆中的称呼/); assert.match(memory.desc, /occurredEndAt/);
  const system = book.previewPrompt({ characterId: 'arona' }).text;
  for (const text of Object.values(files)) assert.ok(system.includes(text) || system.includes(JSON.stringify(text).slice(1, -1)));
  assert.match(system, /111111111/); assert.match(system, /send_message/);
  assert.ok(system.includes(SEMANTIC_BUBBLE_RULES));
  const tone = book.snapshot().prompts.find(item => item.id === 'arona:worker:tone');
  assert.ok(tone.content.includes(files['AGENTS.md'])); assert.match(tone.content, /persona_immutable/);
  assert.doesNotMatch(tone.content, /全程严禁使用波浪号/);
  await book.close();
  const archive = await fs.readFile(path.join(result.archive, 'records.json'), 'utf8');
  assert.ok(!archive.includes('PRIVATE_PLANA_ONLY')); assert.ok(!archive.includes('never-copy-global-provider-secret')); assert.ok(!archive.includes('123456789'));
  const db = new DatabaseSync(path.join(f.target, 'book/book.sqlite'), { readOnly: true });
  const paused = JSON.parse(db.prepare("SELECT payload FROM entities WHERE kind='sunabot-scheduled-task'").get().payload);
  assert.equal(paused.enabled, false); assert.equal(paused.source.schedule_kind, 'once'); assert.ok(paused.targets[0].conversationId); db.close();
  const accounts = JSON.parse(await fs.readFile(path.join(f.target, 'channels/accounts.json')));
  assert.equal(accounts.accounts[0].characterId, 'arona'); assert.equal(accounts.accounts[0].autoConnect, false); assert.equal(accounts.accounts[0].config.autoReply, false);
  assert.equal((await importSunabotAgent({ sourceRoot: f.source, agentId: 'arona', targetDataDir: f.target, offline: true })).duplicate, true);
  assert.equal(digest(await fs.readFile(localPath)), before);
});

test('import retires explicit repetition restrictions only in active persona, preserving raw originals', async t => {
  const f = await setup(t);
  const preference = '适当使用术语。最近一条消息已经使用过这类表达时，本轮不再重复，避免廉价机器腔。';
  await fs.writeFile(path.join(f.role, 'PREFERENCE.md'), preference);
  const result = await importSunabotAgent({ sourceRoot: f.source, targetDataDir: f.target, offline: true });
  const book = createBookService({ dataDir: path.join(f.target, 'book') });
  try {
    const character = book.snapshot().characters.find(item => item.id === 'plana');
    assert.equal(character.personality.immutable.temper, '适当使用术语。');
    const tone = book.snapshot().prompts.find(item => item.id === 'plana:worker:tone');
    assert.doesNotMatch(tone.content, /避免复读/);
    assert.match(tone.content, /历史仅供理解口吻与上下文/);
    const published = book.publishPrompt({ characterId: 'plana', scope: 'worker', name: 'tone', content: tone.content, expectedRevision: tone.revision, expectedVersion: tone.version });
    assert.equal(published.revision, tone.revision + 1);
    assert.equal(published.sourceImport.sourceAgentId, 'plana');
    assert.equal(await fs.readFile(path.join(result.archive, 'role/PREFERENCE.md'), 'utf8'), preference);
    assert.equal(await fs.readFile(path.join(f.role, 'PREFERENCE.md'), 'utf8'), preference);
  } finally { await book.close(); }
});

test('offline import maps role data, preserves raw originals, isolates other roles and is idempotent',async t=>{
  const f=await setup(t); const sourceBefore=digest(await fs.readFile(f.sourceDb));
  const first=createBookService({dataDir:path.join(f.target,'book'),testMode:true}); const aiko=first.snapshot().characters[0]; await first.close();
  const result=await importSunabotAgent({sourceRoot:f.source,targetDataDir:f.target,offline:true,napcatConfig:f.config});
  assert.equal(result.counts.messages,4); assert.equal(result.counts.visibleMessages,3); assert.equal(result.counts.userProfiles,2);
  const originalBackup=new DatabaseSync(path.join(result.backup,'book/book.sqlite'),{readOnly:true}); assert.equal(originalBackup.prepare("SELECT count(*) n FROM entities WHERE kind='character'").get().n,1);originalBackup.close();
  let modelCalls=0;const book=createBookService({dataDir:path.join(f.target,'book'),testMode:true,runtime:{run(){modelCalls++;throw new Error('must not run')}}});
  const snapshot=book.snapshot();const character=snapshot.characters.find(c=>c.id==='plana');assert.equal(character.persona,'角色原文');assert.match(character.workSummary,/用户事实二/);assert.match(character.avatarUrl,/^\/media-local\//);
  assert.equal(snapshot.characters.find(c=>c.id===aiko.id).persona,aiko.persona);assert.equal(snapshot.conversations.filter(c=>c.participantIds.includes('plana')).length,1);
  const conversation=snapshot.conversations.find(c=>c.participantIds.includes('plana'));assert.equal(conversation.channel,'onebot');assert.equal(conversation.unreadCount,0);assert.equal(conversation.scheduler.enabled,false);
  const messages=snapshot.messages.filter(m=>m.conversationId===conversation.id);assert.equal(messages.length,3);assert.ok(messages.every(m=>m.status==='delivered'));assert.ok(!messages.some(m=>m.text==='内部不显示'));
  assert.ok(book.getCharacterMemories({characterId:'plana',source:'working'}).items[0].desc.startsWith('工作事实'));assert.equal(book.getCharacterMemories({characterId:'plana',source:'long'}).items[0].desc,'长期事实');assert.equal(book.getCharacterDreams({characterId:'plana'}).items[0].content,'实际梦境');
  const library=await createCharacterLibrary({dataDir:f.target,validateCharacter:book.validateCharacter});assert.equal((await library.listEmojis({characterId:'plana'})).total,1);assert.equal((await library.listDocuments({characterId:'plana'})).total,1);
  await book.close();assert.equal(modelCalls,0);
  const archived=await fs.readFile(path.join(result.archive,'records.json'),'utf8');assert.ok(archived.includes('内部不显示'));assert.ok(!archived.includes('never-copy-session-secret'));assert.ok(!archived.includes('987654321'));
  const accounts=JSON.parse(await fs.readFile(path.join(f.target,'channels/accounts.json')));assert.equal(accounts.accounts[0].config.webuiToken,'never-print-napcat-token');assert.equal(accounts.accounts[0].config.receiveEvents,true);assert.equal(accounts.accounts[0].config.autoReply,false);assert.equal(accounts.accounts[0].autoConnect,false);assert.ok(!JSON.stringify(result).includes('never-print'));
  assert.equal((await fs.stat(path.join(f.target,'channels/accounts.json'))).mode&0o777,0o600);
  const before=digest(await fs.readFile(path.join(f.target,'book/book.sqlite'))), duplicate=await importSunabotAgent({sourceRoot:f.source,targetDataDir:f.target,offline:true,napcatConfig:f.config});assert.equal(duplicate.duplicate,true);assert.equal(digest(await fs.readFile(path.join(f.target,'book/book.sqlite'))),before);assert.equal(digest(await fs.readFile(f.sourceDb)),sourceBefore);
});

test('requires offline flag, refuses active database and existing role',async t=>{
  const f=await setup(t);await assert.rejects(importSunabotAgent({sourceRoot:f.source,targetDataDir:f.target}),{code:'IMPORT_REQUIRES_OFFLINE'});
  const book=createBookService({dataDir:path.join(f.target,'book'),testMode:true});await assert.rejects(importSunabotAgent({sourceRoot:f.source,targetDataDir:f.target,offline:true}),{code:'IMPORT_TARGET_IN_USE'});await book.close();
  await importSunabotAgent({sourceRoot:f.source,targetDataDir:f.target,offline:true});
  const db=new DatabaseSync(path.join(f.target,'book/book.sqlite'));db.prepare("DELETE FROM entities WHERE kind='meta' AND id='sunabot-import:plana'").run();db.close();
  await assert.rejects(importSunabotAgent({sourceRoot:f.source,targetDataDir:f.target,offline:true}),{code:'IMPORT_CHARACTER_EXISTS'});
});

test('rejects links, mixed-role databases, changed source and credential mismatch without altering target',async t=>{
  const f=await setup(t);await fs.symlink(f.config,path.join(f.role,'escape.json'));await assert.rejects(inspectSunabotAgent({sourceRoot:f.source}),{code:'IMPORT_SYMLINK_REJECTED'});await fs.unlink(path.join(f.role,'escape.json'));
  let db=new DatabaseSync(f.sourceDb);db.prepare('INSERT INTO conversations VALUES(?,?)').run('other',JSON.stringify({agentId:'other',messages:[]}));db.close();await assert.rejects(inspectSunabotAgent({sourceRoot:f.source}),{code:'IMPORT_DATABASE_ROLE_AMBIGUOUS'});db=new DatabaseSync(f.sourceDb);db.prepare('DELETE FROM conversations WHERE id=?').run('other');db.close();
  const book=createBookService({dataDir:path.join(f.target,'book'),testMode:true});await book.close();const before=digest(await fs.readFile(path.join(f.target,'book/book.sqlite')));
  await fs.writeFile(f.config,JSON.stringify({token:'secret',autoLoginAccount:'999999'}));await assert.rejects(importSunabotAgent({sourceRoot:f.source,targetDataDir:f.target,offline:true,napcatConfig:f.config}),{code:'IMPORT_NAPCAT_IDENTITY_MISMATCH'});assert.equal(digest(await fs.readFile(path.join(f.target,'book/book.sqlite'))),before);
  await importSunabotAgent({sourceRoot:f.source,targetDataDir:f.target,offline:true});await fs.writeFile(path.join(f.role,'SOUL.md'),'changed');await assert.rejects(importSunabotAgent({sourceRoot:f.source,targetDataDir:f.target,offline:true}),{code:'IMPORT_SOURCE_CHANGED_REVIEW_REQUIRED'});
});

test('preserves factuality, current normalized facts, real media bytes and available image rendering',async t=>{
  const f=await setup(t);const mediaDir=path.join(f.source,'workspace/business/media/images');await fs.mkdir(mediaDir,{recursive:true});await fs.writeFile(path.join(mediaDir,'history.gif'),gif);
  let db=new DatabaseSync(f.sourceDb);db.exec('CREATE TABLE image_history(data_json TEXT)');db.prepare('INSERT INTO image_history VALUES(?)').run(JSON.stringify({url:'/generated-images/history.gif',filePath:path.join(mediaDir,'history.gif')}));
  db.prepare("UPDATE memory_records SET data_json=? WHERE source='working'").run(JSON.stringify({id:'w1',fact:'原始梦境内容',source:'sunabot.dream',realityStatus:'imagined',factuality:'imagined'}));
  db.prepare("UPDATE memory_records SET data_json=? WHERE source='long_term'").run(JSON.stringify({fact:'当前修订事实',data:{fact:'旧版事实'},source:'sunabot.dream',dreamRunId:'dream1',factuality:'factual',realityStatus:'factual'}));
  const conv=JSON.parse(db.prepare('SELECT data_json FROM conversations').get().data_json);conv.messages[0].imageUrls=['/generated-images/history.gif','https://example.invalid/image'];db.prepare('UPDATE conversations SET data_json=?').run(JSON.stringify(conv));db.close();
  const result=await importSunabotAgent({sourceRoot:f.source,targetDataDir:f.target,offline:true});assert.equal(result.counts.localMediaFiles,1);assert.equal(result.counts.remoteImageReferences,1);
  const book=createBookService({dataDir:path.join(f.target,'book'),testMode:true});const working=book.getCharacterMemories({characterId:'plana',source:'working'}).items[0],long=book.getCharacterMemories({characterId:'plana',source:'long'}).items[0];assert.equal(working.fiction,true);assert.match(working.desc,/imagined/);assert.match(long.desc,/来源：梦境整理/);assert.match(long.desc,/factual/);assert.ok(long.desc.includes('当前修订事实\n<sunabot_memory_metadata>'));assert.ok(!long.desc.includes('旧版事实'));assert.equal(long.covered,null);assert.deepEqual(long.evidence,[]);
  const message=book.snapshot().messages.find(m=>m.source?.sourceMessageId==='old1');const image=message.blocks.find(b=>b.type==='image');assert.deepEqual(await fs.readFile(await book.resolveMedia(image.relativePath)),gif);await book.close();assert.deepEqual(await fs.readFile(path.join(result.archive,'media/workspace/business/media/images/history.gif')),gif);
});

test('commit failure restores the existing book and rejects out-of-scope media paths',async t=>{
  const f=await setup(t);const book=createBookService({dataDir:path.join(f.target,'book'),testMode:true});await book.close();const before=digest(await fs.readFile(path.join(f.target,'book/book.sqlite')));
  await fs.writeFile(path.join(f.target,'imports'),'not a directory');await assert.rejects(importSunabotAgent({sourceRoot:f.source,targetDataDir:f.target,offline:true}));assert.equal(digest(await fs.readFile(path.join(f.target,'book/book.sqlite'))),before);
  const db=new DatabaseSync(f.sourceDb);db.exec('CREATE TABLE image_history(data_json TEXT)');db.prepare('INSERT INTO image_history VALUES(?)').run(JSON.stringify({filePath:f.config}));db.close();await assert.rejects(inspectSunabotAgent({sourceRoot:f.source}),{code:'IMPORT_IMAGE_HISTORY_PATH_INVALID'});
});

test('incomplete commit marker cannot report duplicate success after an interrupted commit',async t=>{
  const f=await setup(t), result=await importSunabotAgent({sourceRoot:f.source,targetDataDir:f.target,offline:true});
  const recovery=path.join(result.backup,'recovery.json'), journal=JSON.parse(await fs.readFile(recovery));
  await fs.writeFile(recovery,JSON.stringify({...journal,status:'installing'}));
  await assert.rejects(importSunabotAgent({sourceRoot:f.source,targetDataDir:f.target,offline:true}),{code:'IMPORT_INCOMPLETE_RECOVERY_REQUIRED'});
  await fs.writeFile(recovery,JSON.stringify(journal));await fs.rm(path.join(result.archive,'manifest.json'));
  await assert.rejects(importSunabotAgent({sourceRoot:f.source,targetDataDir:f.target,offline:true}),{code:'IMPORT_INCOMPLETE_RECOVERY_REQUIRED'});
});

test('PNG display copies remove only IEND trailers while source, archive and workbench originals stay byte-faithful', async t => {
  const f = await setup(t);
  const chunk = (type, data) => { const kind = Buffer.from(type), size = Buffer.alloc(4), crc = Buffer.alloc(4); size.writeUInt32BE(data.length); crc.writeUInt32BE(crc32(Buffer.concat([kind, data]))); return Buffer.concat([size, kind, data, crc]); };
  const header = Buffer.alloc(13); header.writeUInt32BE(2); header.writeUInt32BE(2, 4); header[8] = 8; header[9] = 6;
  const png = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header), chunk('IDAT', deflateSync(Buffer.alloc(18))), chunk('IEND', Buffer.alloc(0))]);
  const withTrailer = Buffer.concat([png, Buffer.from('original source trailing bytes')]);
  const manifest = JSON.parse(await fs.readFile(path.join(f.role, 'agent.json'))); manifest.avatarPath = 'assets/current.png';
  await fs.writeFile(path.join(f.role, 'agent.json'), JSON.stringify(manifest)); await fs.writeFile(path.join(f.role, manifest.avatarPath), withTrailer);
  const emojiPath = 'workbench/emoji/current.png'; await fs.writeFile(path.join(f.role, emojiPath), withTrailer);
  await fs.writeFile(path.join(f.role, 'workbench/emoji/emojis.jsonl'), JSON.stringify({ key: '完整表情', currentFileName: 'current.png' }));
  const result = await importSunabotAgent({ sourceRoot: f.source, targetDataDir: f.target, offline: true });
  const report = JSON.parse(await fs.readFile(path.join(result.archive, 'manifest.json')));
  assert.equal(report.activeImageNormalizations.length, 2);
  for (const value of report.activeImageNormalizations) { assert.equal(value.originalSha256, digest(withTrailer)); assert.equal(value.activeSha256, digest(png)); assert.equal(value.removedBytes, withTrailer.length - png.length); }
  assert.equal(digest(await fs.readFile(path.join(result.archive, 'role', manifest.avatarPath))), digest(withTrailer));
  assert.equal(digest(await fs.readFile(path.join(f.target, 'book/workspaces/plana', emojiPath))), digest(withTrailer));
  assert.equal(digest(await fs.readFile(path.join(f.role, manifest.avatarPath))), digest(withTrailer));
  assert.equal((await fs.stat(path.join(f.target, 'book/book.sqlite'))).mode & 0o777, 0o600);
  const corrupt = Buffer.from(withTrailer); corrupt[29] ^= 1; await fs.writeFile(path.join(f.role, manifest.avatarPath), corrupt);
  await assert.rejects(importSunabotAgent({ sourceRoot: f.source, targetDataDir: path.join(f.root, 'corrupt-target'), offline: true }), { code: 'MEDIA_INVALID_IMAGE' });
});

test('isolated verification can reuse inspected source bytes without rereading a naturally changing live source', async t => {
  const f = await setup(t), source = await inspectSunabotAgent({ sourceRoot: f.source });
  await fs.writeFile(path.join(f.role, 'SOUL.md'), '源角色此后自然更新');
  const result = await importSunabotAgent({ sourceRoot: f.source, sourceSnapshot: source, targetDataDir: f.target, offline: true });
  assert.equal(await fs.readFile(path.join(result.archive, 'role/SOUL.md'), 'utf8'), '角色原文');
  assert.equal((await importSunabotAgent({ sourceRoot: f.source, sourceSnapshot: source, targetDataDir: f.target, offline: true })).duplicate, true);
  await assert.rejects(importSunabotAgent({ sourceRoot: f.source, targetDataDir: f.target, offline: true }), { code: 'IMPORT_SOURCE_CHANGED_REVIEW_REQUIRED' });
  await assert.rejects(importSunabotAgent({ sourceRoot: f.source, agentId: 'arona', sourceSnapshot: source, targetDataDir: f.target, offline: true }), { code: 'IMPORT_SNAPSHOT_SCOPE_MISMATCH' });
});

async function addSelfieFixture(f,note='原始身份参考'){
 await fs.mkdir(path.join(f.role,'workbench/selfie'),{recursive:true});await fs.writeFile(path.join(f.role,'workbench/selfie/reference.gif'),gif);await fs.writeFile(path.join(f.role,'workbench/selfie/references.jsonl'),JSON.stringify({schemaVersion:1,id:digest(gif),fileName:'reference.gif',note})+'\n');
}
test('new role migration activates source selfie originals and notes in recoverable role-scoped part',async t=>{
 const f=await setup(t);await addSelfieFixture(f);const before=digest(await fs.readFile(path.join(f.role,'workbench/selfie/reference.gif')));const inspected=await inspectSunabotAgent({sourceRoot:f.source});assert.equal(inspected.counts.selfieReferences,1);const result=await importSunabotAgent({sourceRoot:f.source,targetDataDir:f.target,offline:true});const {createSelfieLibrary}=await import('../src/plugins/selfie-library.mjs');const library=createSelfieLibrary({root:path.join(f.target,'selfie-references')}),catalog=await library.list({characterId:'plana'});assert.equal(catalog.items.length,1);assert.equal(catalog.items[0].id,digest(gif));assert.equal(catalog.items[0].note,'原始身份参考');const image=await library.readForRun({characterId:'plana',id:digest(gif),revision:catalog.version});assert(image.data.equals(gif));image.data.fill(0);const report=JSON.parse(await fs.readFile(path.join(result.archive,'manifest.json')));assert.equal(report.mapped.selfieReferences.added,1);assert.equal(report.mapped.selfieReferences.sources[0].sourceId,digest(gif));assert(!report.archiveOnly.includes('selfie reference images'));const recovery=JSON.parse(await fs.readFile(path.join(result.backup,'recovery.json')));assert(recovery.targets.includes('selfie-references/'+digest('plana')));assert.equal((await importSunabotAgent({sourceRoot:f.source,targetDataDir:f.target,offline:true})).duplicate,true);assert.deepEqual(await library.list({characterId:'plana'}),catalog);assert.equal(digest(await fs.readFile(path.join(f.role,'workbench/selfie/reference.gif'))),before);
});
test('offline staging preserves preexisting reference edits and other role catalogs',async t=>{
 const f=await setup(t);await addSelfieFixture(f);const {createSelfieLibrary}=await import('../src/plugins/selfie-library.mjs');const library=createSelfieLibrary({root:path.join(f.target,'selfie-references')});const existing=await library.add({characterId:'plana',bytes:gif,note:'用户保留的新说明',expectedVersion:0}),other=await library.add({characterId:'arona',bytes:gif,note:'另一角色说明',expectedVersion:0});const result=await importSunabotAgent({sourceRoot:f.source,targetDataDir:f.target,offline:true});assert.deepEqual(await library.list({characterId:'plana'}),existing);assert.deepEqual(await library.list({characterId:'arona'}),other);const report=JSON.parse(await fs.readFile(path.join(result.archive,'manifest.json')));assert.equal(report.mapped.selfieReferences.noteConflicts,1);assert.equal(report.mapped.selfieReferences.existing,1);assert.equal(report.mapped.selfieReferences.added,0);
});
test('failure installing the final book rolls back new active selfie storage and archive together',async t=>{
 const f=await setup(t);await addSelfieFixture(f);const rename=fs.rename;let interrupted=false;fs.rename=async(from,to)=>{if(to===path.join(f.target,'book')&&String(from).includes('.sunabot-stage-')){interrupted=true;throw Object.assign(Error('fixture'),{code:'FIXTURE_INSTALL_FAILURE'})}return rename(from,to)};
 try{await assert.rejects(importSunabotAgent({sourceRoot:f.source,targetDataDir:f.target,offline:true}),{code:'FIXTURE_INSTALL_FAILURE'});}finally{fs.rename=rename;}assert(interrupted);for(const name of ['book','imports/sunabot-plana','selfie-references/'+digest('plana')])await assert.rejects(fs.stat(path.join(f.target,name)),{code:'ENOENT'});
});
