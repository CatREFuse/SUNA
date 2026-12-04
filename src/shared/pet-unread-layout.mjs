// Coordinates are CSS/DIP within the pet window, as is the native edgeX.
export function petUnreadLayout({width,height,side,edgeX}){
 if(!['st_side_left','st_side_right'].includes(side)||!(width>0&&height>0))return null;
 const left=side==='st_side_left',edge=Number.isFinite(edgeX)?edgeX:left?0:width;
 const start=left?Math.max(0,Math.min(width,edge)):0,end=left?width:Math.max(0,Math.min(width,edge));
 const visible=Math.max(0,end-start),gutter=Math.min(12,visible/8),available=Math.max(0,visible-2*gutter);
 return {left:start+gutter,width:available,bottom:height-Math.max(40,height*.2),lines:height<300?1:2,compact:available<96,visible:available>=20,align:left?'flex-start':'flex-end'};
}
