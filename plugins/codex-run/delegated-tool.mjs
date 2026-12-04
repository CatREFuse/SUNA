import path from 'node:path';
import {tmpdir} from 'node:os';
import {createDelegatedCodexProvider} from '../../src/client/delegated-codex-provider.mjs';
import {createDelegatedCodexRunner} from './delegated-codex-runner.mjs';
import {createLocalDevelopmentRunner,localDevelopmentBackends} from './local-development-backends.mjs';
import {createScopedModelProvider} from './scoped-model-provider.mjs';


const denied=()=>Object.assign(new Error('原项目授权或运行权限已失效。'),{code:'TASK_PROJECT_DENIED'});
const invalid=()=>Object.assign(new Error('编码任务参数无效。'),{code:'TASK_ARGUMENTS_INVALID'});

export function bindDelegatedTaskTools({registry,runtimeDir,dataDir,toolServices}){
  const run=toolServices.runDelegatedCodex??createDelegatedCodexRunner({
    executable:toolServices.codexExecutable??'codex',
    jobRoot:tmpdir(),
    openModelSession:createDelegatedCodexProvider({registry,runtimeDir,credentialDir:path.join(dataDir,'runtime/client-auth')}),
  });
  const runBackend=toolServices.runLocalDevelopment??createLocalDevelopmentRunner({
    executables:toolServices.localDevelopmentExecutables,
    openModelSession:createScopedModelProvider({registry}),
  });
  return createDelegatedCodexTool({run,runBackend});
}

export function createDelegatedCodexTool({run,runBackend}){
  return ({task,person,conv,taskWorkspace,executionCwd,workspaceScope,projectIdentity,assertCurrent,hostFilesystemAuthority,scopedProject=false,developmentNetwork=false,signal})=>{
    const accountFilesystem=hostFilesystemAuthority?.mode==='administrator';
    const allowed=()=>{
      if(signal.aborted)return false;
      try{return assertCurrent()!==false&&(!accountFilesystem||hostFilesystemAuthority.assertCurrent()!==false);}catch{return false;}
    };
    if(!allowed())return [];
    const entries=[{
      definition:{name:'run_codex',description:'用户要求用 Codex 开发、测试或部署时优先调用此工具，它启动受控且独立配置的 Codex。填写编码目标，按实际命令退出码分别报告测试、构建和远程查询。要核验测试数量，可传测试 JSON 报告相对路径并在独立测试命令指定相同 reporter 输出；串联多个测试套件的既有命令不要追加 reporter 参数。要核验构建文件，可传构建产物相对路径并单独运行构建。模型完成和进程退出 0 不能证明这些步骤通过。写入范围受当前 DSH 沙箱和审核策略约束。',terminate:false,completionPolicy:'wait-for-exit',runtimeProcess:true,
        parameters:{type:'object',properties:{prompt:{type:'string',minLength:1,maxLength:20000},
          verification:{type:'object',properties:{testReport:{type:'string',maxLength:2048},buildArtifact:{type:'string',maxLength:2048}},additionalProperties:false}},
          required:['prompt'],additionalProperties:false}},
      allowed,
      executionEvidence:value=>value?.executionEvidence,
      async handler(args,toolContext){
        if(!args||Object.keys(args).some(key=>!['prompt','verification'].includes(key))||
          args.verification!==undefined&&(!args.verification||typeof args.verification!=='object'||Array.isArray(args.verification)||
            Object.keys(args.verification).some(key=>!['testReport','buildArtifact'].includes(key)))||typeof args.prompt!=='string'||!args.prompt.trim()||args.prompt.length>20000)throw invalid();
        const check=()=>{signal.throwIfAborted();if(!allowed())throw denied();};
        check();
        const receipt=await run({taskId:task.id,revision:task.revision,characterId:person.id,conversationId:conv.id,
          workspace:taskWorkspace,projectRoot:executionCwd,projectIdentity,...(!scopedProject&&hostFilesystemAuthority?{hostFilesystemAuthority}:{}),scopedProject,developmentNetwork,runtimeProcess:toolContext?.runtimeProcess,prompt:args.prompt,verification:args.verification,signal,assertCurrent:check});
        return {...receipt,workspaceScope};
      },
    }];
    if(scopedProject&&typeof runBackend==='function')entries.push({
      definition:{name:'run_development_backend',description:'在本轮已授权项目运行用户指明的本机开发后端。Codex 使用 run_codex，已在本轮的 DSH 子任务用原生工具。其他后端按实际可用性运行。agy-acp 缺省复用本机原生登录与默认模型；指定供应商、模型或 auth=client 时使用独立 Client 配置，不在失败后切换账号。用户指定 agy 供应商或模型时可填写已配置的名称或 ID。失败请报告具体原因，不改用其他后端。',terminate:false,completionPolicy:'wait-for-exit',runtimeProcess:true,
        parameters:{type:'object',properties:{backend:{type:'string',enum:localDevelopmentBackends},prompt:{type:'string',minLength:1,maxLength:20000},auth:{type:'string',enum:['native','client']},provider:{type:'string',minLength:1,maxLength:200},model:{type:'string',minLength:1,maxLength:200}},required:['backend','prompt'],additionalProperties:false}},
      allowed,
      async handler(args,toolContext){
        if(!args||Object.keys(args).some(key=>!['backend','prompt','provider','model','auth'].includes(key))||
          !localDevelopmentBackends.includes(args.backend)||typeof args.prompt!=='string'||!args.prompt.trim()||args.prompt.length>20000)throw invalid();
        if(args.auth!==undefined&&(!['native','client'].includes(args.auth)||args.backend!=='agy-acp'))throw invalid();
        const modelSelection=args.provider===undefined&&args.model===undefined?undefined:{provider:args.provider,model:args.model};
        if(modelSelection&&(!['agy','agy-acp'].includes(args.backend)||Object.values(modelSelection).some(value=>
          value!==undefined&&(typeof value!=='string'||!value.trim()||value.length>200))))throw invalid();
        if(args.auth==='native'&&modelSelection)throw invalid();
        const check=()=>{signal.throwIfAborted();if(!allowed())throw denied();};
        check();
        const receipt=await runBackend({backend:args.backend,prompt:args.prompt,projectRoot:executionCwd,projectIdentity,developmentNetwork,
          taskId:task.id,revision:task.revision,runtimeProcess:toolContext?.runtimeProcess,signal,assertCurrent:check,
          ...(modelSelection?{modelSelection}:{}),...(args.auth?{auth:args.auth}:{})});
        check();
        return {...receipt,workspaceScope};
      },
    });
    return entries;
  };
}
