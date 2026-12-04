import { httpError } from './security.mjs';

const manualMomentBodyLimit = 32 * 1024;
const route = /^\/characters\/([^/]+)\/(moments(?:\/settings)?|schedule)(?:\/([^/]+))?$/;
const groupScheduleRoute = /^\/conversations\/([^/]+)\/(schedule)(?:\/([^/]+))?$/;
function decode(value) {
  try { return decodeURIComponent(value); }
  catch { throw httpError(400,'INVALID_ARGUMENT','标识编码无效'); }
}
export function createRoleActivityRoutes({book,writeJson,readJson,isClosing}) {
  return async ({req,res,url,pathname,method})=>{
    const groupMatch=groupScheduleRoute.exec(pathname);
    const match=groupMatch??route.exec(pathname);
    if(!match) return false;
    const [,encodedId,resource,encodedTask]=match;
    if(encodedTask&&resource!=='schedule')return false;
    if(isClosing())throw httpError(503,'SERVICE_CLOSING','沙之书正在关闭');
    const scopeId=decode(encodedId), taskId=encodedTask?decode(encodedTask):null;
    const allowed=resource.startsWith('moments')?['GET','POST']:taskId?['POST']:['GET'];
    if(!allowed.includes(method)){
      res.setHeader('allow',allowed.join(', '));
      throw httpError(405,'METHOD_NOT_ALLOWED','请求方式无效');
    }
    let result;
    if(groupMatch){
      if(taskId){
        const input=await readJson(req,2048);
        if(isClosing())throw httpError(503,'SERVICE_CLOSING','沙之书正在关闭');
        result=book.setGroupScheduleEnabled(scopeId,taskId,input);
      }else result=book.listGroupSchedule(scopeId);
    }else if(resource==='moments'&&method==='POST'){
      const input=await readJson(req,manualMomentBodyLimit);
      if(isClosing())throw httpError(503,'SERVICE_CLOSING','沙之书正在关闭');
      result=book.createManualMoment(scopeId,input);
    }else if(resource==='moments'){
      const limit=url.searchParams.get('limit'), before=url.searchParams.get('before');
      if(limit!==null&&!/^[1-9][0-9]{0,2}$/.test(limit))throw httpError(400,'INVALID_ARGUMENT','分页数量必须为 1–100');
      result=book.listCharacterMoments(scopeId,{limit:limit===null?30:Number(limit),before});
    }else if(resource==='moments/settings'){
      result=method==='GET'?book.getMomentSettings(scopeId):book.updateMomentSettings(scopeId,await readJson(req,2048));
    }else result=taskId?book.setScheduleEnabled(scopeId,taskId,await readJson(req,2048)):book.listSchedule(scopeId);
    writeJson(res,200,result);
    return true;
  };
}
