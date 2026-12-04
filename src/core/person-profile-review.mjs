import {createHash} from 'node:crypto';
import {partitionProfile} from './person-profile-policy.mjs';
import {compressPersonProfile,profileTokenCount,PROFILE_TOKEN_LIMIT} from './person-profile-compression.mjs';

const hash=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
export function createProfileReview({db,memoryStore,workerClient,clock,onTelemetry}){
  db.exec(`CREATE TABLE IF NOT EXISTS person_profile_fragments (
    id TEXT PRIMARY KEY, profile_id TEXT NOT NULL, character_id TEXT NOT NULL,
    disposition TEXT NOT NULL, body TEXT NOT NULL, origin TEXT NOT NULL,
    memory_id TEXT, created_at TEXT NOT NULL, resolved_as TEXT);
    CREATE TABLE IF NOT EXISTS person_profile_review_originals (id TEXT PRIMARY KEY,profile_id TEXT NOT NULL,body TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS person_profile_review_state (
    profile_id TEXT PRIMARY KEY, version INTEGER NOT NULL, pending TEXT);`);
  function stage({profile,addressNames}){return partitionProfile(profile,addressNames);}
  function retain({characterId,subject,profileId,source},parts){
    for(const [disposition,values] of [['event',parts.events],['pending',parts.pending]]){
      for(const body of new Set(values.filter(Boolean))){
        const sourceDate=disposition==='event'?source?.time?.slice(0,10):null;
        const identity=hash([profileId,body,disposition,sourceDate??'']);
        if(db.prepare('SELECT 1 FROM person_profile_fragments WHERE id=?').get(identity))continue;
        const origin=source??{};
        let memoryId=null;
        if(disposition==='event'){
          const result=memoryStore.apply(characterId,{memories:[{id:'event',desc:`[${subject.platform}:${subject.id}] ${body}`,evidence:[]}],relations:[]});
          memoryId=result.memories[0].id;
        }
        db.prepare('INSERT INTO person_profile_fragments(id,profile_id,character_id,disposition,body,origin,memory_id,created_at) VALUES(?,?,?,?,?,?,?,?)').run(identity,profileId,characterId,disposition,body,JSON.stringify(origin),memoryId,clock());
      }
    }
  }
  function preserve(id,original){
    db.prepare('INSERT OR IGNORE INTO person_profile_review_originals VALUES(?,?,?)').run(hash([id,original]),id,JSON.stringify(original));
  }
  function mark(item,pending=null){
    if(pending)preserve(item.id,pending);
    db.prepare('INSERT OR REPLACE INTO person_profile_review_state(profile_id,version,pending) VALUES(?,?,?)').run(item.id,item.version,pending?JSON.stringify(pending):null);
  }
  function pendingFor(id){
    const value=db.prepare('SELECT pending FROM person_profile_review_state WHERE profile_id=?').get(id)?.pending;
    return value?JSON.parse(value):null;
  }
  function pendingRows(){
    return db.prepare('SELECT profile_id id,version,pending FROM person_profile_review_state WHERE pending IS NOT NULL').all();
  }
  async function compress(candidate,ctx){
    if(profileTokenCount(candidate)<=PROFILE_TOKEN_LIMIT)return {...candidate,events:[]};
    const result=await compressPersonProfile({...ctx,...candidate,workerClient,onTelemetry});
    if(profileTokenCount(result)>PROFILE_TOKEN_LIMIT)throw Object.assign(new Error('压缩后的画像仍超出预算'),{code:'PROFILE_TOKEN_LIMIT'});
    return result;
  }
  return {stage,retain,preserve,mark,overBudget:item=>profileTokenCount(item)>PROFILE_TOKEN_LIMIT,pendingFor,pendingRows,compress};
}
