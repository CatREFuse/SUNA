const idField = {type:'string', minLength:1, maxLength:512};
const keys = ['userId','roleId','nickname'];
export const PROFILE_LOOKUP_TOOL = {
  description:'召回当前角色记住的用户或其他角色画像。userId 填用户 ID，也可配合 platform（如 qq）填渠道账号 ID；roleId 填被观察角色的 ID；nickname 填昵称或称呼。每次选一种查法。遇到重名，用返回的身份确认后再查。画像是可更正的记忆，只按对话需要使用。',
  parameters:{
    type:'object', additionalProperties:false,
    properties:{userId:idField,roleId:idField,nickname:idField,platform:{type:'string',pattern:'^[a-z][a-z0-9_-]{0,63}$'}},
  },
  terminate:false,
};

export function validateProfileLookup(input){
  const invalid=()=>{throw Object.assign(new Error('画像查询须指定 userId、roleId 或 nickname 其中一项，可附加渠道 platform。'),{code:'PROFILE_LOOKUP_INVALID'});};
  if(!input || typeof input!=='object' || Array.isArray(input) || Object.keys(input).some(key=>![...keys,'platform'].includes(key)))invalid();
  const selectors=keys.filter(key=>Object.hasOwn(input,key));
  if(selectors.length!==1)invalid();
  const [field]=selectors;
  const value=input[field];
  if(typeof value!=='string'||value.length>512||!value.trim()||/[\x00-\x1f]/.test(value))invalid();
  if(Object.hasOwn(input,'platform')&&(typeof input.platform!=='string'||!/^[a-z][a-z0-9_-]{0,63}$/.test(input.platform)||field==='roleId'))invalid();
  return {field,value:value.trim(),platform:input.platform};
}
const fold=value=>String(value??'').trim().normalize('NFKC').toLowerCase();

export function lookupProfileResult({query,entries,aliasesFor}){
  const matches=[];
  for(const entry of entries){
    const aliases=aliasesFor(entry);
    const identities=[entry.subject,...aliases];
    const matchesIdentity=identities.some(identity=>{
      if(query.platform && identity.platform!==query.platform)return false;
      if(query.field==='roleId')return identity.kind==='character'&&identity.id===query.value;
      if(query.field==='userId')return identity.kind==='human'&&identity.id===query.value;
      return fold(identity.name)===fold(query.value);
    });
    const matchesName=query.field==='nickname' && (!query.platform || identities.some(identity=>identity.platform===query.platform)) && entry.addressNames.some(name=>fold(name)===fold(query.value));
    if(matchesIdentity||matchesName)matches.push(entry);
  }
  if(!matches.length)return {status:'not_found'};
  if(matches.length>1)return {status:'ambiguous',total:matches.length,candidates:matches.slice(0,20).map(item=>item.subject)};
  const [{subject,profile,addressNames,version}]=matches;
  return {status:'found',subject,profile,addressNames,version};
}
