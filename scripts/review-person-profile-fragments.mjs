// Local operator tool. An exact fragment and observing role are required for writes.
import {parseArgs} from 'node:util';
import {readFileSync,statSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {createPersonProfileStore} from '../src/core/person-profile-store.mjs';
import {createMemoryStore} from '../src/core/memory-store.mjs';
import {createProfileReview} from '../src/core/person-profile-review.mjs';

const {values}=parseArgs({options:{book:{type:'string'},role:{type:'string'},fragment:{type:'string'},as:{type:'string'},'text-file':{type:'string'}}});
const {book,role,fragment,as}=values;
if(!book||!role||Boolean(fragment)!==Boolean(as)||as&&!['observation','event'].includes(as)||
   Boolean(values['text-file'])!==(as==='observation'))throw Error('用法：--book <book.sqlite> --role <角色ID> [--fragment <待判ID> --as event|observation]；确认认知需附加 --text-file <更正文本文件>');
if(!statSync(book).isFile())throw Error('请选择现有 SUNA 数据库文件');
const db=new DatabaseSync(book,{readOnly:!fragment});
try{
  if(!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='person_profile_fragments'").get())throw Error('此数据库尚未建立画像复核记录');
  if(!fragment){
    const rows=db.prepare("SELECT id,body FROM person_profile_fragments WHERE character_id=? AND disposition='pending' AND resolved_as IS NULL ORDER BY rowid").all(role);
    console.log(JSON.stringify(rows,null,2));
  }else{
    const clock=()=>new Date().toISOString();
    const review=createProfileReview({db,memoryStore:createMemoryStore({db,clock}),clock});
    const profiles=createPersonProfileStore({db,clock,review,requireCharacter:key=>{if(key!==role)throw Error('观察角色不匹配');}});
    db.exec('BEGIN IMMEDIATE');
    try{
      const entry=db.prepare("SELECT * FROM person_profile_fragments WHERE character_id=? AND id=? AND disposition='pending'").get(role,fragment);
      if(!entry)throw Error('找不到对应片段');
      if(entry.resolved_as && entry.resolved_as!==as)throw Error('该片段已有复核决定');
      if(!entry.resolved_as){
        const item=profiles.detail({characterId:role,id:entry.profile_id});
        if(item.compressionPending&&as==='observation')throw Error('请等待已有画像完成压缩，再进行复核');
        if(as==='event'){
          review.retain({characterId:role,profileId:item.id,subject:item.subject,source:JSON.parse(entry.origin)},{events:[entry.body],pending:[]});
        }else{
          const edited=readFileSync(values['text-file'],'utf8').trim();
          const parsed=review.stage({profile:edited,addressNames:[]});
          if(!parsed.profile||parsed.events.length||parsed.pending.length)throw Error('请填写核实的身份、性格、关系、长期偏好或称呼');
          const profile=[...new Set([item.profile,edited].filter(Boolean))].join('\n');
          profiles.update({characterId:role,subject:item.subject,expectedVersion:item.version,profile,deferOversize:true,source:{kind:'manual',recordId:fragment}});
        }
        db.prepare('UPDATE person_profile_fragments SET resolved_as=? WHERE id=?').run(as,fragment);
      }
      db.exec('COMMIT');console.log(JSON.stringify({status:'completed',disposition:as}));
    }catch(error){db.exec('ROLLBACK');throw error;}
  }
}finally{db.close();}
