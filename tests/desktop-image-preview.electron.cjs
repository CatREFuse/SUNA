// Isolated Electron, real preload and Vue viewer, ephemeral Vite + local fixture image.
const {app,BrowserWindow,ipcMain,screen}=require('electron');
const fs=require('node:fs/promises'),os=require('node:os'),path=require('node:path'),assert=require('node:assert/strict');
const {setTimeout:sleep}=require('node:timers/promises');
async function until(check){const end=Date.now()+25000;while(Date.now()<end){const value=await check();if(value)return value;await sleep(40);}throw Error('Timed out waiting for viewer');}
(async()=>{
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'suna-image-window-'));app.setPath('userData',dir);
 const {createServer}=await import('vite'),{default:vue}=await import('@vitejs/plugin-vue');
 const {installImagePreview}=await import('../desktop/image-preview.mjs'),{requireApplicationFrame}=await import('../desktop/management-target.mjs');
 const example='/mockup/avatars/aiko.jpg';
 const fixture=`<html><body><div id="app"></div><script type="module">
 import {createApp,h,ref} from 'vue';
 import Open from '/src/ui/components/OpenImageViewer.vue';
 const expanded=ref(false),clicks=ref(0);
 createApp({setup:()=>()=>h('main',[h('button',{id:'launch',onClick:()=>expanded.value=true},'查看图片'),h('button',{id:'action',onClick:()=>clicks.value++},String(clicks.value)),expanded.value?h(Open,{src:'${example}',alt:'样例',filename:'aiko.jpg',sourceLabel:'定位消息',onSource:()=>{document.body.dataset.source='yes';expanded.value=false},onClose:()=>expanded.value=false}):null])}).mount('#app')
 </script></body></html>`;
 let server,owner;
 try{
  await app.whenReady();
  server=await createServer({configFile:false,root:process.cwd(),cacheDir:path.join(dir,'vite'),logLevel:'error',optimizeDeps:{entries:['index.html']},plugins:[vue()],server:{host:'127.0.0.1',port:0,hmr:false}});
  await server.listen();const base='http://127.0.0.1:'+server.httpServer.address().port+'/';
  const entry=async(req,res,next)=>{if(req.url==='/'){res.setHeader('content-type','text/html');res.end(await server.transformIndexHtml('/',fixture));}else next();};
  server.middlewares.stack.unshift({route:'',handle:entry});
  owner=new BrowserWindow({show:true,width:500,height:360,webPreferences:{sandbox:true,contextIsolation:true,nodeIntegration:false,preload:path.resolve('desktop/preload.cjs')}});
  installImagePreview({BrowserWindow,ipcMain,screen,applicationFrame:e=>requireApplicationFrame(e,[owner],base),rendererUrl:()=>base});
  await owner.loadURL(base);const exec=(w,code)=>w.webContents.executeJavaScript(code);
  await until(()=>exec(owner,"!!document.querySelector('#launch')"));await exec(owner,"document.querySelector('#launch').click()");
  const view=await until(()=>BrowserWindow.getAllWindows().find(w=>w!==owner));
  await until(()=>exec(view,"!!document.querySelector('.viewer-plane img')?.naturalWidth"));
  assert.equal(view.isModal(),false);assert.equal(view.getParentWindow(),null);
  assert.equal(await exec(view,"typeof window.sandbook"),'undefined');assert.equal(await exec(owner,"document.querySelector('dialog[open]')"),null);
  await exec(owner,"document.querySelector('#action').click()");assert.equal(await exec(owner,"document.querySelector('#action').textContent"),'1');
  const before=await exec(view,"document.querySelector('output').textContent");
  await exec(view,"document.querySelector('[aria-label=放大]').click()");await until(()=>exec(view,"document.querySelector('output').textContent!=='"+before+"'"));
  await exec(view,"document.querySelector('[aria-label=顺时针旋转]').click()");await until(()=>exec(view,"document.querySelector('img').style.transform.includes('90deg')"));
  assert.equal(await exec(view,"document.querySelector('a[download]').download"),'aiko.jpg');
  const destination=path.join(dir,'download.jpg');
  const download=new Promise(resolve=>view.webContents.session.once('will-download',(_e,item,wc)=>{assert.equal(wc,view.webContents);item.setSavePath(destination);item.once('done',(_e,state)=>resolve(state));}));
  await exec(view,"document.querySelector('a[download]').click()");
  assert.equal(await download,'completed');assert.deepEqual(await fs.readFile(destination),await fs.readFile('public'+example));
  await exec(view,"for(let i=0;i<3;i++)document.querySelector('[aria-label=顺时针旋转]').click();document.querySelector('[aria-label=适应窗口]').click()");
  view.setContentSize(520,380);await until(()=>exec(view,"innerWidth===520 && document.querySelector('footer').getBoundingClientRect().bottom===innerHeight"));
  if(process.env.SUNA_IMAGE_PREVIEW_CAPTURE)await fs.writeFile(process.env.SUNA_IMAGE_PREVIEW_CAPTURE,(await view.webContents.capturePage()).toPNG());
  await exec(view,"[...document.querySelectorAll('button')].find(b=>b.textContent==='定位消息').click()");
  await until(()=>view.isDestroyed());await until(()=>exec(owner,"document.body.dataset.source==='yes'"));
  await assert.rejects(exec(owner,`window.sandbook.openImagePreview({id:crypto.randomUUID(),src:'file:///etc/passwd'})`));
  const web=new BrowserWindow({show:false,webPreferences:{sandbox:true,contextIsolation:true,nodeIntegration:false}});
  await web.loadURL(base);await until(()=>exec(web,"!!document.querySelector('#launch')"));
  await exec(web,"document.querySelector('#launch').click()");await until(()=>exec(web,"!!document.querySelector('dialog[open] img')?.naturalWidth"));
  assert.equal(BrowserWindow.getAllWindows().length,2);web.destroy();
  console.log('PASS independent BrowserWindow, restricted preload, nonmodal source interaction, zoom, rotation, download link, resize, source action, blocked file URL');
 }catch(error){console.error(error.message);process.exitCode=1;}
 finally{for(const w of BrowserWindow.getAllWindows())w.destroy();await server?.close();await fs.rm(dir,{recursive:true,force:true});app.exit(process.exitCode??0);}
})().catch(error=>{console.error(error.message);app.exit(1)});
