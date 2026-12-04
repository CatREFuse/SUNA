import test from 'node:test';
import assert from 'node:assert/strict';
import {recallPersonProfiles} from '../src/core/person-profile-recall.mjs';

const subject={kind:'human',platform:'qq',id:'current',name:'当前联系人'};
const entry=(id,profile,patch={})=>({id,characterId:'observer',subject:{kind:'human',platform:'qq',id,name:''},profile,addressNames:[],version:1,createdAt:'2026-11-01T00:00:00Z',updatedAt:'2026-11-01T00:00:00Z',source:null,...patch});
const recall=(entries,query,patch={})=>recallPersonProfiles({entries,subject,query,...patch});

test('exact subject leads even without query matches, with at most six additional BM25 candidates',()=>{
  const entries=[entry('exact','不相关',{subject}),...Array.from({length:9},(_,i)=>entry(`other-${i}`,'alpha'))];
  const result=recall(entries,'alpha');assert.equal(result.length,7);assert.equal(result[0].id,'exact');assert.equal(result[0].score,0);assert.ok(result.slice(1).every(item=>item.score>0));
  assert.deepEqual(recall(entries,'alpha',{limit:0}).map(item=>item.id),['exact']);
});

test('BM25 top limit is selected before dedupe, without filling a slot occupied by exact',()=>{
  const entries=[entry('exact','alpha',{subject:{...subject,name:''}}),...Array.from({length:8},(_,i)=>entry(`other-${i}`,'alpha'))];
  assert.equal(recall(entries,'alpha').length,6);
  assert.deepEqual(recall(entries,'alpha',{limit:1}).map(item=>item.id),['exact']);
});

test('English tokens are case insensitive, NFKC normalized, and retain digits and underscores',()=>{
  const entries=[entry('one','Hello_WORLD 123'),entry('two','hello WORLD 123'),entry('three','other')];
  assert.equal(recall(entries,'ＨＥＬＬＯ＿ＷＯＲＬＤ')[0].id,'one');
  assert.equal(recall(entries,'123').length,2);
  assert.deepEqual(recall(entries,'HELLO_WORLD'),recall(entries,'hello_world'));
});

test('Chinese single characters and source-compatible bigrams distinguish reversed phrases',()=>{
  const entries=[entry('correct','杭州未来天气'),entry('reverse','州杭来未气天'),entry('english','weather')];
  const result=recall(entries,'杭州未来天气');assert.equal(result[0].id,'correct');assert.ok(result[0].score>result[1].score);
  assert.equal(recall(entries,'杭,州 future 未 来')[0].id,'correct');
  assert.deepEqual(recall(entries,'杭,州'),recall(entries,'杭州'));
  assert.deepEqual(recall(entries,'杭XYZ州'),recall(entries,'杭州'));
});

test('BM25 follows source k1/b, repeated query token weighting and four-decimal scores',()=>{
  const entries=[entry('x','apple apple'),entry('y','pear')];
  // Document lengths include the stable subject id: x=3, y=2, mean=2.5.
  const expected=Math.log(2)*(2*2.5)/(2+1.5*(0.25+0.75*3/2.5));
  assert.equal(recall(entries,'apple')[0].score,Number(expected.toFixed(4)));
  assert.equal(recall(entries,'apple apple')[0].score,Number((2*expected).toFixed(4)));
});

test('names, stable ids and ordered addresses are searchable; provenance is not',()=>{
  const entries=[entry('first','', {subject:{kind:'human',platform:'qq',id:'12345',name:'联系人甲'},addressNames:['猫老师','Sensei'],source:{kind:'future-source',note:'secretword'}})];
  for(const query of ['12345','联系人甲','Sensei','猫老师'])assert.equal(recall(entries,query)[0].id,'first');
  assert.deepEqual(recall(entries,'secretword'),[]);
});

test('identity includes kind/platform/id, never nickname; related identities remain separate',()=>{
  const sameName={name:'同名',id:'123'};
  const entries=[entry('qq','alpha',{subject:{...sameName,kind:'human',platform:'qq'}}),entry('wx','alpha',{subject:{...sameName,kind:'human',platform:'weixin'}}),entry('role','alpha',{subject:{...sameName,kind:'character',platform:'suna'}})];
  const result=recall(entries,'alpha',{subject:{...sameName,kind:'human',platform:'weixin'}});
  assert.equal(result[0].id,'wx');assert.equal(result.length,3);
  assert.deepEqual(recall(entries,'',{subject:{...sameName,kind:'human',platform:'desktop'}}),[]);
});

test('empty corpus, no lexical terms and zero matches are normal; exact is still available',()=>{
  assert.deepEqual(recall([],''),[]);assert.deepEqual(recall([entry('other','alpha')],'!!!'),[]);assert.deepEqual(recall([entry('other','alpha')],'notfound'),[]);
  for(const query of ['', '!!!'])assert.deepEqual(recall([entry('exact','alpha',{subject})],query).map(item=>item.id),['exact']);
});

test('ties use actual update time then stable id; version does not boost ranking',()=>{
  const entries=[entry('b','alpha',{version:99}),entry('a','alpha',{version:1}),entry('c','alpha',{updatedAt:'2026-11-02T00:00:00Z'})];
  assert.deepEqual(recall(entries,'alpha').map(item=>item.id),['c','a','b']);
  assert.deepEqual(recall([...entries].reverse(),'alpha'),recall(entries,'alpha'));
});

test('results are detached clones and no input fields or arrays are changed',()=>{
  const entries=[entry('exact','alpha',{subject,addressNames:['老师'],source:{kind:'tool',nested:{value:1}}})],before=structuredClone(entries);
  const result=recall(entries,'alpha');result[0].profile='changed';result[0].subject.id='changed';result[0].addressNames.push('other');result[0].source.nested.value=2;
  assert.deepEqual(entries,before);assert.equal(entries[0].score,undefined);
});

test('invalid corpus, identities, duplicate ids, cross-observer data and limits fail closed',()=>{
  const valid=entry('valid','alpha');
  for(const patch of [{entries:null},{entries:{}},{query:null},{query:3},{subject:{...subject,kind:'unknown'}},{subject:{...subject,platform:'QQ'}},{subject:{...subject,id:''}},{limit:-1},{limit:7},{limit:1.5},{limit:'6'},{limit:NaN},{entries:[valid,valid]},{entries:[valid,entry('foreign','alpha',{characterId:'other-observer'})]}])assert.throws(()=>recallPersonProfiles({entries:[valid],subject,query:'alpha',...patch}),{code:'PROFILE_INVALID'});
  for(const patch of [{id:''},{characterId:''},{profile:3},{addressNames:'老师'},{addressNames:[null]},{version:0},{updatedAt:3},{subject:{...subject,kind:'unknown'}}])assert.throws(()=>recall([entry('bad','alpha',patch)],'alpha'),{code:'PROFILE_INVALID'});
});
