import {execFile} from 'node:child_process';
import {setTimeout as delay} from 'node:timers/promises';
import {promisify} from 'node:util';

const exec=promisify(execFile);
const tableScript=`IO.popen(["/bin/ps", "-axo", "pid=,ppid=,state=,lstart="]) { |io| io.each_line { |l| p=l.split; begin; puts ([p[0],p[1],Process.getsid(p[0].to_i),p[2],p[3..].join(" ")].join("\\t")); rescue Errno::ESRCH,Errno::EPERM; end } }`;
async function processTable(){
  const {stdout}=await exec('/usr/bin/ruby',['--disable-gems','-e',tableScript],
    {env:{PATH:'/usr/bin:/bin',LANG:'C'},timeout:3000,maxBuffer:4*1024*1024});
  return stdout.trim().split('\n').filter(Boolean).map(line=>{
    const [pid,ppid,session,state,started]=line.split('\t');
    return {pid:Number(pid),ppid:Number(ppid),session:Number(session),started,state};
  });
}

export function trackProcessSession(pid,{observeOwned}={}){
  const owned=new Map();
  let pending,stopTask;
  function signal(target,code){
    try{process.kill(target,code);}catch(error){if(error.code!=='ESRCH')throw error;}
  }
  const sample=()=>pending??=(async()=>{
    const [rows,marked]=await Promise.all([processTable(),observeOwned?.()]);
    const members=new Set(marked);
    for(const row of rows)if(row.session===pid||owned.get(row.pid)===row.started)members.add(row.pid);
    for(let added=true;added;){
      added=false;
      for(const row of rows)if(members.has(row.ppid)&&!members.has(row.pid)){members.add(row.pid);added=true;}
    }
    const matched=rows.filter(row=>members.has(row.pid));
    owned.clear();
    for(const row of matched)owned.set(row.pid,row.started);
    return matched.filter(row=>!row.state.startsWith('Z'));
  })().finally(()=>{pending=undefined;});
  const timer=pid?setInterval(()=>void sample().catch(()=>{}),300):null;
  timer?.unref();
  if(pid)void sample().catch(()=>{});
  const stop=({freeze=false}={})=>{
    clearInterval(timer);
    if(!pid)return Promise.resolve();
    if(freeze&&!stopTask)try{signal(-pid,'SIGSTOP');}catch{/* Individual children are stopped after enumeration. */}
    return stopTask??=(async()=>{
      for(let attempt=0;attempt<100;attempt++){
        const members=await sample();
        if(!members.length)return;
        for(const {pid:member} of members)signal(member,'SIGSTOP');
        for(const {pid:member} of await sample())signal(member,'SIGKILL');
        await delay(25);
      }
      throw new Error('Process session cleanup was not confirmed');
    })();
  };
  const confirmed=async()=>!observeOwned||(await observeOwned()).includes(pid);
  const identify=async member=>{
    if(!pid||stopTask)return;
    const process=(await sample()).find(row=>row.pid===member);
    if(!stopTask)return process?.started;
  };
  return {stop,identify,confirmed};
}
