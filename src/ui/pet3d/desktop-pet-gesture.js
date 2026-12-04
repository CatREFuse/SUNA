// One pointer owns the gesture until release or cancellation. Use screen
// coordinates because the canvas itself moves with the native window.
const holdMs = 380;
const tapSlop = 8;

export function bindDesktopPetGesture(canvas, { signal, hit, tap, lift, drop, moveWindow, doubleTap }) {
  let press,pendingTap;
  function cancelTap(){if(pendingTap){clearTimeout(pendingTap.timer);pendingTap=undefined;}}
  function activateTap(part,event){
    if(!doubleTap){tap(part);return;}
    if(pendingTap&&Date.now()-pendingTap.at<=400&&Math.hypot(event.screenX-pendingTap.x,event.screenY-pendingTap.y)<=tapSlop){
      cancelTap();doubleTap();return;
    }
    cancelTap();
    const next={at:Date.now(),x:event.screenX,y:event.screenY};
    next.timer=setTimeout(()=>{if(pendingTap===next){pendingTap=undefined;tap(part);}},400);
    pendingTap=next;
  }
  function finish(event, activate = false) {
    if (!press || (event?.pointerId !== undefined && event.pointerId !== press.id)) return;
    const current = press;
    press = undefined;
    clearTimeout(current.timer);
    if (canvas.hasPointerCapture(current.id)) canvas.releasePointerCapture(current.id);
    if (current.dragging) {
      if (activate) move(current, event);
      drop();
    } else if (activate && distance(current, event) <= tapSlop) {
      activateTap(current.part,event);
    }
  }
  function startDragging(current) {
    if (current.dragging) return;
    clearTimeout(current.timer);
    cancelTap();
    current.dragging = true;
    lift();
  }
  function distance(current, event) {
    return Math.hypot(event.screenX - current.x, event.screenY - current.y);
  }
  function move(current, event) {
    const x = Math.round(current.windowX + event.screenX - current.x)||0;
    const y = Math.round(current.windowY + event.screenY - current.y)||0;
    if (x === current.lastX && y === current.lastY) return;
    current.lastX = x;
    current.lastY = y;
    moveWindow(x, y);
  }
  canvas.addEventListener('pointerdown', event => {
    if (press || event.button !== 0 || !event.isPrimary) return;
    const part = hit(event);
    if (!part) return;
    const { screenX: x, screenY: y, pointerId: id } = event;
    canvas.setPointerCapture(id);
    event.preventDefault();
    const current = { id, part, x, y, windowX: window.screenX, windowY: window.screenY };
    press = current;
    current.lastX = current.windowX;
    current.lastY = current.windowY;
    current.timer = setTimeout(() => {
      if (press !== current) return;
      startDragging(current);
    }, holdMs);
  }, { signal });
  canvas.addEventListener('pointermove', event => {
    if (!press || event.pointerId !== press.id) return;
    if (press.dragging) move(press, event);
    else if (distance(press, event) > tapSlop) {
      startDragging(press);
      move(press, event);
    }
  }, { signal });
  canvas.addEventListener('pointerup', event => finish(event, true), { signal });
  for (const name of ['pointercancel', 'lostpointercapture']) {
    canvas.addEventListener(name, event => finish(event), { signal });
  }
  canvas.addEventListener('contextmenu',()=>{finish();cancelTap();},{signal});
  window.addEventListener('blur', () => {finish();cancelTap();}, { signal });
  document.addEventListener('visibilitychange', () => { if (document.hidden) {finish();cancelTap();} }, { signal });
  signal.addEventListener('abort', () => {finish();cancelTap();}, { once: true });
}
