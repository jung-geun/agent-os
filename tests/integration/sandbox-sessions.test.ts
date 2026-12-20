import {spawn} from 'node:child_process';
import {mkdir,mkdtemp,readFile,rm,stat,writeFile,symlink} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import {SandboxConnections,type LaunchMaster} from '../../apps/control/src/sandbox-connection.ts';
import {SandboxShell,type OpenChannel} from '../../apps/control/src/sandbox-shell.ts';
import {sandboxFile,sandboxBytes} from '../../apps/control/src/sandbox-files.ts';
import {workspaceTools,toolOutputSaver,type NativeToolContext} from '../../apps/control/src/native-agent-tools.ts';
import {DevHostService} from '../../apps/control/src/dev-hosts.ts';

let dir:string;beforeEach(async()=>{dir=await mkdtemp(join(tmpdir(),'sandbox-test-'));});afterEach(async()=>{await rm(dir,{recursive:true,force:true});});
const env={PATH:'/usr/bin:/bin'};
it('single-flights opens, uses private non-fallback clients, reconnects, and stops on a changed pin',async()=>{
 const processes:ReturnType<LaunchMaster>[]=[],keys=vi.fn(async()=>{});let changed=false;
 const fake:LaunchMaster=p=>{
  const marker=p.args.at(-1)!.match(/ready-[\da-f-]+/)![0],socket=p.args[p.args.indexOf('-S')+1]!;
  const c=spawn('/bin/sh',changed?['-c','echo "Host key verification failed." >&2; exit 255']:['-c','touch "$1" && echo "$2" && exec cat','fake',socket,marker],{cwd:p.localCwd,env,stdio:'pipe'});processes.push(c);return c;
 };
 const m=new SandboxConnections(dir,async alias=>({alias,env,options:[]}),DevHostService.keyChanged,keys,fake);
 try{
  await Promise.all([m.open('fake'),m.open('fake')]);expect(processes.length).toBe(1);
  const p=await m.channel('fake',['pwd']);expect(p.args).toContain('ProxyCommand=/usr/bin/false');expect(p.args).toContain('/dev/null');expect(p.args).toContain('none');
  const socket=p.args[p.args.indexOf('-S')+1]!;expect((await stat(join(dir,socket))).mode&0o777).toBe(0o600);
  processes[0]!.kill();await vi.waitFor(()=>expect(processes.length).toBe(2),{timeout:3000});await vi.waitFor(()=>expect(m.status('fake').state).toBe('connected'));
  const next=await m.channel('fake',['pwd']);expect(next.args).not.toContain(socket);
  m.pause('fake');await expect(m.channel('fake',['pwd'])).rejects.toThrow(/닫았습니다/);expect(processes).toHaveLength(2);
  await m.open('fake');expect(processes).toHaveLength(3);
  changed=true;processes[2]!.kill();await vi.waitFor(()=>expect(keys).toHaveBeenCalledWith('fake'),{timeout:3000});expect(m.status('fake').state).toBe('disconnected');
 }finally{m.closeAll();}
});
const localShell:OpenChannel=async argv=>({file:'/bin/bash',args:['-c','echo "$1";exec /bin/bash --noprofile --norc','fake',argv.at(-1)!],env,localCwd:dir});
it('keeps cwd and exports, returns status without newline, and caps large output',async()=>{
 const sh=new SandboxShell(dir,localShell);const run=(c:string)=>sh.exec(c,undefined,5000,undefined,()=>{});
 try{expect((await run('mkdir x; cd x; export SAMPLE=kept')).code).toBe(0);expect(await run('printf "%s:%s" "${PWD##*/}" "$SAMPLE"; false')).toEqual({code:1,output:'x:kept',truncated:false});
 const big=await run('head -c 3000000 /dev/zero');expect(big.truncated).toBe(true);expect(big.output.length).toBe(2097152);expect((await run('echo reset')).output).toBe('reset\n');}finally{sh.close();}
});
it('cancels/timeouts without replay and refuses a queued call after role loss',async()=>{
 const sh=new SandboxShell(dir,localShell),abort=new AbortController();
 try{const pending=sh.exec('exec sleep 30',undefined,3000,abort.signal,()=>{});const stop=setTimeout(()=>abort.abort(),60);await expect(pending).rejects.toThrow(/취소/);clearTimeout(stop);
 await expect(sh.exec('exec sleep 30',undefined,50,undefined,()=>{})).rejects.toThrow(/시간 초과/);
 await expect(sh.exec('echo no',undefined,3000,undefined,()=>{throw new Error('guest');})).rejects.toThrow('guest');
 expect((await sh.exec('printf ok',undefined,1000,undefined,()=>{})).output).toBe('ok');}finally{sh.close();}
});
it('routes even symlinks, absolute paths and .. to the transport: a disconnected target cannot edit a local file',async()=>{
 const sentinel=join(dir,'sentinel');await writeFile(sentinel,'unchanged');await symlink(sentinel,join(dir,'link'));
 const channel:OpenChannel=async()=>{throw new Error('offline');};
 const box={alias:'fake',root:'/remote',guide:'',bytes:async()=>{throw new Error('offline');},exec:async()=>{throw new Error('offline');},file:(op:Parameters<typeof sandboxFile>[3],path:string,args:object,signal?:AbortSignal)=>sandboxFile(channel,'/remote',path,op,args,signal,()=>{})};
 const ctx:NativeToolContext={root:dir,scope:'host',protectedRoots:[],audit:async()=>{},devHosts:{available:true,sandbox:box,prepare:vi.fn(),settle:vi.fn(),tools:vi.fn(),judge:vi.fn()}};
 const tools=workspaceTools(ctx),t=(name:string)=>tools.find(t=>t.name===name)!;
 for(const path of ['link','../'+dir.split('/').pop()+'/sentinel',sentinel])await expect(t('write_file').execute('w',{path,content:'changed'},undefined)).rejects.toThrow('offline');
 await expect(t('exec').execute('x',{host:'local',command:'false'},undefined)).rejects.toThrow(/실행 위치/);expect(await toolOutputSaver(ctx)('ignore')).toBeNull();expect(await readFile(sentinel,'utf8')).toBe('unchanged');
});
it('resolves links, parent and absolute paths on the connected peer, not in the controller workspace',async()=>{
 const mac=join(dir,'controller'),peer=join(dir,'peer'),root=join(peer,'work');await mkdir(mac);await mkdir(root,{recursive:true});
 const sentinel=join(mac,'sample'),target=join(peer,'sample');await writeFile(sentinel,'controller');await writeFile(target,'peer');
 await symlink(target,join(root,'link'));await symlink(sentinel,join(mac,'link'));
 // The fake peer maps its absolute namespace to peer/. Relative paths and symlinks are resolved by the real peer-side program.
 const channel:OpenChannel=async argv=>{const args=argv.slice(1),last=args.length-1;if(args[last]!.startsWith('/'))args[last]=join(peer,args[last]!);return {file:argv[0]!,args,env,localCwd:root};};
 const box={alias:'fake',root:'/work',guide:'',exec:async()=>({code:0,truncated:false,output:''}),bytes:async()=>null,file:(op:Parameters<typeof sandboxFile>[3],p:string,args:object,s?:AbortSignal)=>sandboxFile(channel,root,p,op,args,s,()=>{})};
 const ctx:NativeToolContext={root:mac,scope:'host',protectedRoots:[],audit:async()=>{},devHosts:{available:true,sandbox:box,prepare:vi.fn(),settle:vi.fn(),tools:vi.fn(),judge:vi.fn()}};
 const write=workspaceTools(ctx).find(t=>t.name==='write_file')!;for(const path of ['link','../sample','/sample']){
  await write.execute('w',{path,content:'remote: '+path},undefined);expect(await readFile(target,'utf8')).toBe('remote: '+path);expect(await readFile(sentinel,'utf8')).toBe('controller');
 }
});
it('streams a UTF-8 edit over a separate non-PTY channel rooted on the peer',async()=>{
 const channel:OpenChannel=async(argv,pty)=>{expect(pty).toBe(false);return {file:argv[0]!,args:argv.slice(1),env,localCwd:dir};};
 const file=(op:Parameters<typeof sandboxFile>[3],args:object)=>sandboxFile(channel,dir,'a b',op,args,undefined,()=>{});
 await file('write_file',{content:'fake value\n'});await file('edit_file',{oldText:'value',newText:'🌿'});expect(await file('read_file',{})).toContain('1\tfake 🌿');await expect(file('edit_file',{oldText:'missing',newText:'no'})).rejects.toThrow(/0 places/);
});

it('runs two requests on a real PTY (fake peer), including a long command and a nonzero exit',async()=>{
 const pty:OpenChannel=async argv=>({file:'python3',args:['-c','import os,pty,sys;sys.exit(os.waitstatus_to_exitcode(pty.spawn(sys.argv[1:])))',...argv],env,localCwd:dir});
 const shell=new SandboxShell(dir,pty);try{
  expect(await shell.exec('mkdir work;cd work;export X="v '+'q'.repeat(8000)+'"; test -t 1',undefined,5000,undefined,()=>{})).toMatchObject({code:0});
  expect(await shell.exec('printf "%s:%s" "${PWD##*/}" "${#X}"; false',undefined,2000,undefined,()=>{})).toMatchObject({code:1,output:'work:8002'});
 }finally{shell.close();}
});

it('patches, views and reads documents only through peer operations',async()=>{
 const channel:OpenChannel=async argv=>({file:argv[0]!,args:argv.slice(1),env,localCwd:dir});const check=()=>{};
 const box={alias:'fake',root:dir,guide:'',exec:async()=>({code:0,output:'',truncated:false}),bytes:(p:string,n:number,s?:AbortSignal)=>sandboxBytes(channel,dir,p,n,s,check),file:(op:Parameters<typeof sandboxFile>[3],p:string,args:object,s?:AbortSignal)=>sandboxFile(channel,dir,p,op,args,s,check)};
 const ctx:NativeToolContext={scope:'workspace',root:'/unavailable-local-workspace',protectedRoots:['/'],audit:async()=>{},devHosts:{available:true,sandbox:box,prepare:vi.fn(),settle:vi.fn(),tools:vi.fn(),judge:vi.fn()}};
 const tools=workspaceTools(ctx),call=(n:string,args:object)=>tools.find(t=>t.name===n)!.execute(n,args,undefined);
 await call('apply_patch',{input:'*** Begin Patch\n*** Add File: example.md\n+# peer file\n*** End Patch'});
 expect((await call('read_document',{path:'example.md'})).content).toMatchObject([{type:'text',text:expect.stringContaining('# peer file')}]);
 await writeFile(join(dir,'image.png'),Buffer.from('89504e470d0a1a0a','hex'));expect((await call('view_image',{path:'image.png'})).content).toMatchObject([{type:'image',mimeType:'image/png'}]);
});
