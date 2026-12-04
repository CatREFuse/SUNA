import NativeCommandShell from './native-command-shell.mjs';
import {protectedRuntimePaths} from './native-managed-runtime-paths.mjs';

const profile=[
  '(version 1)','(deny default)','(allow process-fork process-exec sysctl-read)',
  '(allow network*)',
  '(allow file-read* file-write* file-map-executable)','(allow signal (target same-sandbox))',
  '(allow ipc-posix-shm-read* (ipc-posix-name-prefix "apple.cfprefs."))',
  '(deny process-exec (literal "/usr/bin/sudo") (literal "/usr/bin/su"))',
  ...protectedRuntimePaths.map(root=>`(deny file-read* file-write* (subpath ${JSON.stringify(root)}))`),
  '(allow mach-lookup (global-name "com.apple.cfprefsd.daemon") (global-name "com.apple.cfprefsd.agent"))',
].join('\n');

export default class NativeAdministratorShell extends NativeCommandShell {
  resolve(request){
    const spec=super.resolve(request);
    // Keep routing through the confinement provider, even if the standing
    // session preset was previously set to danger-full-access.
    return {...spec,sandboxPolicy:{...spec.sandboxPolicy,mode:'workspace-write'}};
  }
  confine(command,_policy,signal){
    signal?.throwIfAborted();
    if(process.platform!=='darwin')throw new Error('Administrator filesystem sandbox unavailable');
    return {argv:['/usr/bin/sandbox-exec','-p',profile,'/bin/bash','--noprofile','--norc','-c',command],enforcement:'full',
      denialSignatures:['operation not permitted','permission denied'],
      runnerFailureRules:[{fatalSignatures:['sandbox_init:','sandbox-exec:']}]};
  }
}
