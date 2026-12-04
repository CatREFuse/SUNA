import { BoxGeometry, BufferGeometry, CanvasTexture, DoubleSide, ExtrudeGeometry, Float32BufferAttribute, Group, Mesh, PlaneGeometry, ShaderMaterial, MeshBasicMaterial, MeshStandardMaterial, Shape, SphereGeometry, SRGBColorSpace, Vector3 } from 'three';
import { bed, seat, tabletPose, laptop, typing, keyCenters, keystrokes } from './plana-daily-layout.js';

// Round an inset box outward. The same profile makes soft bedding and the narrow tablet bezel.
function roundedBox(width, height, depth, radius) {
  const g = new BoxGeometry(width, height, depth, 10, 10, 10);
  const half = new Vector3(width, height, depth).multiplyScalar(.5).subScalar(radius);
  const vertex = new Vector3(), core = new Vector3(), low = half.clone().negate();
  const { position, normal } = g.attributes;
  for (let i = 0; i < position.count; i++) {
    vertex.fromBufferAttribute(position, i);
    core.copy(vertex).clamp(low, half);
    vertex.sub(core).normalize();
    normal.setXYZ(i, vertex.x, vertex.y, vertex.z);
    vertex.multiplyScalar(radius).add(core);
    position.setXYZ(i, vertex.x, vertex.y, vertex.z);
  }
  return g;
}

function part(parent, geometry, color, x, y, z, lit = true) {
  const material = lit ? new MeshStandardMaterial({ color, roughness: .95 })
    : new MeshBasicMaterial({ color });
  const mesh = new Mesh(geometry, material);
  mesh.position.set(x, y, z);
  parent.add(mesh);
  return mesh;
}
function box(parent, color, x,y,z, w,h,d, radius, lit = true) {
  return part(parent, roundedBox(w,h,d,radius), color, x,y,z,lit);
}
function oval(parent, color, x,y,z, w,h,d) {
  const mesh = part(parent, new SphereGeometry(1, 16, 12), color, x,y,z);
  mesh.scale.set(w,h,d);
  return mesh;
}

function headboard(width, height) {
  const w = width / 2, shape = new Shape();
  shape.moveTo(-w, 0);
  shape.lineTo(-w, height * .59);
  shape.bezierCurveTo(-w, height * .87, -w * .80, height, -w * .53, height * .88);
  shape.bezierCurveTo(-w * .29, height * 1.12, w * .29, height * 1.12, w * .53, height * .88);
  shape.bezierCurveTo(w * .8, height, w, height * .87, w, height * .59);
  shape.lineTo(w, 0);
  shape.closePath();
  return new ExtrudeGeometry(shape, { depth: .043, bevelThickness: .018, bevelSize: .017, bevelSegments: 4, curveSegments: 18 });
}

function pillow() {
  const geometry = new SphereGeometry(1, 48, 24);
  const a = geometry.attributes.position, v = new Vector3();
  const soft = (n, exp) => Math.sign(n) * Math.pow(Math.abs(n), exp);
  for (let i=0;i<a.count;i++) {
    v.fromBufferAttribute(a,i);
    const x=soft(v.x,.55), z=soft(v.z,.62);
    const pinch=1-.22*Math.abs(x*z);
    a.setXYZ(i, x*.49, soft(v.y,.85)*.098*pinch, z*.26);
  }
  geometry.computeVertexNormals();
  return geometry;
}

function quiltPattern() {
  const tile=document.createElement('canvas');
  tile.width=768; tile.height=480;
  const c=tile.getContext('2d');
  c.fillStyle='#efabb7'; c.fillRect(0,0,768,480);
  // Stitched diamonds, scattered embroidered flowers and a folded binding.
  c.lineWidth=1.7; c.strokeStyle='#d68d9e'; c.setLineDash([4,3]);
  for(let i=-600;i<1350;i+=110) {
    for(const slope of [-1,1]) {
      c.beginPath(); c.moveTo(i,0); c.lineTo(i+480*slope,480); c.stroke();
    }
  }
  c.setLineDash([]);
  for(let row=0;row<5;row++) for(let column=0;column<7;column++) {
    if((row+column)%3!==0)continue;
    const x=55+column*110,y=55+row*110;
    for(let k=0;k<5;k++){
      const angle=k*2*Math.PI/5;
      c.fillStyle='#fae4d9'; c.beginPath();
      c.ellipse(x+4*Math.cos(angle),y+4*Math.sin(angle),4,2.6,angle,0,Math.PI*2); c.fill();
    }
    c.fillStyle='#b8797b';c.beginPath();c.arc(x,y,2.2,0,Math.PI*2);c.fill();
  }
  c.fillStyle='#f7d3cb';c.fillRect(0,0,768,36);
  c.fillStyle='#cf8f9d';c.fillRect(0,34,768,2);
  c.fillStyle='#fff1de';c.fillRect(0,27,768,3);
  const map=new CanvasTexture(tile); map.colorSpace=SRGBColorSpace;
  return map;
}

// Drape the cover over the actual sleeping mesh. The edge falls round the mattress.
function makeQuiltGeometry() {
  const columns=36, rows=30, positions=[],uv=[],indices=[];
  for(let z=0;z<=rows;z++) for(let x=0;x<=columns;x++) {
    positions.push(0,0,0); uv.push(x/columns,1-z/rows);
    if(x<columns && z<rows) {
      const a=z*(columns+1)+x,b=a+columns+1;
      indices.push(a,b,a+1,b,b+1,a+1);
    }
  }
  const geometry=new BufferGeometry();
  geometry.setAttribute('position',new Float32BufferAttribute(positions,3));
  geometry.setAttribute('uv',new Float32BufferAttribute(uv,2));
  geometry.setIndex(indices);
  return {geometry,columns,rows};
}

function drapeQuilt(surface, group, meshes) {
  group.updateWorldMatrix(true,true);
  const point=new Vector3(), points=[];
  for(const mesh of meshes) {
    mesh.updateWorldMatrix(true,false);
    for(let i=0;i<mesh.geometry.attributes.position.count;i++){
      mesh.getVertexPosition(i,point);
      group.worldToLocal(mesh.localToWorld(point));
      if(point.z>.15 && point.y>bed.top+.025) points.push(point.clone());
    }
  }
  const {geometry,columns,rows}=surface, positions=geometry.attributes.position;
  const heights=[];
  for(let j=0;j<=rows;j++) for(let i=0;i<=columns;i++){
    const u=i/columns,v=j/rows,side=Math.abs(u-.5)*2;
    const x=(u-.5)*1.43, z=.29+.88*v+.026*Math.cos(u*Math.PI*2);
    const fall=Math.min(1,Math.max(0,(side-.89)/.11,(v-.91)/.09));
    let top=bed.top+.033;
    for(const p of points){
      const r=Math.hypot(p.x-x,p.z-z);
      if(r<.39) top=Math.max(top,p.y+.032-1.42*Math.max(0,r-.068));
    }
    const stitch=.008*Math.cos((u*7+v*4)*Math.PI*2)*Math.cos((u*7-v*4)*Math.PI*2);
    heights.push(top+stitch+Math.sin(x*19+z*4)*.009-fall*.127);
    positions.setXYZ(j*(columns+1)+i,x,0,z);
  }
  // Quilt batting rounds sharp local peaks in the sampled garment.
  for(let j=0;j<=rows;j++) for(let i=0;i<=columns;i++){
    let sum=0,count=0;
    for(let dz=-1;dz<=1;dz++) for(let dx=-1;dx<=1;dx++){
      const a=Math.min(rows,Math.max(0,j+dz)),b=Math.min(columns,Math.max(0,i+dx));
      sum+=heights[a*(columns+1)+b];count++;
    }
    positions.setY(j*(columns+1)+i,sum/count+.004);
  }
  positions.needsUpdate=true;
  geometry.computeVertexNormals(); geometry.computeBoundingSphere();
}

function makeBed() {
  const group = new Group();
  group.rotation.y = bed.yaw;
  group.position.z = bed.centerZ;
  const { width, length, top } = bed;
  for (const x of [-.55,.55]) for (const z of [-.99,.99])
    box(group,'#ae7875',x,.096,z,.108,.192,.108,.026);
  box(group,'#c5828c',0,.19,0,width,.11,length,.044);
  box(group,'#f5d8d2',0,top-.09,0,width-.035,.18,length-.042,.075);
  box(group,'#e6b5b6',0,.282,0,width-.016,.014,length-.03,.006);
  part(group,headboard(1.32,.66),'#c98b94',0,.18,-1.14);
  part(group,headboard(1.23,.56),'#edb8bd',0,.246,-1.095);
  for(const x of [-.34,0,.34]) oval(group,'#d995a2',x,.596+(.05*(1-Math.abs(x)/.34)),-1.027,.022,.018,.011);
  const cushion = part(group,pillow(),'#fff0df',.005,top+.084,-.45);
  cushion.rotation.y=.035;
  const surface=makeQuiltGeometry(), material=new MeshStandardMaterial({map:quiltPattern(),side:DoubleSide,roughness:1});
  group.add(new Mesh(surface.geometry,material));
  return {group,surface};
}

function makeTablet() {
  const g = new Group();
  box(g,'#707787',0,0,0,.356,.233,.022,.010);
  box(g,'#252939',0,0,-.010,.348,.226,.010,.004);
  box(g,'#394562',0,0,-.016,.324,.201,.003,.001,false);
  // The face of the tablet points toward Plana. Draw a two-column document on its display.
  box(g,'#737f9b',.101,0,-.018,.10,.183,.002,.0007,false);
  for (let i=0;i<5;i++)
    box(g,i===0?'#f1e1ef':'#bec9df',-.05,.065-i*.030,-.018,.145-(i%3)*.017,.008,.002,.0007,false);
  box(g,'#54586d',-.141,.087,.014,.035,.035,.008,.003);
  oval(g,'#26283b',-.14,.087,.019,.010,.010,.004);
  return g;
}
function makeMacBook() {
  const group = new Group();
  group.name = 'Plana_MacBook';
  group.position.set(laptop.x,0,laptop.z);
  const y=laptop.y;
  box(group,'#b99c8d',0,y-.033,0,.64,.04,.36,.017);
  for(const x of [-.278,.278]) for(const z of [-.135,.135])
    box(group,'#877480',x,(y-.05)/2,z,.035,y-.05,.035,.009);
  box(group,'#b6bac3',0,y,0,laptop.width,.024,laptop.depth,.011);
  box(group,'#a1a7b0',0,y+.012,-.085,.147,.002,.068,.001);
  // The hinge is at the far edge of the keyboard, facing the seated character.
  const lid=new Group();
  lid.position.set(0,y+.012,.127); lid.rotation.x=.22; group.add(lid);
  box(lid,'#a4a9b5',0,.144,0,laptop.width,.292,.014,.006);
  box(lid,'#202331',0,.145,-.007,.459,.276,.005,.002);
  const mark=new Shape();
  mark.moveTo(0,.018);
  mark.bezierCurveTo(-.036,.041,-.041,.005,-.021,-.024);
  mark.bezierCurveTo(-.011,-.039,-.005,-.027,.003,-.029);
  mark.bezierCurveTo(.015,-.033,.022,-.034,.032,-.010);
  mark.bezierCurveTo(.016,-.006,.017,.010,.030,.016);
  mark.bezierCurveTo(.023,.034,.008,.027,0,.018);
  const stamp=part(lid,new ExtrudeGeometry(mark,{depth:.0007,bevelEnabled:false}),
    '#767d89',0,.143,.0072,false);
  oval(lid,'#767d89',.007,.178,.008,.006,.013,.0013).rotation.z=-.64;
  stamp.name='MacBook lid emblem';
  const keyGeo=new BoxGeometry(.032,.004,.023);
  const keyMaterial=new MeshBasicMaterial({color:'#333544'});
  const keys=new Map(keyCenters.map(center=>{
    const key=new Mesh(keyGeo,keyMaterial);
    key.position.set(center.x,y+.013,center.z);
    group.add(key);
    return [center,key];
  }));
  box(group,'#393c49',0,y+.012,-.023,.157,.004,.022,.0018,false);
  const canvas=document.createElement('canvas'); canvas.width=640; canvas.height=376;
  const ctx=canvas.getContext('2d');
  const texture=new CanvasTexture(canvas);texture.colorSpace=SRGBColorSpace;
  const display=new Mesh(new PlaneGeometry(.440,.251),new MeshBasicMaterial({map:texture}));
  display.rotation.y=Math.PI;display.position.set(0,.146,-.011);lid.add(display);
  const lines=['const stars = sky.map(star => ({','  name: star.name,','  light: star.light','}));','','draw(stars);'];
  let lastFrame=-1;
  function update(phase) {
    const count=keystrokes.filter(at=>phase>=at).length;
    const cursor=Number(phase<.8||Math.floor(phase*20)%2===0);
    const frame=count*2+cursor;
    if(frame!==lastFrame) {
      lastFrame=frame;
      ctx.fillStyle='#202236';ctx.fillRect(0,0,640,376);
      ctx.fillStyle='#363950';ctx.fillRect(0,0,640,50);
      ['#e89ba9','#ebcc96','#a6c9b4'].forEach((c,i)=>{ctx.fillStyle=c;ctx.beginPath();ctx.arc(20+19*i,24,5,0,Math.PI*2);ctx.fill();});
      ctx.font='21px monospace';ctx.fillStyle='#d4d4e5';ctx.fillText('stars.js',99,32);
      ctx.fillStyle='#81859f';ctx.fillRect(64,60,1,300);
      lines.forEach((line,i)=>{
        const lineY=93+i*43;
        ctx.fillStyle='#8a8ca8';ctx.fillText(String(i+1),28,lineY);
        ctx.fillStyle=['#bca9ed','#a9d9ca','#a9d9ca','#bca9ed','#d8c2be','#edc3a4'][i];
        const shown=i===5?line.slice(0,count):line;
        ctx.fillText(shown,83,lineY);
        if(i===5&&cursor)ctx.fillRect(84+ctx.measureText(shown).width,lineY-19,2,23);
      });
      texture.needsUpdate=true;
    }
    for(const key of keys.values())key.position.y=y+.013;
    for(const side of ['left','right']) {
      const hit=typing(phase,side);
      keys.get(hit.key).position.y-=.003*hit.press;
    }
  }
  return {group,display,update};
}
function makeSeat() {
  const g = new Group();
  g.position.set(seat.x,0,seat.z);
  box(g,'#666175',0,.106,0,.45,.21,.38,.052);
  box(g,'#aca4bd',0,seat.top-.028,0,.47,.056,.40,.026);
  return g;
}

// A compact teacher's glove. Its palm, four tapered fingers and thumb have separate silhouettes.
function makeHand() {
  const g = new Group(), glove = '#d8d9e1';
  oval(g,glove,.007,.033,0,.078,.041,.076);
  for (let i=0;i<4;i++) {
    const finger = oval(g,glove,-.049,.016,(i-1.5)*.033,.068-Math.abs(i-1)*.009,.016,.017);
    finger.rotation.z = .16;
  }
  const thumb=oval(g,glove,-.011,.013,.067,.050,.021,.020);
  thumb.rotation.y=-.65;
  const cuff=box(g,'#4d5064',.106,.049,-.009,.104,.083,.125,.027);
  cuff.rotation.z=.13;
  box(g,'#9293a3',.071,.045,-.006,.015,.082,.124,.007).rotation.z=.13;
  return g;
}

export function createDailyProps(asset) {
  const root=asset.scene;
  const group = new Group();
  group.name='Plana_DailyProps';
  const tablet=makeTablet(), stool=makeSeat(), {group:mattress,surface}=makeBed(), hand=makeHand();
  hand.userData.pointerTransparent=true;
  const mac=makeMacBook();
  const shadow=new Mesh(new PlaneGeometry(.94,.54),new ShaderMaterial({
    transparent:true,depthWrite:false,uniforms:{strength:{value:.30}},
    vertexShader:'varying vec2 vUv; void main(){ vUv=uv; gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.); }',
    fragmentShader:'varying vec2 vUv; uniform float strength; void main(){ float d=length(vUv*2.-1.); gl_FragColor=vec4(.015,.012,.024,strength*(1.-smoothstep(.08,1.,d))); }'
  }));
  shadow.rotation.x=-Math.PI/2;
  shadow.position.set(.034,.003,.16);
  const sleepingMeshes=[];
  let quiltFitted=false;
  group.add(tablet,stool,mattress,hand,mac.group,shadow);
  root.add(group);
  const ids = asset.parser.json.asset.extras.avatarHumanoid;
  const bones = {};
  root.traverse(n=>{
    if (n.isSkinnedMesh && !n.material?.name?.includes('Halo')) sleepingMeshes.push(n);
    const id=asset.parser.associations.get(n)?.nodes;
    if (id===ids.head) bones.head=n;
    if (id===ids.leftHand) bones.hand=n;
    if (id===ids.rightHand) bones.right=n;
  });
  const toRoot = (n,point) => root.worldToLocal(n.localToWorld(point));
  // Save contact points in bone space so play, pause, scrubbing and orbiting agree.
  const headPoint = bones.head.worldToLocal(root.localToWorld(new Vector3(.09,1.518,.16)));
  const crownAxis = new Vector3(.07,0,.026);
  const headAxis = bones.head.worldToLocal(root.localToWorld(new Vector3(.09,1.518,.16).add(crownAxis))).sub(headPoint);
  const palmPoint = bones.hand.worldToLocal(root.localToWorld(new Vector3(.322,.587,.225)));
  const otherPalm = bones.right.worldToLocal(root.localToWorld(new Vector3(-.251,.588,.199)));
  const position = new Vector3();
  function update(clip, time=0, duration=1, stroke, height=.36) {
    const phase=time/(duration||1), cycle=phase*2*Math.PI;
    tablet.visible=clip==='Plana_Personal_Tablet';
    mac.group.visible=clip==='Plana_Personal_MacBook';
    stool.visible=tablet.visible||mac.group.visible;
    if(mac.group.visible)mac.update(phase);
    mattress.visible=clip==='Plana_Personal_BedSleep';
    if(mattress.visible && !quiltFitted) {
      root.updateWorldMatrix(true,true);
      drapeQuilt(surface,mattress,sleepingMeshes);
      quiltFitted=true;
    }
    shadow.visible=clip==='Plana_Personal_Pickup';
    if(shadow.visible){
      shadow.scale.setScalar(.82+height*.50);
      shadow.material.uniforms.strength.value=.39-height*.29;
    }
    const rubClip=clip==='Plana_Personal_HeadRub';
    const pat=rubClip||clip==='Plana_Personal_Headpat';
    const right=clip==='Plana_Personal_HoldRight';
    hand.visible=pat||right||clip==='Plana_Personal_HoldHands';
    hand.scale.x=right?-1:1;
    if(tablet.visible) {
      const pose=tabletPose(phase);
      tablet.position.set(pose.x,pose.y,pose.z);
      tablet.rotation.x=pose.tilt;
    }
    if(hand.visible) {
      if(pat) {
        const rub=stroke ?? (rubClip ? Math.sin(cycle) : Math.sin(cycle*2)*.56);
        position.copy(headPoint).addScaledVector(headAxis,rub);
        hand.position.copy(toRoot(bones.head,position));
        hand.rotation.set(.02,.17,-.05+rub*.1);
      } else {
        hand.position.copy(toRoot(right?bones.right:bones.hand,position.copy(right?otherPalm:palmPoint)));
        hand.position.add(new Vector3(right?-.065:.065,-.012,.008));
        hand.rotation.set(-.35,-.16,.11+.06*Math.sin(cycle));
      }
    }
  }
  update();
  return {update,tablet,stool,get edgeDevice(){if(tablet.visible)return tablet;if(mac.group.visible)return mac.display;}};
}
