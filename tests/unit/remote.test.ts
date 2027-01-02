import {chmod,lstat,mkdtemp,mkdir,readFile,readdir,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import {remoteLimits,schemaProblem} from '@agent-os/contracts/remote-clone';
import {agentRoutePolicies} from '../../apps/control/src/agent-route-policy.ts';
import {refuseOwnerRemote} from '../../apps/control/src/agent-terminals-tool.ts';
import {classifyMigration} from '../../apps/control/src/migration-compat.ts';
import {CloneReceiver,seal,SealError} from '../../apps/control/src/remote-clone-seal.ts';
import {parseRemote} from '../../scripts/agentos-cli/args.ts';
import {remoteServe} from '../../scripts/agentos-cli/remote-serve.ts';
import {runRemote,type RemoteDeps} from '../../scripts/agentos-cli/remote.ts';
import {inspectRemote,sshArgs} from '../../scripts/agentos-cli/remote-ssh.ts';
import {checkedRemote,RemoteRegistry} from '../../scripts/agentos-cli/remote-registry.ts';
import {remoteSlash,slashWords} from '../../scripts/agentos-cli/tui-remote-command.ts';
import {tuiCommands} from '../../scripts/agentos-cli/tui-slash.ts';

const secret='sk-fake-'+'S'.repeat(40),selected={credentials:['model:11111111-1111-4111-8111-111111111111'],sessions:[]};
/** Frames of a sealed stream after the 32-byte key. */
function frames(stream:Buffer){const out:Buffer[]=[];for(let at=32;at<stream.length;){const size=5+stream.readUInt32BE(at);out.push(stream.subarray(at,at+size));at+=size;}return out;}
const join2=(stream:Buffer,parts:Buffer[])=>Buffer.concat([stream.subarray(0,32),...parts]);

describe('the sealed stream',()=>{
 const plain=Buffer.concat([Buffer.from(secret),Buffer.alloc(2_500_000,7)]);
 const refused=(receiver:CloneReceiver,stream:Buffer)=>{let caught:unknown;try{receiver.open(stream);}catch(error){caught=error;}expect(caught).toBeInstanceOf(SealError);expect(String(caught)).not.toContain(secret);};
 it('opens once, whole, and never holds the plain text',()=>{
  const receiver=new CloneReceiver(selected),stream=seal(receiver.request,plain);
  expect(frames(stream)).toHaveLength(3);expect(stream.includes(Buffer.from(secret))).toBe(false);
  expect(JSON.stringify(receiver)).not.toMatch(/private/i);
  expect(receiver.open(stream).equals(plain)).toBe(true);
  refused(receiver,stream);
 });
 it('refuses a changed, cut, reordered, repeated, extended, replayed and foreign stream',()=>{
  const make=()=>{const receiver=new CloneReceiver(selected);return {receiver,stream:seal(receiver.request,plain)};};
  for(const at of [0,33,36,40,1_100_000,-1]){const {receiver,stream}=make();stream[at<0?stream.length-1:at]!^=1;refused(receiver,stream);}
  for(const cut of [0,10,36,1000,2_000_000]){const {receiver,stream}=make();refused(receiver,stream.subarray(0,cut));}
  {const {receiver,stream}=make(),parts=frames(stream);refused(receiver,join2(stream,parts.slice(0,-1)));}
  {const {receiver,stream}=make(),[a,b,c]=frames(stream);refused(receiver,join2(stream,[b!,a!,c!]));}
  {const {receiver,stream}=make(),[a,b,c]=frames(stream);refused(receiver,join2(stream,[a!,a!,b!,c!]));}
  {const {receiver,stream}=make();refused(receiver,Buffer.concat([stream,Buffer.from([0])]));}
  // The last data frame marked final: a shorter stream that looks complete.
  {const {receiver,stream}=make(),parts=frames(stream).map(part=>Buffer.from(part));parts[1]![4]=1;refused(receiver,join2(stream,parts.slice(0,2)));}
  {const old=make(),next=make();refused(next.receiver,old.stream);}
  // The same key and nonce, but another selection than the one asked for.
  {const receiver=new CloneReceiver(selected);refused(receiver,seal({...receiver.request,credentials:['git:other']},plain));}
  {const receiver=new CloneReceiver(selected);refused(receiver,seal({...receiver.request,nonce:'A'.repeat(43)},plain));}
 });
 it('refuses a low-order key and too much data',()=>{
  const receiver=new CloneReceiver(selected);
  expect(()=>seal({...receiver.request,publicKey:Buffer.alloc(32).toString('base64url')},plain)).toThrow('일회용 키');
  refused(receiver,Buffer.concat([Buffer.alloc(32),Buffer.alloc(100)]));
  expect(()=>seal(new CloneReceiver(selected).request,Buffer.alloc(remoteLimits.bytes+1))).toThrow('너무 큽니다');
 });
});

describe('parsing',()=>{
 it('reads every command of the help',()=>{
  expect(parseRemote([])).toEqual({action:'list',json:false});
  expect(parseRemote(['add','lab','me@host','--port','2222','--identity','~/.ssh/k','--home','~/aos'])).toEqual({action:'add',name:'lab',target:'me@host',port:2222,identity:'~/.ssh/k',home:'~/aos'});
  expect(parseRemote(['set','lab','--name','x','--port','none'])).toEqual({action:'set',name:'lab',rename:'x',port:null});
  expect(parseRemote(['clone','lab','--credentials','git:a','mcp:b','--session','abcdef12','--session=x,y','--dry-run'])).toEqual({action:'clone',name:'lab',credentials:['git:a','mcp:b'],sessions:['abcdef12','x','y'],dryRun:true,yes:false,again:false});
  expect(parseRemote(['clone','lab','--credentials','--yes'])).toMatchObject({credentials:'default',yes:true});
  expect(parseRemote(['open','lab','--session','abc'])).toEqual({action:'open',name:'lab',session:'abc'});
  for(const wrong of [['add','lab'],['add','lab','a','b'],['add','lab','h','--port','0'],['add','lab','h','--port','22x'],['add','lab','-oProxyCommand=x'],['set','lab'],['clone','lab'],['clone','lab','--session'],['remove'],['list','x'],['nope'],['show','lab','--yes']])expect(()=>parseRemote(wrong),wrong.join(' ')).toThrow();
 });
 it('splits a /remote line without expanding it',()=>{
  expect(slashWords(`add lab me@h --identity "/a b/k" --home '$HOME'`)).toEqual(['add','lab','me@h','--identity','/a b/k','--home','$HOME']);
  expect(()=>slashWords('add "x')).toThrow('따옴표');
  expect(tuiCommands.find(command=>command.name==='remote')?.local).toBe(true);
 });
});

describe('registry, ssh and who may run it',()=>{
 let home:string,log:string,ssh:string;
 const entry=(target='me@host')=>checkedRemote({name:'lab',target,port:null,identity:null,home:null});
 /** A fake ssh that records its arguments and runs `body`. */
 const fake=async(body:string)=>{await writeFile(ssh,'#!/bin/sh\nprintf "%s\\n" "$@" >>"'+log+'"\n'+body+'\n');await chmod(ssh,0o755);};
 const report={protocol:1,install:'i-'+'a'.repeat(32),schema:{latest:'0098_x',count:98,digest:'b'.repeat(64)},credentials:[],sessions:[{id:'11111111-1111-4111-8111-111111111111',title:'t',updatedAt:'2026-12-01T00:00:00.000Z',runs:1,active:false,archived:false}],moreSessions:0,version:'9.9.9'};
 const answer=(value:unknown)=>"cat >/dev/null; cat <<'END'\nmotd from a login shell\nAOSREMOTE1 {\"ok\":true}\n"+JSON.stringify(value)+'\nEND';
 const deps=(said:string[],more:Partial<RemoteDeps>={}):RemoteDeps=>({home,out:text=>{said.push(text);},confirm:async()=>true,interactive:true,askDuringReads:true,terminal:work=>work(),env:{},ssh:{binary:ssh,env:{PATH:'/usr/bin:/bin'}},...more});
 const run=async(line:string,more?:Partial<RemoteDeps>)=>{const said:string[]=[];const code=await runRemote(parseRemote(line.split(' ').filter(Boolean)),deps(said,more));return {code,text:said.join('\n')};};
 beforeEach(async()=>{home=await mkdtemp(join(tmpdir(),'agentos-remote-unit-'));log=join(home,'ssh.log');ssh=join(home,'ssh');await writeFile(log,'');await mkdir(join(home,'private'),{mode:0o700});});
 afterEach(async()=>{await rm(home,{recursive:true,force:true});});

 it('adds, lists, changes, renames and removes; the file is 0600 and holds addresses only',async()=>{
  await fake(answer(report));
  expect((await run('add lab me@host --port 2222 --home ~/aos')).text).toContain('v9.9.9');
  const file=join(home,'private','remotes.json');
  expect((await lstat(file)).mode&0o777).toBe(0o600);
  expect((await readdir(join(home,'private')))).toEqual(['remotes.json']);
  expect(JSON.parse(await readFile(file,'utf8')).remotes[0]).toEqual({name:'lab',target:'me@host',port:2222,identity:null,home:'~/aos',addedAt:expect.any(String)});
  await expect(run('add lab other')).rejects.toThrow('같은 이름');
  await run('set lab --name lab2 --port none');
  expect((await run('list')).text).toBe('lab2  me@host · 홈 ~/aos');
  await expect(run('show lab')).rejects.toThrow('등록한 서버가 없습니다');
  await run('add other h');await expect(run('set lab2 --name other')).rejects.toThrow('같은 이름');
  await run('remove lab2');await run('remove other');
  expect((await run('list')).text).toContain('등록한 서버가 없습니다');
  await writeFile(file,'{broken');await expect(run('add lab h')).rejects.toThrow('읽을 수 없습니다');
  expect(await readFile(file,'utf8')).toBe('{broken');
 });
 it('registers nothing when the connection test fails',async()=>{
  await fake('echo "me@host: Permission denied (publickey)." >&2; exit 255');
  await expect(run('add lab me@host')).rejects.toThrow('SSH 인증이 거부');
  expect(await new RemoteRegistry(home).list()).toEqual([]);
 });
 it('refuses targets that ssh, a shell or a terminal could read as something else',async()=>{
  for(const target of ['-oProxyCommand=touch /tmp/x','-oProxyCommand=x','user@-oProxyCommand=x','a b','a\nb','a\u001b[2J','host;id','$(id)','`id`','a/../b','%h','@host','user@','','ssh://h','a\u202eb'])expect(()=>entry(target),JSON.stringify(target)).toThrow();
  for(const home_ of ['relative','~root/x','/a\nb','/a\\b'])expect(()=>checkedRemote({name:'lab',target:'h',port:null,identity:null,home:home_})).toThrow();
  for(const name of ['-x','a b','../x',''])expect(()=>checkedRemote({name,target:'h',port:null,identity:null,home:null})).toThrow();
  await fake(answer(report));
  await expect(run('add lab user@-oProxyCommand=x')).rejects.toThrow();
  expect(await readFile(log,'utf8')).toBe('');
 });
 it('never weakens the host key check, and quotes every remote argument',()=>{
  const remote=checkedRemote({name:'lab',target:'me@host',port:22,identity:'/k',home:"/a'; touch /tmp/pwned; '"});
  for(const ask of [true,false])for(const tty of [true,false]){
   const args=sshArgs(remote,['remote-serve','inspect'],{ask,tty}),text=args.join('\n');
   expect(text).toContain('StrictHostKeyChecking='+(ask?'ask':'yes'));expect(text).not.toMatch(/StrictHostKeyChecking=(?:no|accept-new|off)|KnownHostsFile/);
   expect(text).toContain('ControlPath=none');
   expect(args.at(-3)).toBe('--');expect(args.at(-2)).toBe('me@host');
   expect(args.at(-1)).toContain(`'/a'\\''; touch /tmp/pwned; '\\'''`);
  }
 });
 it('explains a changed key, an unknown key, a missing CLI and an old one',async()=>{
  const inspect=(ask=true)=>inspectRemote(entry(),{binary:ssh,env:{PATH:'/usr/bin:/bin'},ask});
  await fake('echo "@ WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED! @" >&2; echo "Host key verification failed." >&2; exit 255');
  await expect(inspect()).rejects.toThrow('연결을 거절했습니다');
  await fake('echo "No ED25519 host key is known for host and you have requested strict checking." >&2; echo "Host key verification failed." >&2; exit 255');
  await expect(inspect(false)).rejects.toThrow('아직 확인하지 않은 서버');
  await fake('echo AGENTOS_CLI_MISSING >&2; exit 127');await expect(inspect()).rejects.toThrow('agentos 명령을 찾지 못했습니다');
  await fake('echo "알 수 없는 명령: remote-serve" >&2; exit 2');await expect(inspect()).rejects.toThrow('이상(이 컴퓨터와 같은 버전)으로 업데이트');
  await fake(answer({...report,protocol:2,extra:1}));await expect(inspect()).rejects.toThrow('더 새롭습니다');
  await fake(answer({...report,surprise:1}));await expect(inspect()).rejects.toThrow('형식이 맞지 않습니다');
  await fake('head -c 9000000 /dev/zero');await expect(inspect()).rejects.toThrow('너무 커서');
 });
 it('strips terminal control from everything the other side says',async()=>{
  const evil='a\u001b]52;c;ZXZpbA==\u0007\u001b[2Jb\u009b31m\u202e\r\nc';
  await fake(answer({...report,version:'1\u001b[2J',sessions:[{...report.sessions[0],title:evil}]}));
  await new RemoteRegistry(home).add(entry());
  for(const line of ['show lab','sessions lab','show lab --json']){const {text}=await run(line);expect(text).not.toMatch(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u202a-\u202e]|\\u001b|\\u202e/);expect(text).toMatch(/ab.*c/);}
  await fake(`cat >/dev/null; printf 'AOSREMOTE1 {"ok":false,"code":"x","message":"bad\\\\u001b[2Jend"}\\n'; exit 1`);
  await expect(run('show lab')).rejects.toThrow('원격 서버: badend');
 });
 it('refuses an agent, and every change without a person at a terminal',async()=>{
  await new RemoteRegistry(home).add(entry());
  await fake(answer(report));
  for(const mark of ['AGENTOS_AGENT_EXEC','AGENTOS_SCRATCH','CLAUDECODE'])for(const line of ['list','show lab','clone lab --credentials --yes','remove lab'])await expect(run(line,{env:{[mark]:'1'}})).rejects.toThrow('에이전트는');
  for(const line of ['add x h','set lab --port 3','remove lab','clone lab --credentials --yes','open lab'])await expect(run(line,{interactive:false})).rejects.toThrow('사람이 터미널에서');
  expect(await readFile(log,'utf8')).toBe('');
  expect(await new RemoteRegistry(home).list()).toHaveLength(1);
  const written:string[]=[];
  expect(await remoteServe(['clone'],home,{write:async data=>{written.push(String(data));},read:async()=>'',env:{AGENTOS_AGENT_EXEC:'1'}})).toBe(1);
  expect(written.join('')).toContain('에이전트는');
  const routes=agentRoutePolicies.filter(([,path])=>path.startsWith('/api/cli/remote/'));
  expect(routes).toHaveLength(4);expect(routes.every(([,,policy])=>policy==='deny')).toBe(true);
  for(const text of ['agentos remote clone x --yes','/Users/a/.local/bin/agentos --home /x remote add a b','cd /x && agentos remote-serve clone','/remote clone x','"agentos" remote list'])expect(()=>refuseOwnerRemote(text),text).toThrow();
  for(const text of ['git remote -v','agentos status','echo remote','agentos exec "x"',undefined])expect(()=>refuseOwnerRemote(text)).not.toThrow();
 });
 it('/remote: open gives the terminal away and takes it back, and a result stays beside the conversation',async()=>{
  await new RemoteRegistry(home).add(entry());
  await fake('exit 0');
  const order:string[]=[],aside:string[]=[];
  const ctx={home,invalidate:()=>undefined,notify:()=>undefined,client:async()=>{throw new Error('no message may be sent');},modal:{} as never,suspend:async<T,>(work:()=>Promise<T>)=>{order.push('leave');try{return await work();}finally{order.push('back');}}};
  const given={env:{},ssh:{binary:ssh,env:{PATH:'/usr/bin:/bin'}}};
  await remoteSlash('open lab --session 11111111-1111-4111-8111-111111111111',ctx,text=>{aside.push(text);},given);
  expect(order).toEqual(['leave','back']);
  const args=(await readFile(log,'utf8')).split('\n');
  expect(args[0]).toBe('-t');expect(args.at(-2)).toContain("'chat' '--session' '11111111-1111-4111-8111-111111111111'");
  await remoteSlash('list',ctx,text=>{aside.push(text);},given);expect(aside).toEqual(['lab  me@host']);
  await remoteSlash('bogus',ctx,text=>{aside.push(text);},given);expect(aside.at(-1)).toContain('/remote clone');
 });
});

it('names the side with the older database, and the migration is safe for an update without downtime',async()=>{
 const of=(latest:string,digest:string)=>({latest,count:1,digest:digest.repeat(64)});
 expect(schemaProblem(of('0098','a'),of('0098','a'))).toBeNull();
 expect(schemaProblem(of('0097','a'),of('0098','b'))).toContain('이 컴퓨터의 AgentOS를');
 expect(schemaProblem(of('0098','a'),of('0097','b'))).toContain('원격 서버의 AgentOS를');
 const name='0098_remote_clones.sql';
 expect(classifyMigration(name,await readFile(new URL('../../packages/db/migrations/'+name,import.meta.url),'utf8'))).toMatchObject({compat:'expand',reasons:[]});
});
