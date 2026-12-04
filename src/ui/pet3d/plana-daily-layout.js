// Dimensions use the SM64 model's native coordinates (+Z faces the viewer).
export const bed = { top: .39, width: 1.32, length: 2.30, yaw: 1.13, centerZ: .06 };
export const seat = { x: .034, top: .24, z: .14 };
export function tabletPose(phase) {
  const breath = Math.sin(phase * Math.PI * 2);
  return { x: .032, y: .517 + .006 * breath, z: .453, tilt: .84 + .023 * breath };
}

export const laptop = { x:.034, y:.480, z:.487, width:.475, depth:.270 };
const keyRows = [11,10,9,7];
export const keyCenters = keyRows.flatMap((count,row)=>Array.from({length:count},(_,i)=>({
  x:((count-1)/2-i)*.038, z:.095-row*.030
})));
export const keystrokes = [.06,.11,.17,.21,.25,.36,.43,.50,.59,.64,.70,.76];
export function typing(phase, side) {
  // Four short phrases and a pause to read the last line, shared by the keys and hands.
  const parity=side==='left'?0:1;
  let press=0, strike=phase;
  for (let i=parity;i<keystrokes.length;i+=2) {
    const at=keystrokes[i];
    const span=Math.abs(phase-at)/.039;
    if(span<1){press=.5+.5*Math.cos(span*Math.PI);strike=at;}
  }
  const lateral=t=>(side==='left'? .094 : -.083)+.025*Math.sin(t*4*Math.PI);
  const depth=t=>.019+.018*Math.cos(t*6*Math.PI+(side==='left'?0:1.7));
  const x=lateral(phase),z=depth(phase),keyX=lateral(strike),keyZ=depth(strike);
  const key=keyCenters.reduce((a,b)=>(a.x-keyX)**2+(a.z-keyZ)**2 < (b.x-keyX)**2+(b.z-keyZ)**2?a:b);
  return {press, key, x:laptop.x+x+(key.x-x)*press, z:laptop.z+z+(key.z-z)*press};

}
