import {matchesToolSchema} from '../plugins/tool-package.mjs';

const imageNames=new Set(['suna_generate_image','suna_selfie']);
export function isDirectImageTool(tool){
  return imageNames.has(tool?.name)&&tool.permissionId==='plugin:suna-codex-image:'+tool.name;
}
const controls={
  async:{type:'boolean',description:'默认同步。传 true 会受理后台任务并立即结束本轮。'},
  callback_msg:{type:'string',minLength:1,maxLength:4000,description:'异步完成或失败时交给原角色的回调说明。'},
};
export function imageTaskDefinition(tool){
  return {...tool,terminate:'dynamic',
    description:tool.description+' 需要后台处理时单独调用，传 async:true 和 callback_msg，结果将回到原角色。',
    parameters:{...tool.parameters,properties:{...tool.parameters?.properties,...controls}}};
}
export function directImageHandler(definition,generate,submit){
  return async(args,execution)=>{
    if(!args||!Object.hasOwn(args,'async')&&!Object.hasOwn(args,'callback_msg'))return generate(args,execution);
    const {async:background=false,callback_msg,...image}=args;
    if(typeof background!=='boolean'||callback_msg!==undefined&&(!matchesToolSchema(callback_msg,controls.callback_msg)||!callback_msg.trim()))
      throw Object.assign(new Error('图片任务参数无效'),{code:'IMAGE_ARGUMENTS_INVALID'});
    if(!background)return generate(image,execution);
    if(!callback_msg?.trim()||!matchesToolSchema(image,definition.parameters))
      throw Object.assign(new Error('请提供图片需求和回调说明'),{code:'IMAGE_ARGUMENTS_INVALID'});
    return submit(image,callback_msg.trim());
  };
}
