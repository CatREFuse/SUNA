// Give tests precise control of the private-chat batch window. A call to
// advanceNext waits for a real timer to be armed by the normal incoming path.
export function directBatchClock(){
  let now=Date.now(),sequence=0,notify;
  const scheduled=new Map();
  return {
    timers:{now:()=>now,setTimeout(fn,delay){
      const id=++sequence;scheduled.set(id,{fn,at:now+delay});notify?.();return id;
    },clearTimeout:id=>scheduled.delete(id)},
    async advanceNext(){
      if(!scheduled.size)await new Promise(resolve=>{notify=resolve;});
      notify=undefined;
      const [id,timer]=[...scheduled].sort((a,b)=>a[1].at-b[1].at)[0];
      now=timer.at;scheduled.delete(id);timer.fn();
    }
  };
}
