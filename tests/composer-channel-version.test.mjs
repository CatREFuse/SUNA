import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,readFile,writeFile} from 'node:fs/promises';
import path from 'node:path';
import {tmpdir} from 'node:os';
import {packageChannels} from '../scripts/package-channels.mjs';
import {readZip,createZip} from '../src/channels/archive.mjs';
import {ChannelHost} from '../src/channels/core.mjs';
test('connection exposes instantiated version separately from later installed manifest',async t=>{const dir=await mkdtemp(path.join(tmpdir(),'composer-version-'));t.after(()=>rm(dir,{recursive:true,force:true}));const archives=await packageChannels(path.join(dir,'packages')),source=archives.find(a=>a.id==='suna-napcat')??archives.find(a=>a.path.includes('suna-napcat')),files=readZip(await readFile(source.path)),manifest=JSON.parse(files.get('manifest.json'));const host=new ChannelHost({pluginRoot:path.join(dir,'installed')});await host.init();t.after(()=>host.close());for(const version of ['0.3.8','0.3.9']){files.set('manifest.json',Buffer.from(JSON.stringify({...manifest,version})));const archive=path.join(dir,version+'.zip');await writeFile(archive,createZip(files));await host.importPlugin(archive);await host.createConnection({pluginId:'suna-napcat',accountId:'adapter-'+version.replaceAll('.','-'),config:{transport:'webui-action',webuiUrl:'http://127.0.0.1:6099',webuiToken:'fixture-only'}});}assert.equal(host.listPlugins().find(p=>p.id==='suna-napcat').version,'0.3.9');assert.deepEqual(host.listConnections().map(c=>c.pluginVersion),['0.3.8','0.3.9']);});
