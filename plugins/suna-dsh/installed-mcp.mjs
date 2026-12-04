import {createHash} from 'node:crypto';

const connectorModule='@deepseek-ai/dsh-mcp-client';
const serverNamePattern=/^[A-Za-z0-9_-]{1,32}$/u;

export function listInstalledMcp(loader){
  if(typeof loader?.entries!=='function')return [];
  const items=new Map();
  for(const entry of loader.entries()){
    const config=entry.options?.config;
    if(entry.options?.name!==connectorModule||typeof config?.serverName!=='string'||
      !serverNamePattern.test(config.serverName)||typeof entry.id!=='string')continue;
    const id='mcp:'+createHash('sha256').update(JSON.stringify([entry.id,config.serverName])).digest('hex');
    const status=entry.options.disabled===true?'disabled':entry.fiber?'configured':'unavailable';
    items.set(id,{id,kind:'mcp',scope:'runtime',name:config.serverName,description:'',status});
  }
  return [...items.values()];
}
