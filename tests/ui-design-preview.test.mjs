import test from 'node:test';
import assert from 'node:assert/strict';
import {access,readFile} from 'node:fs/promises';
import {runInNewContext} from 'node:vm';
import {readPreviewResource} from '../src/ui/preview.ts';

test('design preview reads its own resources with all application traffic blocked',async t=>{
  const fetch=t.mock.method(globalThis,'fetch',()=>{throw new Error('unexpected backend request');});
  const {installPreviewReader,request}=await import('../src/ui/api.ts?preview-test');
  installPreviewReader(readPreviewResource);
  const snapshot=await request('/snapshot');
  assert.deepEqual(snapshot.characters.map(person=>person.id),['aiko','arona','plana']);
  assert.equal((await request('/runtime/status')).status,'stopped');
  assert.deepEqual((await request('/model-providers')).providers,[]);
  assert.deepEqual((await request('/channels')).connections,[]);
  assert.deepEqual((await request('/plugins')).plugins,[]);
  const moments=await request('/characters/aiko/moments?limit=30');
  const album=await request('/conversations/welcome/album?characterId=aiko&limit=40');
  assert.equal(album.items[0].source.momentId,moments.items[0].id);
  for(const image of [...moments.items[0].images,...album.items]){
    assert.match(image.url,/^\/mockup\/avatars\/[a-z]+\.jpg$/);
    await access(new URL('../public'+image.url,import.meta.url));
  }
  assert.equal((await request('/characters/aiko/schedule')).items[0].title,'整理相册');
  assert.equal((await request('/conversations/shared/schedule')).items[0].characterId,'aiko');
  assert.equal((await request('/conversations/welcome/role-skills/aiko')).items[0].name,'图片整理');
  moments.items[0].text='changed';
  assert.notEqual((await request('/characters/aiko/moments')).items[0].text,'changed');
  await assert.rejects(request('/characters/another/moments'),/预览数据不存在/);
  await assert.rejects(request('/conversations/welcome/album?characterId=other'),/预览数据不存在/);
  await assert.rejects(request('/characters/aiko/moments',{text:'x'}),/仅供查看/);
  await assert.rejects(request('/characters/aiko/moments',undefined,'DELETE'),/仅供查看/);
  await assert.rejects(request('/characters/aiko/moments',undefined,'GET',false,AbortSignal.abort()),{name:'AbortError'});
  assert.equal(fetch.mock.callCount(),0);
});

test('a preview document never receives Electron capabilities or native navigation events',async()=>{
  const code=await readFile(new URL('../desktop/preload.cjs',import.meta.url),'utf8');
  const calls=[];
  for(const search of ['?preview','?window=management&preview=']){
    runInNewContext(code,{URLSearchParams,location:{search},require:()=>({
      contextBridge:{exposeInMainWorld(){calls.push('exposed');}},
      ipcRenderer:{on(){calls.push('subscribed');}},
    })});
  }
  assert.deepEqual(calls,[]);
});

test('the normal renderer still reads role activity from its configured API',async t=>{
  const fetch=t.mock.method(globalThis,'fetch',async()=>Response.json({items:[{id:'normal-history'}]}));
  const {request}=await import('../src/ui/api.ts?normal-test');
  assert.equal((await request('/characters/aiko/moments')).items[0].id,'normal-history');
  assert.equal(fetch.mock.calls[0].arguments[0],'/api/characters/aiko/moments');
});
