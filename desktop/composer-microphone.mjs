export function createComposerMicrophonePermissions({getMainContents,getRendererUrl}){
  function trustedRequest(contents,details,origin=details?.securityOrigin){
    if(!contents||contents!==getMainContents()||details?.isMainFrame!==true)return false;
    try{
      const expected=new URL(getRendererUrl());
      const actual=new URL(details.requestingUrl);
      const current=new URL(contents.getURL());
      if(!['http:','https:'].includes(expected.protocol))return false;
      const matches=url=>url.origin===expected.origin&&url.pathname===expected.pathname&&!url.username&&!url.password
        &&!['window','pet','preview'].some(key=>url.searchParams.has(key));
      return matches(actual)&&matches(current)&&(!origin||new URL(origin).origin===expected.origin);
    }catch{
      return false;
    }
  }

  return {
    check(contents,permission,origin,details){
      return permission==='media'&&details?.mediaType==='audio'&&trustedRequest(contents,details,origin);
    },
    request(contents,permission,callback,details){
      const types=details?.mediaTypes;
      callback(permission==='media'&&Array.isArray(types)&&types.length===1&&types[0]==='audio'&&trustedRequest(contents,details));
    },
  };
}
