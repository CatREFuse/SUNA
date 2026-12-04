// On macOS programmatic show/hide can omit both the DOM and native visibility events.
export function sendWindowVisibility(window) {
  if(!window.isDestroyed()&&!window.webContents.isDestroyed()&&!window.webContents.isCrashed?.()){
    window.webContents.send('sandbook:window-visibility',window.isVisible()&&!window.isMinimized());
  }
}
export function setWindowVisible(window,visible) {
  if(visible)window.show();
  else window.hide();
  sendWindowVisibility(window);
}
export function observeWindowVisibility(window) {
  const changed=()=>sendWindowVisibility(window);
  for(const event of ['show','hide','minimize','restore'])window.on(event,changed);
  window.webContents.on('did-finish-load',changed);
}
