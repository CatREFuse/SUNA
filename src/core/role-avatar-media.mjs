import {archivedImageReference} from './archive-image-reference.mjs';
import {avatarCaptureCode} from '../client/selfie-failure.mjs';

export const avatarToolDefinition=Object.freeze({
  description:'获取当前角色的应用内头像（inAppAvatar）和桌宠画布截图（avatar）。成功的图片可用 ref 调用 read_message_image 查看，或用 src 通过 send_message 发送。两张图分别返回可用状态。',
  parameters:{type:'object',properties:{},additionalProperties:false},
  terminate:false,
});

const withCode=code=>Object.assign(new Error(code),{code});

/** Only the current character canvas is an avatar reference. */
export async function capturePetAvatar(character,{media,capture,signal,assertCurrent}){
  assertCurrent();signal?.throwIfAborted();
  if(typeof capture!=='function')throw withCode('SELFIE_AVATAR_UNAVAILABLE');
  try{
    const picture=await media.getSelfie(character,{signal,capture:async input=>{
      const result=await capture(input);
      if(result?.source?.scope!=='character'||result.source.sceneId!==undefined)throw withCode('SELFIE_SOURCE_MISMATCH');
      return result;
    }});
    assertCurrent();signal?.throwIfAborted();
    return picture;
  }catch(error){
    signal?.throwIfAborted();assertCurrent();
    throw withCode(avatarCaptureCode(error?.code));
  }
}

export async function getRoleAvatarImages(character,{media,readAvatar,capture,signal,assertCurrent}){
  function check(){signal?.throwIfAborted();assertCurrent();}
  async function expose(picture){
    check();
    const archive=await media.persist(picture.src);
    check();
    if(archive.sha256!==picture.sha256)throw new Error('角色图像内容已改变');
    const {mime,width,height,sha256}=archive;
    return {status:'available',type:'image',src:picture.src,ref:archivedImageReference(archive.url),mime,width,height,sha256,...(picture.capturedAt?{capturedAt:picture.capturedAt}:{})};
  }
  const [portrait,pet]=await Promise.allSettled([
    (async()=>{
      const image=await readAvatar?.(character);
      try{
        check();
        if(!Buffer.isBuffer(image?.data))throw withCode('IN_APP_AVATAR_UNAVAILABLE');
        return await expose(await media.persistAvatarBytes(image.data));
      }finally{if(Buffer.isBuffer(image?.data))image.data.fill(0);}
    })(),
    capturePetAvatar(character,{media,capture,signal,assertCurrent}).then(expose),
  ]);
  check();
  const inAppAvatar=portrait.status==='fulfilled'?portrait.value:{status:'unavailable',code:portrait.reason?.code==='IN_APP_AVATAR_UNAVAILABLE'?'IN_APP_AVATAR_UNAVAILABLE':'IN_APP_AVATAR_READ_FAILED'};
  const avatar=pet.status==='fulfilled'?pet.value:{status:'unavailable',code:avatarCaptureCode(pet.reason?.code)};
  const available=Number(inAppAvatar.status==='available')+Number(avatar.status==='available');
  return {ok:available>0,status:available===2?'completed':available===1?'partial':'unavailable',inAppAvatar,avatar,terminate:false};
}
