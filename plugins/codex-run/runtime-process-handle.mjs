import {once} from 'node:events';

export function runtimeProcessResult(child){
  // Both handle forms are remote-runtime transports. No OS PID or
  // ChildProcess fallback enters this adapter.
  const exited=child.exited??once(child,'close').then(([code,signal])=>({code,signal}));
  return {
    exited,
    stop:async()=>{
      if(typeof child.stop==='function')return child.stop();
      child.kill();
      await exited;
    },
  };
}
