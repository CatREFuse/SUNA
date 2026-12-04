// Load the executor from the selected DSH, including its config and confinement policy.
import {createRequire} from 'node:module';
import {realpath} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {isCodingCliCommand} from './coding-cli-command.mjs';
import {scopedPushCommand} from './native-push-scope.mjs';

const resolve = createRequire(pathToFileURL(await realpath(process.argv[1]))).resolve;
const {SandboxBashExecutor} = await import(pathToFileURL(resolve('@deepseek-ai/dsh-bash-sandbox')).href);

export default class NativeCommandShell extends SandboxBashExecutor {
  resolve(request) {
    const command=scopedPushCommand(request.command);
    const spec = super.resolve(command===request.command?request:{...request,command});
    if (request.timeoutMs === undefined && isCodingCliCommand(spec.command)) {
      // DSH still awaits this foreground handle and passes its original AbortSignal.
      // Only the deadline is disabled. Zero in the result denotes no deadline.
      return {...spec, onExpiry:'none', timeoutMs:0};
    }
    return spec;
  }

  execute(spec) {
    if (!process.env.SUNA_NATIVE_COMMAND_PATH) return super.execute(spec);
    const env = {PATH:process.env.SUNA_NATIVE_COMMAND_PATH, ...spec.env};
    return super.execute({...spec, env});
  }
}
