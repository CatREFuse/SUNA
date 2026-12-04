import {isDeepStrictEqual} from 'node:util';

const restore=(object,key,own,current)=>{if(object[key]!==current)return;if(own)Object.defineProperty(object,key,own);else delete object[key];};
const usageTotal=usage=>usage&&Number.isFinite(usage.inputTokens)&&Number.isFinite(usage.outputTokens)?usage.inputTokens+usage.outputTokens+(usage.cacheReadTokens??0)+(usage.cacheWriteTokens??0):undefined;

/** One owned Session's normal projection, per-event summary projection, and
 * read-only official-meter facade. Original events and usage are never changed. */
function isImageTextProjection(original,projected){
 if(original.content.length!==projected.content.length)return false;
 const {content:before,...originalIdentity}=original,{content:after,...projectedIdentity}=projected;
 if(!isDeepStrictEqual(originalIdentity,projectedIdentity))return false;
 let removed=false;
 for(let index=0;index<before.length;index++){
  const block=before[index],replacement=after[index];
  if(block===replacement)continue;
  if(block.type==='image'&&replacement?.type==='text'&&typeof replacement.text==='string'){removed=true;continue;}
  if(!isDeepStrictEqual(block,replacement))return false;
 }
 return removed;
}

export function createContextProjectionView(session,{onSnapshot=()=>{},ownsReadResult=()=>false}={}){
 const ownDerived=Object.getOwnPropertyDescriptor(session,'deriveMessages'),previous=session.deriveMessages;
 const ownEvent=Object.getOwnPropertyDescriptor(session,'deriveEventMessage'),eventMessage=session.deriveEventMessage;
 let building=false,key,view,facade,priceOverrides=new Map(),priceRevision=0;
 let scanned=0,header,usageAnchor;
 const updateUsage=()=>{
  const events=session.snapshotEvents();for(;scanned<events.length;scanned++){
   const event=events[scanned];if(event.type==='request/header')header=event.data.header;
   if(event.type==='assistant/message'){const total=usageTotal(event.data.usage);usageAnchor=total===undefined?undefined:{header,total};}
  }
 };
 const projectEvent=event=>{
  if(!event)return event;
  const replacement=priceOverrides.get(event.seq);let result=event;
  if(replacement){result=event.type==='user/message'?{...event,data:replacement}:{...event,data:{...event.data,message:replacement}};}
  // The facade estimates the projected surface. Mixing today's text with an
  // old usage anchor would double-discount history; apply its safe floor later.
  if(result.type==='assistant/message'&&Object.hasOwn(result.data,'usage')){
   const {usage,...data}=result.data;result={...result,data};
  }
  return result;
 };
 const makeFacade=()=>new Proxy(session,{
  get(target,name){
   if(name==='eventAt')return seq=>projectEvent(target.eventAt(seq));
   if(name==='snapshotEvents')return(...args)=>target.snapshotEvents(...args).map(projectEvent);
   if(name==='append')return()=>{throw new Error('Projection measurement view is read-only');};
   const value=Reflect.get(target,name,target);return typeof value==='function'?value.bind(target):value;
  },
  set(){throw new Error('Projection measurement view is read-only');},
 });
 const read=()=>{
  const generation=session.surface.contentGeneration??session.surface.replaceGeneration??0;
  const nextKey=String(session.seq)+':'+generation;
  if(key===nextKey)return view;
  building=true;let messages;try{messages=Reflect.apply(previous,session,[]);}finally{building=false;}
  const byId=new Map(messages.map(message=>[message.id,message])),overrides=new Map();let reset=false;
  for(const seq of session.surface.nodes){
   const event=session.eventAt(seq),original=Reflect.apply(eventMessage,session,[event]);
   const projected=original&&byId.get(original.id);if(!projected||projected===original)continue;
   if(original.role==='user'){
    if(isDeepStrictEqual(original,projected)||!isDeepStrictEqual(original.content.filter(b=>b.type!=='text'),projected.content.filter(b=>b.type!=='text')))continue;
   }else if(original.role!=='tool'||!ownsReadResult(original)||!isImageTextProjection(original,projected))continue;
   overrides.set(seq,projected);
   const old=priceOverrides.get(seq);
   if(old&&!isDeepStrictEqual(old,projected))reset=true;
   if(!old&&facade&&seq<priceRevision)reset=true;
   priceOverrides.set(seq,projected);
  }
  // A previous override can disappear while its node is still active.
  for(const seq of session.surface.nodes)if(priceOverrides.has(seq)&&!overrides.has(seq)){priceOverrides.delete(seq);reset=true;}
  if(!facade||reset)facade=makeFacade();
  priceRevision=session.seq;updateUsage();key=nextKey;
  view={messages,overrides,facade,usageAnchor};return view;
 };
 const derived=function(){const messages=read().messages,snapshot=messages.slice();onSnapshot(messages,snapshot);return snapshot;};
 const perEvent=function(event){
  if(building)return Reflect.apply(eventMessage,this,[event]);
  const current=read();return current.overrides.get(event.seq)??Reflect.apply(eventMessage,this,[event]);
 };
 Object.defineProperty(session,'deriveMessages',{configurable:true,writable:true,value:derived});
 Object.defineProperty(session,'deriveEventMessage',{configurable:true,writable:true,value:perEvent});
 return {read,dispose(){restore(session,'deriveMessages',ownDerived,derived);restore(session,'deriveEventMessage',ownEvent,perEvent);}};
}

/** Wrap only SUNA-owned sessions; preserve every other caller's native meter.
 * Summary/node pricing follows the same text as the model. A compatible real
 * provider usage anchor plus its signed durable movement remains a floor. */
export function installContextProjectionCoherence(meter,{onMeasurement=()=>{}}={}){
 if(!meter||typeof meter.measure!=='function')throw new Error('DSH token meter unavailable');
 const sessions=new WeakMap(),own=Object.getOwnPropertyDescriptor(meter,'measure'),original=meter.measure;
 const measured=function(session,requestHeader){
  const projection=sessions.get(session);if(!projection)return Reflect.apply(original,this,[session,requestHeader]);
  const current=projection.read(),native=Reflect.apply(original,this,[session,requestHeader]);
  if(!current.overrides.size)return native;
  const estimated=Reflect.apply(original,this,[current.facade,requestHeader]);
  const compatible=current.usageAnchor&&isDeepStrictEqual(current.usageAnchor.header,requestHeader??session.requestHeader());
  const providerFloor=Math.max(native.baseline.kind==='usage'?native.totalTokens:0,compatible?Math.max(0,current.usageAnchor.total+native.surfaceDeltaTokens):0);
  const totalTokens=Math.max(estimated.totalTokens,providerFloor);
  const preserveUsage=native.baseline.kind==='usage'&&totalTokens===native.totalTokens;
  const result={...estimated,baseline:preserveUsage?native.baseline:Object.freeze({kind:'estimated',tokens:totalTokens}),surfaceDeltaTokens:preserveUsage?native.surfaceDeltaTokens:0,totalTokens};
  onMeasurement({rawTotalTokens:native.totalTokens,projectedEstimate:estimated.totalTokens,providerFloor,totalTokens,rawSurfaceTokens:native.surfaceTokens,surfaceTokens:estimated.surfaceTokens});
  return Object.freeze(result);
 };
 Object.defineProperty(meter,'measure',{configurable:true,writable:true,value:measured});
 return {
  bind(session,options){const projection=createContextProjectionView(session,options);sessions.set(session,projection);return()=>{sessions.delete(session);projection.dispose();};},
  close(){restore(meter,'measure',own,measured);},
 };
}
