// Host dependencies of the managed macOS curl and OpenSSH clients.
const leaf = value => `(literal ${JSON.stringify(value)})`;
const sslFiles = ['/private/etc/ssl/openssl.cnf','/private/etc/ssl/cert.pem','/etc/ssl/cert.pem'];
const sslParents = ['/private','/private/etc','/private/etc/ssl','/etc','/etc/ssl'];
const uidLookup = 'com.apple.system.opendirectoryd.libinfo';
export const openssh = '/usr/bin/ssh';
export function developmentNetworkRules(port){
  if(!Number.isInteger(port)||port<1||port>65535)throw new Error('Invalid development network port');
  return [
    `(allow network-outbound (remote ip "localhost:${port}"))`,
    '(allow network-bind network-inbound (local ip "localhost:*"))',
    `(allow file-read-metadata ${sslParents.map(leaf).join(' ')})`,
    `(allow file-read* ${[...sslFiles,openssh].map(leaf).join(' ')})`,
    `(allow mach-lookup (global-name ${JSON.stringify(uidLookup)}))`,
  ];
}

export function developmentNetworkEnvironment(lease,{modelPort}={}){
  developmentNetworkRules(lease.port);
  const env=lease.shellEnv;
  const proxy=new URL(env?.HTTPS_PROXY??env?.HTTP_PROXY);
  if(proxy.protocol!=='http:'||proxy.hostname!=='127.0.0.1'||Number(proxy.port)!==lease.port||proxy.pathname!=='/'||proxy.search||proxy.hash)
    throw new Error('Invalid development network proxy');
  const exactBypass=modelPort? '127.0.0.1:'+modelPort : '';
  return {
    HTTP_PROXY:proxy.href, HTTPS_PROXY:proxy.href, http_proxy:proxy.href, https_proxy:proxy.href,
    NO_PROXY:exactBypass, no_proxy:exactBypass, NODE_USE_ENV_PROXY:'1',
  };
}
