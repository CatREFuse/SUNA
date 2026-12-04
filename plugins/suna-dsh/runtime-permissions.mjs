import {createHash} from 'node:crypto';
import {mkdir,readFile,rename,rm,writeFile} from 'node:fs/promises';
import path from 'node:path';

export const RUNTIME_PERMISSION_PROTOCOL='SUNA_RUNTIME_PERMISSIONS_V1';

export function runtimePermissionCatalog(ctx){
  const presets=ctx.get?.('permissionPresets');
  if(!presets||typeof presets.catalog!=='function'||!ctx.get?.('sandboxPolicy'))
    return {protocol:RUNTIME_PERMISSION_PROTOCOL,status:'unsupported',options:[],revision:null};
  const {options:available}=presets.catalog();
  const options=available.filter(option=>option.value!=='custom').map(option=>{
    const spec=presets.resolve(option.value);
    return {value:option.value,label:option.name,sandbox:spec.sandbox,approval:spec.approval};
  });
  const revision=createHash('sha256').update(JSON.stringify(options)).digest('hex');
  return {protocol:RUNTIME_PERMISSION_PROTOCOL,status:'connected',options,revision};
}

export function readRuntimePermission(ctx,agent){
  const session=agent.session;
  return {
    preset:ctx.get('permissionPresets')?.current(session),
    sandbox:ctx.get('sandboxPolicy')?.resolve({session}).mode,
    approval:ctx.get('approval')?.effectivePolicy(session),
    source:'runtime',
  };
}

export const runtimePermissionInstructions='原生工具由 DSH 按当前运行时配置执行。Client 工具按角色与会话授权执行。Git 推送须遵守本轮获准的提交范围和仓库上游。核对工作目录、实际产物及测试结果。';

const administratorPreset='danger-full-access';
const availableModes=new Set(['read-only','workspace-write',administratorPreset]);

// Official presets are durable session events. Preserve the original session and
// journal the exact previous knobs before changing them, so a crash cannot leave
// the elevated preset active for the next unrelated turn.
export async function administratorPermissionLease(ctx,agent,{root,authorized,setSandboxMode,setApprovalPolicy}){
  const session=agent.session;
  if(!/^suna-[a-f0-9]{32}$/u.test(session.id))throw new Error('Invalid managed DSH session identity');
  const directory=path.join(root,'administrator-permissions'), journal=path.join(directory,session.id+'.json');
  const presets=ctx.get('permissionPresets'),sessions=ctx.get('sessions');
  const restore=previous=>{
    if(!availableModes.has(previous.sandbox)||!['ask','never'].includes(previous.approval)||typeof previous.preset!=='string')
      throw new Error('Invalid saved DSH administrator permission state');
    if(previous.preset!=='custom')presets.set(session,previous.preset);
    setSandboxMode(session,previous.sandbox);
    setApprovalPolicy(session,previous.approval);
  };
  const retire=async()=>{
    if(await sessions.flush(session)!==true)throw new Error('DSH permission restoration was not persisted');
    await rm(journal,{force:true});
  };
  let previous;
  try{previous=JSON.parse(await readFile(journal,'utf8'));}catch(error){if(error.code!=='ENOENT')throw error;}
  if(previous){restore(previous);await retire();}
  if(!authorized())return undefined;
  const baseline=readRuntimePermission(ctx,agent),mode=presets.resolve(administratorPreset);
  if(mode.sandbox!==administratorPreset||mode.approval!=='never')throw Object.assign(new Error('DSH administrator preset is unavailable'),{code:'RUNTIME_PERMISSION_UNAVAILABLE'});
  if(baseline.sandbox===administratorPreset&&baseline.approval==='never')return undefined;
  await mkdir(directory,{recursive:true,mode:0o700});
  const pending=journal+'.tmp';
  await writeFile(pending,JSON.stringify(baseline),{mode:0o600});
  await rename(pending,journal);
  if(!authorized()){await rm(journal,{force:true});return undefined;}
  let restored=false;
  const revoke=()=>{if(!restored){restore(baseline);restored=true;}};
  try{
    presets.set(session,administratorPreset);
    const effective=readRuntimePermission(ctx,agent);
    if(effective.sandbox!==administratorPreset||effective.approval!=='never')
      throw Object.assign(new Error('DSH did not apply the administrator preset'),{code:'RUNTIME_PERMISSION_UNAVAILABLE'});
  }catch(error){revoke();await retire();throw error;}
  return {revoke,async finish(){revoke();await retire();}};
}
