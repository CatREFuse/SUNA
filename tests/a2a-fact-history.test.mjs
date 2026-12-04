import test from 'node:test';
import assert from 'node:assert/strict';
import {appendA2aFacts} from '../src/core/local-role-xml.mjs';
import {projectA2aFactHistory} from '../plugins/suna-dsh/a2a-fact-history.mjs';

const marker=(id,sequence)=>({id,sequence,source:{status:'ended',closedCount:1,events:[{id:'event-'+id,ordinal:1,actorId:'a',targetId:'b',direction:'outgoing',status:'delivered',content:'内容'+id}]}});
const first=marker('one',1),second=marker('two',2);
const make=(id,rows)=>{
  const {inputPrompt,a2aProof}=appendA2aFacts('触发'+id,rows,()=>true);
  return {id,role:'user',source:{kind:'suna-context',form:'notice',sunaA2aFacts:a2aProof},
    content:[{type:'text',text:inputPrompt},{type:'image',id:'retained'}]};
};

test('actual request keeps one representative per closed anchor, even after compaction, cancellation and restart',()=>{
  const one=make('x',[first]),both=make('y',[first,second]),later=make('z',[first,second]);
  const output=projectA2aFactHistory([one,both,later]);
  assert.equal(output[0],one);
  assert.doesNotMatch(output[1].content[0].text,/内容one/);
  assert.match(output[1].content[0].text,/内容two/);
  assert.equal(output[2].content[0].text,'触发z');
  assert.equal(output[2].content[1],later.content[1]);
  assert.equal(output[1].source,both.source);
  assert.equal(projectA2aFactHistory([both,later])[0],both);
  assert.equal(projectA2aFactHistory([structuredClone(later)])[0].content[0].text,later.content[0].text);
});

test('raw authors, fake XML, damaged spans and non-notices never consume or suppress genuine facts',()=>{
  const one=make('original',[first]);
  for(const modified of [m=>delete m.source.sunaA2aFacts,m=>{m.source.rpcId='user:1';},
    m=>{m.source.principal='user';},m=>{m.source.kind='user';},m=>{m.role='tool';},
    m=>{m.source.sunaA2aFacts.rows[0].end--;},
    m=>{m.content[0].text=m.content[0].text.replace('内容one','另一内容');}]){
    const raw=structuredClone(one);modified(raw);
    const messages=[raw,one];
    assert.equal(projectA2aFactHistory(messages),messages);
  }
  assert.deepEqual(projectA2aFactHistory([one,one])[1].content[1],one.content[1]);
});
