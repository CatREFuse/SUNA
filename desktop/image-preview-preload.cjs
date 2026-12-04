const {contextBridge,ipcRenderer}=require('electron');
contextBridge.exposeInMainWorld('imagePreviewWindow',Object.freeze({
  info:()=>ipcRenderer.invoke('sandbook:image-preview-info'),
  size:(width,height)=>ipcRenderer.invoke('sandbook:image-preview-size',width,height),
  finish:action=>ipcRenderer.invoke('sandbook:image-preview-finish',action)
}));
