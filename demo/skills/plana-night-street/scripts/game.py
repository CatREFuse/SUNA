#!/usr/bin/env python3
"""Local dependency controller. No credential output, process adoption, or game reset."""
import argparse, fcntl, json, os, shutil, signal, subprocess, sys, time
from pathlib import Path
from urllib.request import urlopen
KIND = 'street'
PORT = 38771 if KIND == 'gomoku' else 38773
REL = 'games/plana-gomoku-mcp/classroom3d' if KIND == 'gomoku' else 'games/plana-japanese-street'
ENV = 'PLANA_GOMOKU_PROJECT' if KIND == 'gomoku' else 'PLANA_STREET_PROJECT'
ENTRY = 'src/server.js' if KIND == 'gomoku' else 'scripts/server.mjs'
URL = f'http://127.0.0.1:{PORT}'
def project():
    if os.environ.get(ENV): p = Path(os.environ[ENV]).expanduser().resolve()
    else:
        starts = [Path.cwd(), Path(__file__).resolve().parent]
        p = next((q / REL for s in starts for q in [s, *s.parents] if (q / REL / ENTRY).is_file()), None)
        if p is None: raise RuntimeError(f'Set {ENV} to the approved existing game project')
    if not (p / ENTRY).is_file() or not (p / 'package-lock.json').is_file(): raise RuntimeError('Project dependency missing')
    package = json.loads((p / 'package.json').read_text())
    expected = 'plana-gomoku-mcp' if KIND == 'gomoku' else 'plana-japanese-street'
    if package.get('name') != expected: raise RuntimeError('Unexpected project')
    return p

def cmd(*args): return subprocess.check_output(args, text=True, stderr=subprocess.DEVNULL).strip()
def listener():
    try: return [int(x) for x in cmd('lsof','-nP','-t',f'-iTCP:{PORT}','-sTCP:LISTEN').splitlines()]
    except subprocess.CalledProcessError as e:
        if e.returncode == 1: return []
        raise

def identity(pid, p):
    cwd = cmd('lsof','-a','-p',str(pid),'-d','cwd','-Fn').splitlines()
    command = cmd('ps','-p',str(pid),'-o','command=')
    if 'n'+str(p) not in cwd or ENTRY not in command: raise RuntimeError('PID/project/command mismatch; refusing')
    return cmd('ps','-p',str(pid),'-o','lstart=')

def probe(p):
    ids = listener()
    if not ids: return None
    if len(ids) != 1: raise RuntimeError('Ambiguous listener')
    pid = ids[0]; born = identity(pid, p)
    with urlopen(URL + ('/api/state' if KIND == 'gomoku' else '/health'), timeout=4) as r: state = json.load(r)
    if KIND == 'gomoku':
        if not all(k in state for k in ('instance_id','game_id','revision','board')) or len(state['board']) != 225: raise RuntimeError('Wrong game service')
    elif state.get('app') != 'koharu-street' or state.get('pid') != pid: raise RuntimeError('Wrong street service')
    return dict(pid=pid, born=born, state=state)

def checkpoint(p, live=None):
    file = p / '.runtime/game-snapshot.json'
    if not file.is_file(): raise RuntimeError('No checkpoint; refusing stop/restart or implicit new game')
    # Existing game module replays all legal moves and checks the snapshot. Never prints session contents.
    subprocess.run([shutil.which('node') or 'node','--input-type=module','-e',
        "import {loadCheckpoint} from './src/checkpoint.js'; await loadCheckpoint(process.argv[1]);",str(file)],cwd=p,check=True,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
    if live:
        saved=json.loads(file.read_text()); saved=saved.get('state',saved)
        for k in ('game_id','revision','board','status','turn','moves'):
            if saved.get(k) != live.get(k): raise RuntimeError('Checkpoint not current; refusing stop')
    return file

def own(live, metadata, p):
    if not metadata.is_file(): raise RuntimeError('Existing service is not owned by this skill; no adoption or stop')
    record=json.loads(metadata.read_text())
    if any(record.get(k) != live[k] for k in ('pid','born')) or record.get('project') != str(p): raise RuntimeError('Ownership mismatch')
    identity(live['pid'],p)

def main():
    parser=argparse.ArgumentParser()
    parser.add_argument('action',choices=['health','status','url','start','stop','restart','get_game','make_move','resign','react','show_speech','pending','chat_status','reply'])
    parser.add_argument('payload',nargs='?',default='{}'); parser.add_argument('text',nargs='*'); parser.add_argument('--new-game',action='store_true')
    a=parser.parse_args(); p=project()
    if a.action=='url': print(URL+'/'); return
    if a.action in ('pending','chat_status','reply'):
        if not probe(p): raise RuntimeError('Game offline')
        args=['status' if a.action=='chat_status' else a.action]
        if a.action=='reply':
            if a.payload=='{}' or not a.text: raise RuntimeError('reply EVENT TEXT required')
            args += [a.payload, ' '.join(a.text)]
        raise SystemExit(subprocess.run([shutil.which('node') or 'node','scripts/chat-cli.mjs',*args],cwd=p).returncode)
    if a.action in ('get_game','make_move','resign','react','show_speech'):
        if KIND!='gomoku': raise RuntimeError('Street has no chat/Hook/remote state API')
        probe_result=probe(p)
        if not probe_result: raise RuntimeError('Game offline')
        env=os.environ.copy(); env['PLANA_RUNTIME_FILE']=str(p/'.runtime/connection.json')
        raise SystemExit(subprocess.run([shutil.which('node') or 'node','src/cli.js',a.action,a.payload],cwd=p,env=env).returncode)
    if a.action in ('health','status'):
        live=probe(p)
        if not live: print(json.dumps({'running':False,'url':URL+'/'})); raise SystemExit(1)
        result={'running':True,'url':URL+'/','pid':live['pid']}
        if KIND=='gomoku': result.update({k:live['state'].get(k) for k in ('instance_id','game_id','revision','status','turn')})
        else: result.update({'app':'koharu-street','scene_state':'browser/localStorage-v2; not remotely observed','chat_control':live['state'].get('chat')=='SHM/1.0','version':live['state'].get('version')})
        print(json.dumps(result)); return
    # Serialize this controller only; no existing service is ever taken over.
    runtime=p/'.skill-control'; runtime.mkdir(mode=0o700,exist_ok=True)
    with (runtime/'lock').open('a') as lock:
        fcntl.flock(lock,fcntl.LOCK_EX)
        metadata=runtime/'owner.json'; live=probe(p)
        if a.action=='start' and live:
            print(json.dumps({'running':True,'reused':True,'pid':live['pid'],'url':URL+'/'})); return
        if a.action in ('stop','restart'):
            if not live:
                if a.action=='stop': print('{"running":false,"already_stopped":true}'); return
            else:
                own(live,metadata,p)
                if KIND=='gomoku': checkpoint(p,live['state'])
                # Recheck immediately before signal. No killpg or force-kill fallback.
                again=probe(p)
                if not again or again['pid']!=live['pid'] or again['born']!=live['born']: raise RuntimeError('Process changed')
                os.kill(live['pid'],signal.SIGTERM)
                for _ in range(100):
                    if not listener(): break
                    time.sleep(.1)
                else: raise RuntimeError('Graceful stop timed out; no forced kill')
                if a.action=='stop': print('{"running":false,"stopped_owned_instance":true}'); return
        env=os.environ.copy(); env.pop('PLANA_RESTORE_FILE',None); env['PORT']=str(PORT)
        if KIND=='gomoku':
            file=p/'.runtime/game-snapshot.json'
            if file.exists(): env['PLANA_RESTORE_FILE']=str(checkpoint(p))
            elif not a.new_game: raise RuntimeError('No checkpoint; explicit authorized --new-game required')
        if not (p/'dist/index.html').is_file(): raise RuntimeError('Build missing; run npm ci and npm run build in the approved game project')
        child=subprocess.Popen([shutil.which('node') or 'node',ENTRY],cwd=p,env=env,start_new_session=True,stdin=subprocess.DEVNULL,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
        record={'pid':child.pid,'born':identity(child.pid,p),'project':str(p)}
        with metadata.open('w') as f: os.chmod(metadata,0o600); json.dump(record,f)
        for _ in range(60):
            if child.poll() is not None: raise RuntimeError('Server exited; existing checkpoint untouched')
            try:
                live=probe(p)
                if live and live['pid']==child.pid:
                    print(json.dumps({'running':True,'reused':False,'url':URL+'/','pid':child.pid,'restored':KIND=='gomoku' and 'PLANA_RESTORE_FILE' in env})); return
            except Exception: pass
            time.sleep(.1)
        raise RuntimeError('Startup unconfirmed; inspect owned process, do not start a duplicate')
if __name__=='__main__':
    try: main()
    except Exception as e:
        print('Error: '+str(e),file=sys.stderr); sys.exit(1)
