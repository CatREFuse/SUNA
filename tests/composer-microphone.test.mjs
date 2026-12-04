import test from 'node:test';
import assert from 'node:assert/strict';
import {createComposerMicrophonePermissions} from '../desktop/composer-microphone.mjs';

const origin='http://127.0.0.1:4260';
const url=origin+'/';
const requestDetails={requestingUrl:url,isMainFrame:true,securityOrigin:origin,mediaTypes:['audio']};
const checkDetails={...requestDetails,mediaType:'audio'};

test('only the trusted desktop main frame can request or check microphone permission',()=>{
  const main={getURL:()=>url};
  const foreignWindow={getURL:()=>url};
  const permissions=createComposerMicrophonePermissions({getMainContents:()=>main,getRendererUrl:()=>url});
  const request=(contents,permission,details)=>{
    let allowed;
    permissions.request(contents,permission,value=>{allowed=value},details);
    return allowed;
  };

  assert.equal(request(main,'media',requestDetails),true);
  assert.equal(permissions.check(main,'media',origin,checkDetails),true);
  for(const details of [
    {...requestDetails,mediaTypes:['video']},
    {...requestDetails,mediaTypes:['audio','video']},
    {...requestDetails,mediaTypes:undefined},
    {...requestDetails,requestingUrl:undefined},
    {...requestDetails,isMainFrame:false},
    {...requestDetails,requestingUrl:origin+'/plugins/iframe'},
    {...requestDetails,requestingUrl:url+'?window=management'},
    {...requestDetails,requestingUrl:url+'?pet'},
    {...requestDetails,requestingUrl:url+'?preview'},
    {...requestDetails,requestingUrl:'https://suna.invalid/'},
    {...requestDetails,securityOrigin:'https://suna.invalid'},
  ])assert.equal(request(main,'media',details),false);
  assert.equal(request(main,'display-capture',requestDetails),false);
  assert.equal(request(foreignWindow,'media',requestDetails),false);
  assert.equal(permissions.check(null,'media',origin,checkDetails),false);
  assert.equal(permissions.check(foreignWindow,'media',origin,checkDetails),false);
  assert.equal(permissions.check(main,'media','https://suna.invalid',checkDetails),false);
  assert.equal(permissions.check(main,'media',origin,{...checkDetails,isMainFrame:false}),false);
  assert.equal(permissions.check(main,'media',origin,{...checkDetails,mediaType:'video'}),false);
});
