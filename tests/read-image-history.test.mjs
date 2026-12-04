import test from 'node:test';
import assert from 'node:assert/strict';
import {createReadImageHistory} from '../plugins/suna-dsh/read-image-history.mjs';
const call=(name,callId,step=1)=>({type:'tool/call',data:{name,callId,step,turn:1}});
const result=(callId,id,step=1)=>({type:'tool/result',data:{turn:1,step,message:{id,role:'tool',source:{kind:'tool',callId},toolCallId:callId,content:[{type:'text',text:'original result metadata'},{type:'image',attachment:{attachmentId:'sha256:'+id,bytes:10,width:100,height:100}}]}}});
const at=(step,turn=1)=>({type:'step/start',data:{step,turn}});
test('read_image pixels live for exactly the following step, including its retries and a later explicit reread',()=>{
 const events=[at(1),call('read_image','a'),result('a','m1'),call('read_image','b'),result('b','m2'),call('other','o'),result('o','other'),at(2)];
 const messages=events.filter(e=>e.type==='tool/result').map(e=>e.data.message);
 const snapshot=structuredClone(messages),images=msgs=>msgs.map(m=>m.content.filter(b=>b.type==='image').length);
 const p=createReadImageHistory(events);
 assert.deepEqual(images(p.project(messages)),[1,1,1]);assert.deepEqual(images(p.project(messages)),[1,1,1]);
 for(const event of [call('read_image','again',2),result('again','m3',2),at(3)]){events.push(event);p.observe(event);if(event.type==='tool/result')messages.push(event.data.message);}
 const projected=p.project(messages);assert.deepEqual(images(projected),[0,0,1,1]);
 assert.deepEqual(projected.map(m=>m.toolCallId),messages.map(m=>m.toolCallId));
 assert.equal(projected[0].content[0],messages[0].content[0]);
 assert.deepEqual(createReadImageHistory(events).project(messages),projected);
 p.observe(at(1,2));assert.deepEqual(images(p.project(messages)),[0,0,1,0]);
 assert.deepEqual(messages.slice(0,3),snapshot);
});

test('delegated image inspection keeps both views, deduplicates rereads and closes the phase',()=>{
 const inspector=createReadImageHistory([],{retainInspection:true,imageLimits:{count:2}}),messages=[];
 const pixels=()=>inspector.project(messages).map(m=>m.content.some(block=>block.type==='image'));
 const read=(id,step,args)=>{
  inspector.observe({...call('read_image',id,step),data:{...call('read_image',id,step).data,arguments:args}});
  const e=result(id,id,step);inspector.observe(e);messages.push(e.data.message);
 };
 inspector.observe(at(1));
 read('a',1,'{"file_path":"a.png","max_width":100}');
 inspector.observe(at(2));
 read('b',2,'{"file_path":"b.png"}');
 inspector.observe(at(3));
 assert.deepEqual(pixels(),[true,true]);
 read('a2',3,'{ "max_width":100,"file_path":"a.png" }');
 inspector.observe(at(4));
 assert.deepEqual(pixels(),[false,true,true]);
 assert.doesNotMatch(inspector.project(messages)[0].content[1].text,/read_image|再次/);
 inspector.observe(call('submit_task_result','end',4));
 inspector.observe(at(5));
 assert.deepEqual(pixels(),[false,false,false]);
 inspector.observe(at(1,2));
 assert.deepEqual(pixels(),[false,false,false]);
});

test('delegated image inspection respects the visual limit and distinct view arguments',()=>{
 const inspector=createReadImageHistory([],{retainInspection:true,imageLimits:{count:2}}),messages=[];
 for(const [step,max_width] of [100,200,300].entries()){
  const id=String(step);inspector.observe(at(step+1));
  const event=call('read_image',id,step+1);
  event.data.arguments=JSON.stringify({file_path:'a.png',max_width});
  inspector.observe(event);
  const output=result(id,id,step+1);inspector.observe(output);messages.push(output.data.message);
 }
 inspector.observe(at(4));
 assert.deepEqual(inspector.project(messages).map(m=>m.content.some(block=>block.type==='image')),[false,true,true]);
});

test('delegated inspection counts bytes and keeps one view for aliases of the same image',()=>{
 const inspector=createReadImageHistory([],{retainInspection:true,imageLimits:{count:10,totalBytes:20}}),messages=[];
 for(const [i,[file,id,bytes]] of [['a.png','same',10],['./a.png','same',10],['b.png','different',11]].entries()){
  const callId=String(i),step=i+1;
  inspector.observe(at(step));
  const invocation=call('read_image',callId,step);
  invocation.data.arguments=JSON.stringify({file_path:file});
  inspector.observe(invocation);
  const output=result(callId,callId,step);
  Object.assign(output.data.message.content[1].attachment,{attachmentId:id,bytes});
  inspector.observe(output);messages.push(output.data.message);
  if(i===1){inspector.observe(at(step+1));assert.equal(inspector.project(messages)[0].content[1].type,'text');}
 }
 inspector.observe(at(4));
 assert.deepEqual(inspector.project(messages).map(m=>m.content[1].type),['text','text','image']);
});

test('a newest image that exceeds budget never reveals an older version of the same view',()=>{
 const inspector=createReadImageHistory([],{retainInspection:true,imageLimits:{count:2,totalBytes:15}}),messages=[];
 for(const [i,bytes] of [10,20].entries()){
  const id=String(i),step=i+1;
  inspector.observe(at(step));
  const invocation=call('read_image',id,step);
  invocation.data.arguments='{"file_path":"updated.png"}';
  inspector.observe(invocation);
  const output=result(id,id,step);output.data.message.content[1].attachment.bytes=bytes;
  inspector.observe(output);messages.push(output.data.message);
 }
 inspector.observe(at(3));
 assert.deepEqual(inspector.project(messages).map(m=>m.content[1].type),['text','text']);
});

test('delegated projection shares existing visual limits and keeps fresh unique reads first',()=>{
 const messages=[],events=[];
 const reserve={id:'user',role:'user',content:[
  {type:'image',attachment:{attachmentId:'input-a',bytes:20}},
  {type:'image',attachment:{attachmentId:'offloaded',bytes:1000},offloaded:true},
 ]};
 messages.push(reserve);
 function read(id,step,attachmentId,bytes){
  const item=call('read_image',id,step);item.data.arguments=JSON.stringify({file_path:id});
  const output=result(id,id,step);
  Object.assign(output.data.message.content[1].attachment,{attachmentId,bytes});
  events.push(item,output);
  return output.data.message;
 }
 events.push(at(1));
 const old=read('old',1,'old',12);
 events.push(at(2));
 const duplicate=read('duplicate',2,'input-a',20);
 const fresh=read('fresh',2,'fresh',12);
 const alternate=read('alternate',2,'alternate',20);
 events.push(at(3));
 // Outgoing presentation order is not the journal order.
 messages.push(fresh,alternate,old,duplicate);
 const original=structuredClone(messages);
 const projected=createReadImageHistory(events,{retainInspection:true,imageLimits:{count:3,totalBytes:40}}).project(messages);
 assert.equal(projected[0],reserve);
 assert.deepEqual(projected.slice(1).map(message=>message.content[1].type),['text','image','text','text']);
 assert.equal(projected[1].content[1].text,'[图片已查看。]');
 assert.deepEqual(messages,original);
});

test('only a matching native read receipt is eligible for image projection metering',()=>{
 const real=result('a','real').data.message;
 const other=result('b','other').data.message;
 const tracker=createReadImageHistory([at(1),call('read_image','a'),{type:'tool/result',data:{turn:1,step:1,message:real}},call('other','b'),{type:'tool/result',data:{turn:1,step:1,message:other}}]);
 assert.equal(tracker.ownsReadResult(real),true);
 assert.equal(tracker.ownsReadResult(other),false);
 assert.equal(tracker.ownsReadResult({...real,source:{...real.source,kind:'user'}}),false);
 assert.equal(tracker.ownsReadResult({...real,toolCallId:'forged'}),false);
});
