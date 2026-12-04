// Managed DSH receives only trusted Host proxy variables. Invalid configuration
// disables its native public web backend, never the core/Client runtime itself.
export const NATIVE_WEB_PROXY_UNAVAILABLE_ENV='SUNA_NATIVE_WEB_PROXY_UNAVAILABLE';
export const MANAGED_DSH_PROXY_KEYS=Object.freeze(['http_proxy','HTTP_PROXY','https_proxy','HTTPS_PROXY','all_proxy','ALL_PROXY','no_proxy','NO_PROXY']);
const unavailable=()=>({[NATIVE_WEB_PROXY_UNAVAILABLE_ENV]:'1'});
export function managedDshProxyEnvironment(source=process.env){
 const result={};
 try{
  if(!source||typeof source!=='object'||Array.isArray(source))return unavailable();
  for(const name of MANAGED_DSH_PROXY_KEYS){
   const raw=source[name];if(raw===undefined)continue;if(typeof raw!=='string'||/[\p{Cc}\p{Cf}]/u.test(raw))return unavailable();
   if(name.toLowerCase()==='no_proxy'&&(raw.length>4096||/[^\x20-\x7e]/.test(raw)))return unavailable();
   const value=raw.trim();if(!value)continue;
   if(name.toLowerCase()==='no_proxy'){
    if(value.length>4096||!/^[a-zA-Z0-9.*:_\-[\]/, ]+$/.test(value)||value.split(/[, ]+/).filter(Boolean).length>256)return unavailable();
   }else{
    if(raw!==value||value.length>2048||/\s|\\|[?#]/.test(value)||!/^https?:\/\/[^/?#\\]+\/?$/i.test(value))return unavailable();
    const uri=new URL(value);
    if(!['http:','https:'].includes(uri.protocol)||!uri.hostname||uri.username||uri.password||/^https?:\/\/[^/]*@/i.test(value)||uri.pathname!=='/'||uri.search||uri.hash)return unavailable();
   }
   // Preserve both spellings when configured. Official policy selects the
   // first nonblank lowercase, then uppercase, plus its ALL/HTTPS fallback.
   result[name]=value;
  }
  return result;
 }catch{return unavailable();}
}
