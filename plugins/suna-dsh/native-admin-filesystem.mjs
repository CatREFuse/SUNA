import {createRequire} from 'node:module';
import {realpath} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {isProtectedRuntimePath} from './native-managed-runtime-paths.mjs';

const resolve=createRequire(pathToFileURL(await realpath(process.argv[1]))).resolve;
const {SandboxedFileSystem}=await import(pathToFileURL(resolve('@deepseek-ai/dsh-fs-sandbox')).href);

export default class NativeAdministratorFilesystem extends SandboxedFileSystem {
  async resolve(filename){
    const target=await super.resolve(filename);
    if(isProtectedRuntimePath(target.targetKey))throw Object.assign(new Error('宿主运行时状态受保护。'),{code:'FS_SANDBOX_DENIED'});
    return target;
  }
  async checkedTarget(target){
    return this.resolve(target.displayPath);
  }
}
