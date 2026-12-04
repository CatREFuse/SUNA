import path from 'node:path';
import {fileURLToPath} from 'node:url';

const preload=fileURLToPath(new URL('./image-preview-preload.cjs',import.meta.url));
const validId=id=>typeof id==='string'&&/^[a-f0-9-]{36}$/.test(id);
function descriptor(input,rendererUrl){
  const origin=new URL(rendererUrl).origin;
  const url=new URL(input.src,origin);
  const blob=url.protocol==='blob:'&&url.origin===origin&&url.href.startsWith('blob:'+origin+'/');
  const local=url.origin===origin&&!url.search&&!url.hash&&/^\/media-local\/[a-f0-9]{64}\.(png|jpg|webp|gif)$/.test(url.pathname);
  if(url.username||url.password||!(blob||local))throw Error('图片地址无效');
  const result={src:url.href};
  for(const field of ['alt','details','sourceLabel','filename']){
    if(typeof input[field]==='string')result[field]=input[field].slice(0,1024);
  }
  if(result.filename)result.filename=path.basename(result.filename).replace(/[\\/:\x00-\x1f]/g,'_');
  return result;
}
export function installImagePreview({BrowserWindow,ipcMain,screen,applicationFrame,rendererUrl}){
  const views=new Map(),requests=new Map();
  function current(event){
    const record=views.get(event.sender);
    if(!record||event.senderFrame!==event.sender.mainFrame||event.senderFrame.url!==record.url)throw Error('图片窗口无效');
    return record;
  }
  ipcMain.handle('sandbook:image-preview-info',event=>current(event).data);
  ipcMain.handle('sandbook:image-preview-size',(event,width,height)=>{
    const record=current(event);
    if(record.sized||![width,height].every(v=>Number.isSafeInteger(v)&&v>0))return;
    record.sized=true;
    const window=record.window,bounds=window.getBounds(),content=window.getContentBounds();
    const area=screen.getDisplayMatching(record.owner.getBounds()).workArea;
    const frameWidth=bounds.width-content.width,frameHeight=bounds.height-content.height;
    const controls=record.data.details?76:46;
    const scale=Math.min(1,(area.width-32-frameWidth)/width,(area.height-32-frameHeight-controls)/height);
    const w=Math.min(area.width,Math.max(350,Math.round(width*scale)+frameWidth));
    const h=Math.min(area.height,Math.max(240,Math.round(height*scale)+controls+frameHeight));
    window.setBounds({x:Math.round(area.x+(area.width-w)/2),y:Math.round(area.y+(area.height-h)/2),width:w,height:h});
  });
  ipcMain.handle('sandbook:image-preview-finish',(event,action)=>{
    const record=current(event);
    if(action==='source'&&record.data.sourceLabel){record.outcome='source';record.owner.show();record.owner.focus();}
    record.window.close();
  });
  ipcMain.handle('sandbook:image-preview-dismiss',(event,id)=>{
    const owner=applicationFrame(event);
    requests.get(owner.webContents.id+':'+id)?.close();
  });
  ipcMain.handle('sandbook:image-preview-open',(event,input)=>{
    const owner=applicationFrame(event);
    if(!validId(input?.id))throw Error('图片预览请求无效');
    const base=rendererUrl(),data=descriptor(input,base),key=owner.webContents.id+':'+input.id;
    if(requests.has(key))throw Error('图片已打开');
    const url=new URL(base);url.search='?window=image-preview';url.hash='';
    const window=new BrowserWindow({title:'图片预览',width:800,height:720,minWidth:350,minHeight:240,show:false,
      backgroundColor:'#101010',autoHideMenuBar:true,
      webPreferences:{preload,contextIsolation:true,sandbox:true,nodeIntegration:false,webSecurity:true,session:owner.webContents.session}});
    const contents=window.webContents,record={window,owner,url:url.href,data,outcome:'close'};
    views.set(contents,record);requests.set(key,window);
    contents.setWindowOpenHandler(()=>({action:'deny'}));
    for(const name of ['will-navigate','will-redirect','will-attach-webview'])contents.on(name,event=>event.preventDefault());
    const dispose=()=>{if(!window.isDestroyed())window.destroy();};
    const navigating=(_event,_url,inPlace,mainFrame)=>{if(mainFrame&&!inPlace)dispose();};
    owner.webContents.once('destroyed',dispose);owner.webContents.on('did-start-navigation',navigating);
    return new Promise((resolve,reject)=>{
      window.once('closed',()=>{views.delete(contents);requests.delete(key);owner.webContents.removeListener('destroyed',dispose);owner.webContents.removeListener('did-start-navigation',navigating);resolve(record.outcome);});
      window.loadURL(url.href).then(()=>{if(!window.isDestroyed()){window.show();window.focus();}},()=>{reject(Error('图片预览窗口加载失败'));dispose();});
    });
  });
}
