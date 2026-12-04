export const MIN_BRIDGE_VERSION = '0.2.0';

function parse(value) {
  if(typeof value!=='string'||value.length>200)return null;
  const match=/^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/.exec(value);
  if(!match||match.slice(1,4).some(part=>part.length>1&&part[0]==='0'))return null;
  const pre=match[4]?.split('.')??[];
  if(pre.some(part=>/^\d+$/.test(part)&&part.length>1&&part[0]==='0'))return null;
  return {core:match.slice(1,4).map(BigInt),pre};
}

/** Strict SemVer precedence, including numeric prerelease IDs; build tags do not order. */
export function compareBridgeVersions(actual,minimum=MIN_BRIDGE_VERSION) {
  const left=parse(actual),right=parse(minimum);if(!left||!right)return null;
  for(let index=0;index<3;index++)if(left.core[index]!==right.core[index])return left.core[index]>right.core[index]?1:-1;
  if(!left.pre.length||!right.pre.length)return left.pre.length===right.pre.length?0:left.pre.length?-1:1;
  for(let index=0;index<Math.max(left.pre.length,right.pre.length);index++){
    const a=left.pre[index],b=right.pre[index];if(a===b)continue;if(a===undefined)return -1;if(b===undefined)return 1;
    const numericA=/^\d+$/.test(a),numericB=/^\d+$/.test(b);
    if(numericA&&numericB)return BigInt(a)>BigInt(b)?1:-1;
    if(numericA!==numericB)return numericA?-1:1;
    return a>b?1:-1;
  }
  return 0;
}

export function requireCurrentBridge(health) {
  if(health?.ok!==true)throw new Error('外部 DSH 桥接插件尚未就绪。');
  const comparison=compareBridgeVersions(health.pluginVersion);
  if(comparison===null||comparison<0)throw Object.assign(new Error(`请升级沙之书 DSH 桥接插件至 ${MIN_BRIDGE_VERSION} 或更新版本，再重新连接。`),{code:'BRIDGE_UPGRADE_REQUIRED'});
  if(health.apiVersion!==1)throw Object.assign(new Error('请升级沙之书 DSH 桥接插件，当前桥接协议与本应用不兼容。'),{code:'BRIDGE_PROTOCOL_UNSUPPORTED'});
  return health;
}
