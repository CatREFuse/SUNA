import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import sharp from 'sharp';
import {createBookServer} from '../src/server.mjs';
import {createBookService} from '../src/core/book-service.mjs';
import {createWorkbenchMedia} from '../src/core/workbench-media.mjs';
import {normalizeAlbumQuery, projectRoleAlbum} from '../src/core/role-album.mjs';

const media = letter => '/media-local/' + letter.repeat(64) + '.png';
const image = url => ({type:'image', url});
const time = minute => `2026-11-11T08:${String(minute).padStart(2,'0')}:00.000Z`;
const delivered = ({id, conversationId = 'welcome', sequence, minute = sequence, ...fields}) => ({
  id, conversationId, sequence, createdAt:time(minute), status:'delivered', role:'user',
  sender:{type:'human', id:'fixture-user'}, text:'private fixture text', ...fields
});
const runtime = {async health(){return {ok:true, status:'running'};}, async close(){}, async stop(){}};
const storage = async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'suna-role-album-fixture-'));
  t.after(() => rm(directory, {recursive:true, force:true}));
  return directory;
};
function insert(dataDir, rows) {
  const db = new DatabaseSync(path.join(dataDir, 'book.sqlite'));
  try {
    const statement = db.prepare('INSERT INTO messages(id,conversation_id,sequence,payload) VALUES(?,?,?,?)');
    for (const message of rows) {
      statement.run(message.id, message.conversationId, message.sequence, JSON.stringify(message));
    }
  } finally { db.close(); }
}
function roleAlbums(book, overrides = {}) {
  return (input, adapters) => book.getRoleAlbum({conversationId:'welcome', characterId:'aiko', ...input},
    {...overrides, ...adapters});
}
function channelConversation(book, accountId, kind = 'direct') {
  return book.createConversation({kind, participantIds:['aiko'], channel:'onebot',
    channelTarget:{platform:'qq', accountId, kind:kind === 'direct' ? 'private' : 'group', targetId:accountId, externalTargetId:accountId}});
}

test('the real HTTP route combines persisted image messages, attachment-only history, and indexed Book moments', async t => {
  const projectRoot = await storage(t);
  const dataDir = path.join(projectRoot, 'data');
  const app = await createBookServer({projectRoot, dataDir, port:0, runtime});
  t.after(() => app.close());
  const book = app.book;
  const bookData = path.join(dataDir, 'book');
  const other = book.createCharacter({name:'Other fixture role'});
  const foreign = book.createConversation({participantIds:[other.id]});
  const shared = book.createConversation({kind:'group', participantIds:['aiko', other.id]});
  const store = createWorkbenchMedia({workspace:projectRoot, mediaDir:path.join(bookData, 'attachments')});
  const png = await sharp({create:{width:2,height:2,channels:3,background:'#6a39d7'}}).png().toBuffer();
  const stored = await store.persistBytes(png);
  insert(bookData, [
    delivered({id:'inbound', sequence:5, blocks:[image(stored.url), image(stored.url), image('https://example.test/remote.png')]}),
    delivered({id:'outbound', conversationId:shared.id, sequence:1, minute:4,
      sender:{type:'character', id:other.id}, blocks:[image(media('b'))]}),
    delivered({id:'legacy-attachment', sequence:3, attachments:[
      {id:'att-fixture', kind:'image', conversationId:'welcome', url:media('c')},
      {id:'foreign-attachment', kind:'image', conversationId:foreign.id, url:media('f')},
      {id:'other-file', kind:'file', conversationId:'welcome', url:media('e')}
    ]}),
    delivered({id:'not-sent', sequence:6, status:'sending', blocks:[image(media('d'))]}),
    delivered({id:'hidden', sequence:7, hidden:true, blocks:[image(media('d'))]}),
    delivered({id:'internal', sequence:8, source:{internal:true}, blocks:[image(media('d'))]}),
    delivered({id:'deleted', sequence:9, deletedAt:time(9), blocks:[image(media('d'))]}),
    delivered({id:'foreign', conversationId:foreign.id, sequence:1, minute:10, blocks:[image(media('f'))]}),
  ]);
  const posts = [
    {id:'new-post', characterId:'aiko', createdAt:time(8), images:[{url:stored.url}]},
    {id:'foreign-post', characterId:other.id, createdAt:time(9), images:[{url:media('f')}]},
    {id:'old-post', characterId:'aiko', createdAt:time(1), images:[{url:media('a')},
      {url:'//example.test/remote.png'}, {url:media('e')+'?key=secret'}, {url:'/assets-local/../image.png'}]}
  ];
  const database = new DatabaseSync(path.join(bookData,'book.sqlite'));
  try {
    const save = database.prepare("INSERT INTO entities(kind,id,version,payload) VALUES('moment-post',?,1,?)");
    for (const post of posts) save.run(post.id,JSON.stringify(post));
  } finally { database.close(); }

  const endpoint = app.url + '/api/conversations/welcome/album';
  const response = await fetch(endpoint+'?characterId=aiko&limit=2');
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const first = await response.json();
  assert.deepEqual(first.items.map(item => item.source.kind), ['moment', 'conversation']);
  assert.deepEqual(first.items[0].source, {kind:'moment', momentId:'new-post', imageIndex:0});
  assert.equal(first.items[1].source.conversationId, shared.id);
  const second = await (await fetch(endpoint+'?characterId=aiko&limit=2&cursor='+first.nextCursor)).json();
  assert.deepEqual(second.items.map(item => item.url), [media('c'), media('a')]);
  assert.equal(second.items[0].source.attachmentId, 'att-fixture');
  assert.equal(second.nextCursor, null);
  assert.doesNotMatch(JSON.stringify([first,second]), /private fixture|foreign-post|secret|example\.test/);
  const bytes = await fetch(app.url + first.items[0].url);
  assert.equal(bytes.status, 200);
  assert.deepEqual(Buffer.from(await bytes.arrayBuffer()), png);
  const missing = await fetch(app.url + second.items[0].url);
  assert.equal(missing.ok, false);
  assert.equal((await missing.json()).code, 'MEDIA_NOT_FOUND');
  assert.equal((await fetch(endpoint+'?characterId='+other.id)).status, 403);
  assert.equal((await fetch(endpoint+'?characterId=aiko&characterId='+other.id)).status, 400);
  assert.equal((await fetch(endpoint+'?characterId=aiko&limit=101')).status, 400);
  assert.equal((await fetch(app.url+'/api/conversations/'+shared.id+'/album?characterId=aiko&cursor='+first.nextCursor)).status, 400);
  assert.equal((await fetch(endpoint+'?characterId=aiko', {headers:{Origin:'https://example.test'}})).status, 403);
  const hide = key => app.url+'/api/conversations/welcome/messages/'+key;
  const {csrfToken}=await (await fetch(app.url+'/api/bootstrap')).json();
  const deletion={method:'DELETE',headers:{'x-sandbook-csrf':csrfToken}};
  assert.equal((await fetch(hide('inbound'),{method:'DELETE'})).status,403);
  assert.equal((await fetch(hide('inbound'),deletion)).status,200);
  assert.equal((await fetch(hide('legacy-attachment'),deletion)).status,200);
  const refreshed=await (await fetch(endpoint+'?characterId=aiko')).json();
  assert(refreshed.items.some(item=>item.url===stored.url&&item.source.kind==='moment'));
  assert(!refreshed.items.some(item=>item.url===media('c')));

});

test('Channel private scope follows account binding and shared groups require recorded membership', async t => {
  const dataDir = await storage(t);
  const book = createBookService({dataDir, runtime, testMode:true});
  t.after(() => book.close());
  const own = channelConversation(book, 'own');
  const foreign = channelConversation(book, 'foreign');
  const shared = channelConversation(book, 'foreign', 'group');
  const otherRole = book.createCharacter({name:'Fixture stranger'});
  // Record admission for the shared group through the Book path. This is a fixture
  // event with reply dispatch disabled, without a real Channel account.
  await book.ingestChannelEvent({
    conversationId:shared.id, messageId:'fixture-event', text:'fixture',
    sender:{type:'human', id:'fixture-sender', name:'fixture'}, admissionAccountId:'own',
    blocks:[image(media('c'))], dispatch:false
  });
  insert(dataDir, [
    delivered({id:'bound-private', conversationId:own.id, sequence:1, blocks:[image(media('a'))]}),
    delivered({id:'foreign-private', conversationId:foreign.id, sequence:1, blocks:[image(media('b'))]}),
  ]);
  const query = roleAlbums(book, {listChannelAccounts:()=>[
    {accountId:'own', characterId:'aiko', platform:'qq'},
    {accountId:'foreign', characterId:otherRole.id, platform:'qq'}
  ]});
  assert.deepEqual(new Set(query().items.map(item => item.url)), new Set([media('a'),media('c')]));
  assert.throws(() => query({conversationId:foreign.id}), {code:'TARGET_DENIED'});
  assert.throws(() => query({conversationId:own.id}, {listChannelAccounts:()=>[]}), {code:'TARGET_DENIED'});
  assert.equal(query({}, {listChannelAccounts:()=>[]}).items.length, 0);
});

test('deduplicates only by a content address or trusted digest, and rejects repeated upstream cursors', () => {
  const asset = '/assets-local/12345678-1234-1234-1234-123456789abc/image.png';
  const query = normalizeAlbumQuery({conversationId:'welcome', characterId:'aiko', limit:1});
  const data = {messages:[delivered({id:'one', sequence:1, blocks:[image(media('a'))]}), delivered({
    id:'two', sequence:2, minute:1, blocks:[image(media('b'))]
  })], conversationIds:new Set(['welcome'])};
  const listMomentImages = () => ({items:[{postId:'post', characterId:'aiko', createdAt:time(2),
    images:[{url:asset, sha256:'a'.repeat(64)}]}], nextCursor:null});
  const first = projectRoleAlbum(query, {...data,listMomentImages});
  assert.equal(first.items[0].url, asset);
  const after = normalizeAlbumQuery({conversationId:'welcome', characterId:'aiko', limit:1, cursor:first.nextCursor});
  assert.deepEqual(projectRoleAlbum(after, {...data,listMomentImages}).items.map(x => x.url), [media('b')]);
  assert.throws(() => normalizeAlbumQuery({conversationId:'welcome', characterId:'other', cursor:first.nextCursor}), {code:'INVALID_ALBUM_QUERY'});
  assert.throws(() => projectRoleAlbum(query, {...data,listMomentImages:()=>({
    items:listMomentImages().items, nextCursor:'repeated'
  })}), /Invalid published moment image page/);
});

test('index reconciles edits, deletes and rollback, picks authorized same-time winners before the cursor, and resumes pending imports', async t => {
  const dataDir = await storage(t);
  let book = createBookService({dataDir, runtime, testMode:true});
  t.after(() => book.close());
  const channel = channelConversation(book, 'bound');
  const t1 = time(1), t2 = time(2);
  const same = media('c'), other = media('b');
  const legacy = delivered({id:'legacy', sequence:1, attachments:[{id:'old-att', kind:'image', conversationId:'welcome', url:same}]});
  const newest = delivered({id:'channel', conversationId:channel.id,sequence:1,minute:2,blocks:[image(same)]});
  insert(dataDir,[legacy,newest,delivered({id:'same-time',sequence:2,minute:2,blocks:[image(other)]})]);
  const db = new DatabaseSync(path.join(dataDir,'book.sqlite'));
  t.after(()=>db.close());
  const account = {accountId:'bound',platform:'qq',characterId:'aiko'};
  const query = (accounts=[account],cursor=null) => book.getRoleAlbum({conversationId:'welcome',characterId:'aiko',limit:1,cursor},
    {listChannelAccounts:()=>accounts});
  const winner = query();
  assert.equal(winner.items[0].source.messageId,'channel');
  assert.equal(query([account],winner.nextCursor).items[0].source.messageId,'same-time');
  assert.equal(query([]).items[0].source.messageId,'same-time');
  const fallback = query([],query([]).nextCursor);
  assert.equal(fallback.items[0].source.attachmentId,'old-att');assert.equal(fallback.items[0].createdAt,t1);
  const update = db.prepare('UPDATE messages SET payload=? WHERE id=?');
  db.exec('BEGIN');
  update.run(JSON.stringify({...newest,hidden:true}),'channel');db.exec('ROLLBACK');
  assert.deepEqual(query(),winner);
  update.run(JSON.stringify({...newest,status:'deleted'}),'channel');
  assert.equal(query().items[0].url,other);
  db.prepare("DELETE FROM messages WHERE id='same-time'").run();
  assert.equal(query().items[0].source.messageId,'legacy');
  assert.equal(query().nextCursor,null);
  // Legacy writer commits an update while Book is closed; the queue and source update share its transaction.
  await book.close();
  update.run(JSON.stringify({...legacy,createdAt:t2,attachments:[],blocks:[image(media('f'))]}),'legacy');
  book=createBookService({dataDir,runtime,testMode:true});
  assert.equal(query().items[0].url,media('f'));assert.equal(query().nextCursor,null);
  const moment={id:'moment-edit',characterId:'aiko',createdAt:time(3),images:[{url:media('f')}]};
  const savePost=db.prepare("INSERT INTO entities VALUES('moment-post',?,1,?)");
  savePost.run(moment.id,JSON.stringify(moment));
  assert.equal(query().items[0].source.kind,'moment');
  db.prepare("UPDATE entities SET payload=? WHERE kind='moment-post' AND id=?").run(JSON.stringify({...moment,deletedAt:time(4)}),moment.id);
  assert.equal(query().items[0].source.messageId,'legacy');
  db.prepare("DELETE FROM messages WHERE id='legacy'").run();assert.deepEqual(query(),{items:[],nextCursor:null});
});

test('only visible image mutations notify their authorized role; text and unrelated edits preserve the album', async t=>{
  const dataDir=await storage(t);
  const accounts=[{accountId:'bound',platform:'qq',characterId:'aiko'}];
  const book=createBookService({dataDir,runtime,testMode:true,channels:{albumAccounts:()=>accounts}});
  t.after(()=>book.close());
  const channel=channelConversation(book,'bound'),foreign=channelConversation(book,'unbound');
  const events=[];book.subscribe(event=>{if(event.type==='album.changed')events.push(event.characterId);});
  const ingest=(conv,id,blocks)=>book.ingestChannelEvent({conversationId:conv.id,messageId:id,text:'fixture',sender:{id:'test'},blocks,dispatch:false});
  await ingest(channel,'text',[{type:'text',text:'ordinary'}]);
  await ingest(foreign,'foreign',[image(media('f'))]);
  assert.deepEqual(events,[]);
  await ingest(channel,'photo',[image(media('a'))]);assert.deepEqual(events,['aiko']);
  await ingest(channel,'photo',[image(media('a'))]);assert.deepEqual(events,['aiko']);
  const db=new DatabaseSync(path.join(dataDir,'book.sqlite'));t.after(()=>db.close());
  const row=db.prepare('SELECT id,payload FROM messages WHERE conversation_id=? ORDER BY sequence DESC LIMIT 1').get(channel.id);
  const photo=JSON.parse(row.payload), patch=db.prepare('UPDATE messages SET payload=? WHERE id=?');
  patch.run(JSON.stringify({...photo,text:'changed caption'}),row.id);
  book.getRoleAlbum({conversationId:'welcome',characterId:'aiko'});assert.deepEqual(events,['aiko']);
  patch.run(JSON.stringify({...photo,hidden:true}),row.id);
  book.getRoleAlbum({conversationId:'welcome',characterId:'aiko'});assert.deepEqual(events,['aiko','aiko']);
});

test('a repeated image has a single pagination candidate per authorized source scope',async t=>{
  const dataDir=await storage(t),book=createBookService({dataDir,runtime,testMode:true});
  t.after(()=>book.close());
  const db=new DatabaseSync(path.join(dataDir,'book.sqlite'));t.after(()=>db.close());
  const add=db.prepare('INSERT INTO messages VALUES(?,?,?,?)');
  db.exec('BEGIN');
  for(let i=1;i<=1500;i++){
    const row=delivered({id:'repeat-'+i,sequence:i,createdAt:new Date(Date.UTC(2026,0,1)+1000*i).toISOString(),
      blocks:[image(i===1?media('a'):media('b'))]});
    add.run(row.id,'welcome',i,JSON.stringify(row));
  }
  db.exec('COMMIT');
  const query=roleAlbums(book),first=query({limit:1});
  assert.equal(first.items[0].source.messageId,'repeat-1500');
  const last=query({limit:1,cursor:first.nextCursor});assert.equal(last.items[0].source.messageId,'repeat-1');
  assert.equal(last.nextCursor,null);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM album_sources').get().n,1500);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM album_heads').get().n,2);
  db.prepare('DELETE FROM messages WHERE id=?').run('repeat-1500');
  assert.equal(query({limit:1}).items[0].source.messageId,'repeat-1499');
});
