const originKinds=new Set(['host','backend-protocol']);
const phases=new Set(['probe','repository','test','build','deploy','remote','command']);
const verificationPhases=['test','build','deploy','remote'];
const observations=new Set(['completed','not-run','transport-unknown']);
const opaque=value=>typeof value==='string'&&/^[A-Za-z0-9_.:-]{1,100}$/u.test(value)&&!/^(?:sk-|gh[pousr]_|xox[baprs]-)/iu.test(value)?value:undefined;
const signalName=value=>typeof value==='string'&&/^SIG[A-Z0-9]+$/u.test(value)?value:undefined;
const exit=value=>Number.isInteger(value)&&value>=0&&value<=255?value:undefined;
const count=value=>Number.isSafeInteger(value)&&value>=0?value:undefined;
const put=(object,key,value)=>{if(value!==undefined)object[key]=value;};

function testCounts(value){
  if(!value||count(value.passed)===undefined||count(value.failed)===undefined)return;
  const result={passed:value.passed,failed:value.failed};
  put(result,'skipped',count(value.skipped));
  return result;
}

function artifact(value){
  if(!value||typeof value.sha256!=='string'||!(/^[a-f0-9]{64}$/u.test(value.sha256))||count(value.bytes)===undefined)return;
  return {sha256:value.sha256,bytes:value.bytes};
}

// Accept evidence only from a registered host adapter. Deliberately project
// identifiers and outcomes rather than persisting executable args, output,
// workspace paths or agent-authored claims.
export function projectTaskExecutionEvidence(value){
  if(value?.version!==1||!opaque(value.id)||!opaque(value.backend)||!originKinds.has(value.source))return;
  const result={version:1,id:value.id,backend:value.backend,source:value.source};
  if(value.process){
    const process={};
    if(typeof value.process.started==='boolean')process.started=value.process.started;
    put(process,'exitCode',exit(value.process.exitCode));
    put(process,'signal',signalName(value.process.signal));
    put(process,'errorCode',opaque(value.process.errorCode));
    if(Object.keys(process).length)result.process=process;
  }
  if(value.session){
    const session={};
    put(session,'id',opaque(value.session.id));
    put(session,'turnId',opaque(value.session.turnId));
    if(typeof value.session.established==='boolean')session.established=value.session.established;
    if(typeof value.session.completed==='boolean')session.completed=value.session.completed;
    if(Object.keys(session).length)result.session=session;
  }
  const ids=new Set();
  result.steps=(Array.isArray(value.steps)?value.steps:[]).flatMap(step=>{
    if(!opaque(step?.id)||ids.has(step.id)||!phases.has(step.phase))return [];
    ids.add(step.id);
    const fact={id:step.id,phase:step.phase};
    if(typeof step.commandId==='string'&&/^[a-f0-9]{24}$/u.test(step.commandId))fact.commandId=step.commandId;
    put(fact,'exitCode',exit(step.exitCode));
    put(fact,'signal',signalName(step.signal));
    put(fact,'errorCode',opaque(step.errorCode));
    if(observations.has(step.outcome))fact.outcome=step.outcome;
    if(opaque(step.retryOf?.reportId)&&opaque(step.retryOf?.stepId))
      fact.retryOf={reportId:step.retryOf.reportId,stepId:step.retryOf.stepId};
    if(step.phase==='test')put(fact,'tests',testCounts(step.tests));
    if(step.phase==='build')put(fact,'artifact',artifact(step.artifact));
    return [fact];
  });
  if(value.truncated===true)result.truncated=true;
  return result;
}

export function taskVerification(reports){
  const byPhase=new Map(verificationPhases.map(phase=>[phase,[]]));
  const key=(reportId,stepId)=>JSON.stringify([reportId,stepId]);
  for(const report of reports)for(const step of report.steps){
    const checks=byPhase.get(step.phase);
    if(!checks)continue;
    const {phase,id,exitCode,signal,errorCode,tests,artifact,outcome,retryOf}=step;
    const failed=!!signal||exitCode>0||tests?.failed>0;
    const verified=exitCode===0&&(phase==='test'?tests?.passed>0&&!tests.failed:phase==='build'?!!artifact:phase==='remote'&&outcome==='completed');
    const status=outcome==='transport-unknown'?'transport_unknown':outcome==='not-run'?'unverified':
      failed?'failed':verified?'verified':exitCode===0?'command_succeeded':'unverified';
    checks.push({status,
      reportId:report.id,stepId:id,...(exitCode!==undefined?{exitCode}:{}),...(signal?{signal}:{}),
      ...(errorCode?{errorCode}:{}),...(tests?{tests}:{}),...(artifact?{artifact}:{}),...(retryOf?{retryOf}:{})});
  }
  return Object.fromEntries([...byPhase].map(([phase,checks])=>{
    if(!checks.length)return [phase,{status:'unverified'}];
    const live=new Map();
    for(const check of checks){
      if(check.retryOf&&['verified','failed','command_succeeded'].includes(check.status))
        live.delete(key(check.retryOf.reportId,check.retryOf.stepId));
      live.set(key(check.reportId,check.stepId),check.status);
    }
    const states=new Set(live.values());
    const status=states.size===1?states.values().next().value:'mixed';
    return [phase,{status,checks}];
  }));
}
