import {spawn,spawnSync} from 'node:child_process';
import {chmod,mkdir,mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {createServer,type IncomingMessage,type Server,type ServerResponse} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import type {AgentTool} from '@earendil-works/pi-agent-core';
import Fastify,{type FastifyReply,type FastifyRequest} from 'fastify';
import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import {AppError,type Principal} from '@agent-os/contracts';
import {GitSourceCreate,gitPathAllowed,parseGitRemote} from '@agent-os/contracts/git-sources';
import {parsePushCommands,parseSshArgs,pushRefusal,relayEnvironment,sshKnownHostsOption} from '../../apps/control/src/git-relay.ts';
import {GIT_SECRETS_FILE,GIT_SOURCES_FILE,GitSourceService,maskRelay,parseKeyscan,relayNotes,runCommand,sshFingerprint,type GitSourceServiceOptions} from '../../apps/control/src/git-sources.ts';
import {agentRoutePolicies} from '../../apps/control/src/agent-route-policy.ts';
import {authorizeCli} from '../../apps/control/src/cli-routes.ts';
import type {DevHostService} from '../../apps/control/src/dev-hosts.ts';
import {registerGitSourceCliRoutes,registerGitSourceRoutes} from '../../apps/control/src/git-sources-routes.ts';
import {gitForRun,gitSourcesTool} from '../../apps/control/src/git-sources-tool.ts';
import {workspaceTools} from '../../apps/control/src/native-agent-tools.ts';
import type {NativeRunContext} from '../../apps/control/src/native-requester.ts';
import {SSH_KEYSCAN} from '../../apps/host-bridge/src/ssh.ts';
import {gitCommand,sourcesTable} from '../../scripts/agentos-cli/git.ts';
import {gitSourcesFlow} from '../../scripts/agentos-cli/tui-git.ts';
import type {Modals} from '../../scripts/agentos-cli/tui-app.ts';
import type {ControlClient} from '../../scripts/agentos-cli/client.ts';

/*
 * Git 소스 (docs/git-sources.md) against a fake Git host: `git http-backend` behind a Basic-auth check (token "fake-…"), and a fake
 * ssh binary that runs git-upload-pack/git-receive-pack locally. Real git clones, pushes and pulls through the relay. The point of
 * most assertions: the token never appears in the command's environment, output, the tool results, the list, the audit or the logs.
 */

const FAKE_TOKEN='fake-token-0123456789abcdef-FAKE';
const gitAvailable=spawnSync('git',['--version']).status===0;
let root='',srv='',privateDir='',server:Server,port=0,seenAuth:string[]=[];
const audits:{type:string;payload:Record<string,unknown>}[]=[];
const files=new Map<string,string>();
const store={get:async(name:string)=>files.get(name),set:async(name:string,value:string)=>{files.set(name,value);}};
const gitEnv=(env:Record<string,string>)=>({PATH:process.env.PATH??'/usr/bin:/bin',HOME:root,GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null',GIT_AUTHOR_NAME:'Fake',GIT_AUTHOR_EMAIL:'fake@example.invalid',GIT_COMMITTER_NAME:'Fake',GIT_COMMITTER_EMAIL:'fake@example.invalid',...env});
/** git, asynchronously: the fake host and the relay live in this process, so a synchronous child would deadlock them. */
const sh=(cwd:string,args:string[],env:Record<string,string>={})=>new Promise<{status:number|null;stdout:string;stderr:string}>(done=>{
 const child=spawn('git',args,{cwd,env:gitEnv(env),stdio:['ignore','pipe','pipe']});let stdout='',stderr='';
 const timer=setTimeout(()=>child.kill('SIGKILL'),20_000);
 child.stdout.on('data',(b:Buffer)=>{stdout+=b.toString();});child.stderr.on('data',(b:Buffer)=>{stderr+=b.toString();});
 child.once('close',status=>{clearTimeout(timer);done({status,stdout,stderr});});
});

/** A CGI bridge to git http-backend that insists on the fake token. */
function fakeHost():Server{
 return createServer((request,response)=>{
  const auth=String(request.headers.authorization??'');seenAuth.push(auth);
  if(auth!=='Basic '+Buffer.from('oauth2:'+FAKE_TOKEN).toString('base64')){request.resume();response.writeHead(401,{'www-authenticate':'Basic realm="fake"'});response.end('no');return;}
  const url=new URL(request.url??'/','http://fake');
  const child=spawn('git',['http-backend'],{env:{PATH:process.env.PATH??'/usr/bin:/bin',GIT_PROJECT_ROOT:srv,GIT_HTTP_EXPORT_ALL:'1',PATH_INFO:decodeURIComponent(url.pathname),REQUEST_METHOD:request.method??'GET',QUERY_STRING:url.search.slice(1),
   CONTENT_TYPE:String(request.headers['content-type']??''),REMOTE_USER:'fake',REMOTE_ADDR:'127.0.0.1',...request.headers['git-protocol']?{GIT_PROTOCOL:String(request.headers['git-protocol'])}:{},...request.headers['content-encoding']?{HTTP_CONTENT_ENCODING:String(request.headers['content-encoding'])}:{}}});
  request.pipe(child.stdin);
  let head=Buffer.alloc(0),sent=false;
  child.stdout.on('data',(chunk:Buffer)=>{
   if(sent){response.write(chunk);return;}
   head=Buffer.concat([head,chunk]);const end=head.indexOf('\r\n\r\n');if(end<0)return;
   const lines=head.subarray(0,end).toString().split('\r\n');let status=200;const headers:Record<string,string>={};
   for(const line of lines){const at=line.indexOf(':');const name=line.slice(0,at).trim().toLowerCase(),value=line.slice(at+1).trim();if(name==='status')status=Number(value.split(' ')[0]);else headers[name]=value;}
   response.writeHead(status,headers);sent=true;response.write(head.subarray(end+4));
  });
  child.stdout.on('end',()=>response.end());
 });
}
const ownerRun=(over:Partial<NativeRunContext>={}):NativeRunContext=>({runId:'run-fake',sessionId:'session-fake',role:'main',authority:()=>({requester:null,taintedBy:undefined}),afterRun:()=>{},runRole:()=>'owner',...over} as NativeRunContext);

describe.skipIf(!gitAvailable)('Git 소스 relay with a fake Git host',()=>{
 let service:GitSourceService,origin='',work='';
 beforeAll(async()=>{
  root=await mkdtemp(join(tmpdir(),'agentos-git-sources-'));srv=join(root,'srv');privateDir=join(root,'private');work=join(root,'work');
  await mkdir(join(srv,'org'),{recursive:true});await mkdir(join(srv,'other'),{recursive:true});await mkdir(privateDir,{recursive:true});await mkdir(work,{recursive:true});
  for(const repo of ['org/app.git','other/app.git']){
   expect((await sh(srv,['init','--bare','-b','main',repo])).status).toBe(0);
   expect((await sh(join(srv,repo),['config','http.receivepack','true'])).status).toBe(0);
  }
  const seed=join(root,'seed');await mkdir(seed);(await sh(seed,['init','-b','main']));await writeFile(join(seed,'README.md'),'hello\n');(await sh(seed,['add','.']));(await sh(seed,['commit','-m','seed']));
  expect((await sh(seed,['push',join(srv,'org/app.git'),'main'])).status).toBe(0);
  server=fakeHost();await new Promise<void>(done=>server.listen(0,'127.0.0.1',()=>done()));port=(server.address() as {port:number}).port;origin='http://127.0.0.1:'+port;
  service=await new GitSourceService({store,privateDir,audit:async(type,payload)=>{audits.push({type,payload});}}).load();
 });
 afterAll(async()=>{await service?.close();await new Promise(done=>server?.close(done));if(root)await rm(root,{recursive:true,force:true});});

 it('registers a self-hosted GitLab with a token; no view, list or registry file carries it',async()=>{
  await expect(service.create({kind:'gitlab-self',method:'token',name:'사내 GitLab',host:origin,token:FAKE_TOKEN,scopes:['org']})).rejects.toThrow(/http:\/\//);
  const view=await service.create({kind:'gitlab-self',method:'token',name:'사내 GitLab',host:origin,allowInsecureHttp:true,token:FAKE_TOKEN,scopes:['org']});
  expect(view).toMatchObject({id:'gitlab',hasToken:true,usable:true,protectedBranches:['main','master','release/*'],scopes:['org']});
  expect(JSON.stringify(await service.list())).not.toContain(FAKE_TOKEN);
  expect(files.get(GIT_SOURCES_FILE)).not.toContain(FAKE_TOKEN);
  expect(files.get(GIT_SECRETS_FILE)).toContain(FAKE_TOKEN);
  expect(()=>GitSourceCreate.parse({kind:'github',method:'token',name:'x',token:'a\nb'})).toThrow();
 });

 it('clones, pushes a feature branch and pulls through the relay; the command environment and output never hold the token',async()=>{
  const session=(await service.session({label:'local',remote:false,role:'owner'}))!;
  try{
   const httpBase='http://127.0.0.1:'+session.httpPort;
   const env=relayEnvironment({httpBase,sshPort:session.sshPort,cap:session.cap,sources:session.sources});
   expect(JSON.stringify(env)).not.toContain(FAKE_TOKEN);expect(env.GIT_TERMINAL_PROMPT).toBe('0');
   const clone=(await sh(work,['clone',origin+'/org/app.git','app'],env));
   expect(clone.status,clone.stderr).toBe(0);
   expect((await sh(join(work,'app'),['remote','get-url','origin'])).stdout.trim()).toBe(origin+'/org/app.git');
   await writeFile(join(work,'app','feature.txt'),'feature\n');(await sh(join(work,'app'),['add','.']));(await sh(join(work,'app'),['commit','-m','feature']));
   const push=(await sh(join(work,'app'),['push','origin','HEAD:refs/heads/feature/x'],env));
   expect(push.status,push.stderr).toBe(0);
   expect((await sh(join(srv,'org/app.git'),['branch','--list','feature/x'])).stdout).toContain('feature/x');
   const pull=(await sh(join(work,'app'),['pull','--ff-only','origin','main'],env));
   expect(pull.status,pull.stderr).toBe(0);
   const all=[clone,push,pull].map(r=>r.stdout+r.stderr).join('\n');
   expect(all).not.toContain(FAKE_TOKEN);
   expect(maskRelay(httpBase+'/'+session.cap+'/gitlab/org/app.git',session,httpBase)).toBe(origin+'/org/app.git');
   expect(seenAuth.some(value=>value.includes(Buffer.from('oauth2:'+FAKE_TOKEN).toString('base64')))).toBe(true);
  }finally{session.revoke();}
 });

 it('refuses a push to a protected branch before it reaches the host, and repositories outside the scope',async()=>{
  const before=(await sh(join(srv,'org/app.git'),['rev-parse','main'])).stdout.trim();
  const session=(await service.session({label:'local',remote:false,role:'owner'}))!;
  try{
   const env=relayEnvironment({httpBase:'http://127.0.0.1:'+session.httpPort,sshPort:session.sshPort,cap:session.cap,sources:session.sources});
   const push=(await sh(join(work,'app'),['push','origin','HEAD:main'],env));
   expect(push.status).not.toBe(0);
   expect((await sh(join(srv,'org/app.git'),['rev-parse','main'])).stdout.trim()).toBe(before);
   expect(session.events.some(event=>event.outcome==='denied'&&/보호 브랜치/.test(event.reason??''))).toBe(true);
   const outside=(await sh(work,['clone',origin+'/other/app.git','other'],env));
   expect(outside.status).not.toBe(0);expect(outside.stderr).toMatch(/허용 범위 밖/);
  }finally{session.revoke();}
  // A revoked capability opens nothing any more.
  const stale=relayEnvironment({httpBase:'http://127.0.0.1:'+service.relay.httpPort,sshPort:service.relay.sshPort,cap:session.cap,sources:session.sources});
  expect((await sh(work,['ls-remote',origin+'/org/app.git'],stale)).status).not.toBe(0);
 });

 it('runs through the exec tool: masked output, [AgentOS git] notes, and nothing of the token anywhere',async()=>{
  const logs:string[]=[];
  const git=gitForRun(service,undefined,ownerRun())!;
  const context={scope:'host' as const,root:work,protectedRoots:[privateDir],audit:async(type:string,payload:Record<string,unknown>)=>{logs.push(type+JSON.stringify(payload));},execIsolation:(process.platform==='darwin'?'sandbox-exec':'none') as 'none',git};
  const exec=workspaceTools(context).find(tool=>tool.name==='exec') as AgentTool;
  const run=async(command:string)=>{const out=await exec.execute('call',{command},undefined);return (out.content[0] as {text:string}).text;};
  const cloned=await run('git clone '+origin+'/org/app.git viaexec 2>&1 && cd viaexec && env | grep -i git_config; git config --list --show-origin | grep -i insteadof');
  expect(cloned).toContain("Cloning into 'viaexec'");
  expect(cloned).not.toMatch(/\/[A-Za-z0-9_-]{24}\/gitlab\//);
  const pushed=await run('cd viaexec && git -c user.name=Fake -c user.email=fake@example.invalid commit --allow-empty -qm x && git push origin HEAD:main 2>&1');
  expect(pushed).toMatch(/\[AgentOS git\] push org\/app(\.git)?: 보호 브랜치 push 거부: main/);
  const plain=await run('echo plain-run; env | grep -c CONFIG_COUNT || true');
  expect(plain).toContain('plain-run');expect(plain).toMatch(/\n0\n/);
  const everything=[cloned,pushed,plain,...logs,JSON.stringify(audits),JSON.stringify(await service.list())].join('\n');
  expect(everything).not.toContain(FAKE_TOKEN);
  expect(everything).not.toContain(Buffer.from('oauth2:'+FAKE_TOKEN).toString('base64'));
 });

 it('git_sources lists hosts without secrets; guests, members and tainted runs get neither the tool nor a session',async()=>{
  const out=await gitSourcesTool(service,ownerRun()).execute('call',{},undefined);
  const said=(out.content[0] as {text:string}).text;
  expect(said).toContain('사내 GitLab');expect(said).toContain('protected branches');expect(said).not.toContain(FAKE_TOKEN);expect(said).not.toContain(privateDir);
  for(const role of ['guest','member'] as const)expect(gitForRun(service,undefined,ownerRun({runRole:()=>role}))).toBeUndefined();
  expect(gitForRun(service,undefined,ownerRun({authority:()=>({requester:null,taintedBy:null})}))).toBeUndefined();
  await expect(gitSourcesTool(service,ownerRun({runRole:()=>'guest'})).execute('call',{},undefined)).rejects.toThrow(/소유자·관리자/);
 });

 it('reports a refused token as a failed relay request, masked',async()=>{
  await service.rotate('gitlab',{token:'fake-wrong-token-xyz'});
  const listed=await service.lsRemote(origin+'/org/app.git');
  expect(listed.ok).toBe(false);
  expect(JSON.stringify(listed)).not.toContain('fake-wrong-token-xyz');
  expect(JSON.stringify(listed)).toMatch(/거부/);
  await service.rotate('gitlab',{token:FAKE_TOKEN});
  expect(await service.lsRemote(origin+'/org/app.git')).toMatchObject({ok:true});
 });

 it('gives ssh the pinned host key file as one path, also under "Application Support"',()=>{
  const read=(option:string)=>/^userknownhostsfile (.*)$/m.exec(spawnSync('ssh',['-F','/dev/null','-G','-o',option,'git.fake.test'],{encoding:'utf8'}).stdout)?.[1];
  const file='/tmp/Application Support/Agent OS/git 100%/known_hosts';
  // Real ssh: the quoted path stays one file (-G prints it bare); a plain path is told apart from one split at its spaces below.
  expect(sshKnownHostsOption(file)).toBe('UserKnownHostsFile="/tmp/Application Support/Agent OS/git 100%%/known_hosts"');
  expect(read(sshKnownHostsOption(file))).toBeTruthy();
  const pinned=join(root,'with space','known hosts');
  expect(read(sshKnownHostsOption(pinned))).toBe(pinned);
 });

 it('SSH sources: the key stays with Control, the host key is pinned, and pushes are judged before they leave',async()=>{
  const fakeHostKey=spawnSync('ssh-keygen',['-q','-t','ed25519','-N','','-f',join(root,'hostkey')]).status===0?(await readFile(join(root,'hostkey.pub'),'utf8')).split(' ')[1]!:'';
  expect(fakeHostKey).not.toBe('');
  const fakeSsh=join(root,'fake-ssh');const argsLog=join(root,'ssh-args.log');
  await writeFile(fakeSsh,'#!/bin/bash\nprintf "%s\\n" "$@" >> '+JSON.stringify(argsLog)+'\ncd '+JSON.stringify(srv)+' && exec sh -c "${@: -1}"\n');await chmod(fakeSsh,0o755);
  const sshService=await new GitSourceService({store:{get:async()=>undefined,set:async()=>{}},privateDir:join(root,'private ssh'),sshBinary:fakeSsh,
   run:async(file,args,options)=>file===SSH_KEYSCAN?{code:0,stdout:'git.fake.test ssh-ed25519 '+fakeHostKey+'\n',stderr:''}:runCommand(file,args,options)}).load();
  try{
   const scanned=await sshService.scanHostKeys({host:'git.fake.test'});
   expect(scanned.keys[0]!.fingerprint).toBe(sshFingerprint(fakeHostKey));
   const view=await sshService.create({kind:'gitea',method:'ssh',name:'Fake Gitea',host:'https://git.fake.test',confirmHostKey:scanned.keys[0]!.fingerprint,scopes:['org']});
   expect(view).toMatchObject({usable:true,method:'ssh'});expect(view.ssh?.publicKey).toMatch(/^ssh-ed25519 /);
   const privateKey=await readFile(join(root,'private ssh','git-sources-keys',view.id),'utf8');
   const session=(await sshService.session({label:'local',remote:false,role:'owner'}))!;
   try{
    const env=relayEnvironment({httpBase:'http://127.0.0.1:'+session.httpPort,sshPort:session.sshPort,cap:session.cap,sources:session.sources});
    expect(JSON.stringify(env)).not.toContain(privateKey.trim().split('\n')[1]!);
    const clone=(await sh(work,['clone','git@git.fake.test:org/app.git','sshclone'],env));
    expect(clone.status,clone.stderr).toBe(0);
    await writeFile(join(work,'sshclone','s.txt'),'s\n');(await sh(join(work,'sshclone'),['add','.']));(await sh(join(work,'sshclone'),['commit','-m','s']));
    expect((await sh(join(work,'sshclone'),['push','origin','HEAD:refs/heads/ssh-branch'],env)).status).toBe(0);
    const before=(await sh(join(srv,'org/app.git'),['rev-parse','main'])).stdout.trim();
    expect((await sh(join(work,'sshclone'),['push','origin','HEAD:main'],env)).status).not.toBe(0);
    expect((await sh(join(srv,'org/app.git'),['rev-parse','main'])).stdout.trim()).toBe(before);
    expect((await sh(work,['clone','git@git.fake.test:other/app.git','sshother'],env)).status).not.toBe(0);
    const args=await readFile(argsLog,'utf8');
    expect(args).toContain('StrictHostKeyChecking=yes');expect(args).toContain('IdentitiesOnly=yes');expect(args).toMatch(/^UserKnownHostsFile="[^"]*private ssh[^"]*"$/m);expect(args).toContain('HostKeyAlias=agentos-git-'+view.id);
    expect(session.events.map(event=>event.outcome)).toEqual(expect.arrayContaining(['ok','denied']));
    // Another host key than the pinned one: git shows only ssh's exit, so the relay's note says what it was, and the test names it too.
    await writeFile(fakeSsh,'#!/bin/bash\necho "Host key for x has changed and you have requested strict checking." >&2\necho "Host key verification failed." >&2\nexit 255\n');
    expect((await sh(work,['ls-remote','git@git.fake.test:org/app.git'],env)).status).not.toBe(0);
    expect(relayNotes(session.events).at(-1)).toMatch(/^\[AgentOS git\] fetch org\/app\.git: .*고정한 호스트 키와 다르거나/);
    expect((await sshService.test(view.id,{repo:'git@git.fake.test:org/app.git'})).status).toMatchObject({ok:false,via:'ls-remote',code:'ssh_host_key_mismatch'});
   }finally{session.revoke();}
  }finally{await sshService.close();}
 });
});

describe('Git 소스 parsing',()=>{
 it('reads push commands and refuses protected branches and their deletion',()=>{
  const line=(text:string)=>(text.length+4).toString(16).padStart(4,'0')+text;
  const zero='0'.repeat(40),sha='a'.repeat(40);
  const body=Buffer.from(line(zero+' '+sha+' refs/heads/main\0report-status\n')+'0000PACK');
  const parsed=parsePushCommands(body);
  expect(parsed).toMatchObject({updates:[{ref:'refs/heads/main'}]});
  expect(parsePushCommands(body.subarray(0,10))).toBeNull();
  expect(parsePushCommands(Buffer.from('zzzz'))).toBe('invalid');
  const source={name:'x',protectedBranches:['main','release/*']};
  expect(pushRefusal(source,[{old:zero,new:sha,ref:'refs/heads/main'}])).toMatch(/보호 브랜치 push/);
  expect(pushRefusal(source,[{old:sha,new:zero,ref:'refs/heads/release/1.0'}])).toMatch(/보호 브랜치 삭제/);
  expect(pushRefusal(source,[{old:zero,new:sha,ref:'refs/heads/feature/a'},{old:zero,new:sha,ref:'refs/tags/v1'}])).toBeNull();
 });
 it('reads ssh arguments, remotes, scopes and keyscan output',()=>{
  expect(parseSshArgs(['-o','SendEnv=GIT_PROTOCOL','-p','2222','git@Git.Example.com',"git-upload-pack 'org/app.git'"])).toEqual({host:'git.example.com',port:2222,user:'git',command:"git-upload-pack 'org/app.git'"});
  expect(parseGitRemote('git@gitlab.example.com:group/sub/app.git')).toMatchObject({transport:'ssh',hostname:'gitlab.example.com',path:'group/sub/app.git'});
  expect(gitPathAllowed(['group/sub'],'group/sub/app.git')).toBe(true);expect(gitPathAllowed(['group/sub'],'group/subway/app')).toBe(false);expect(gitPathAllowed(['org'],'org/../x')).toBe(false);
  expect(parseKeyscan('# comment\nhost ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFAKE0000000000000000000000000000000000000\nhost bogus AAAA\n')).toHaveLength(1);
 });
 it('environment: rewrites only registered origins, ssh hosts go to the wrapper, nothing secret',()=>{
  const env=relayEnvironment({httpBase:'http://127.0.0.1:1',sshPort:2,cap:'CAPFAKE',sources:[
   {id:'gh',name:'GitHub',method:'token',origin:'https://github.com',scopes:[],protectedBranches:[],allowDevHosts:false,caBundle:null,ssh:null,credential:async()=>({kind:'token',username:'x',token:'fake-never'})},
   {id:'gl',name:'GL',method:'ssh',origin:'https://gl.example.com',scopes:[],protectedBranches:[],allowDevHosts:false,caBundle:null,ssh:{hostname:'gl.example.com',port:22,user:'git'},credential:async()=>({kind:'ssh',keyFile:'/k',knownHosts:'/h',hostKeyAlias:'a'})}]});
  expect(env.GIT_CONFIG_KEY_0).toBe('url.http://127.0.0.1:1/CAPFAKE/gh/.insteadOf');expect(env.GIT_CONFIG_VALUE_0).toBe('https://github.com/');
  expect(Object.values(env)).toContain('git@github.com:');
  expect(env.AGENTOS_GIT_SSH_HOSTS).toBe('gl.example.com');expect(env.GIT_SSH_COMMAND).toMatch(/^bash -c /);
  expect(JSON.stringify(env)).not.toContain('fake-never');
 });
});

describe('agentos git (CLI) and /git (TUI)',()=>{
 it('refuses a token given as an argument before contacting Control',async()=>{
  const io={out:()=>{},err:()=>{}} as never;
  await expect(gitCommand(['add','github','--token','fake-cli-token'],{home:'/nonexistent-agentos-home',io})).rejects.toThrow(/--token-stdin/);
 });
 it('the TUI registers a GitLab with the token typed as dots and shows nothing of it afterwards',async()=>{
  const calls:{method:string;path:string;body:unknown}[]=[];const prompts:{title:string;secret?:boolean}[]=[];
  const created={id:'gitlab',name:'GitLab',kind:'gitlab',kindLabel:'GitLab',host:'https://gitlab.com',insecureHttp:false,apiUrl:null,method:'token',username:null,hasToken:true,tokenRef:null,ssh:null,scopes:['team'],protectedBranches:['main'],allowDevHosts:false,caBundle:null,memo:'',usable:true,problem:null,status:null,lastUsedAt:null,addedAt:'2026-12-20T00:00:00.000Z',updatedAt:'2026-12-20T00:00:00.000Z'};
  const client={call:async(method:string,path:string,_schema:unknown,body?:unknown)=>{calls.push({method,path,body});return method==='GET'?{items:[],recent:[],helper:{active:true,note:null}}:created;}} as unknown as ControlClient;
  const answers:Record<string,string>={'이름':'GitLab','허용 저장소':'team','보호 브랜치':'main','토큰':'fake-tui-token-123456'};
  let chooseStep=0;
  const modal:Modals={confirm:async()=>true,message:async()=>{},wait:async(_options,until)=>{await until;return true;},
   prompt:async options=>{prompts.push({title:options.title,...options.secret?{secret:true}:{}});return answers[options.title]??'';},
   choose:async options=>{chooseStep++;if(chooseStep===1)return options.items.length-1;if(chooseStep===2)return options.items.findIndex(item=>item.label==='GitLab');return 0;}};
  const said=await gitSourcesFlow(modal,client);
  expect(prompts.find(prompt=>prompt.title==='토큰')?.secret).toBe(true);
  expect(calls.at(-1)).toMatchObject({method:'POST',path:'/api/cli/git-sources',body:{kind:'gitlab',method:'token',token:'fake-tui-token-123456',scopes:['team'],protectedBranches:['main']}});
  expect(said).toContain('GitLab');expect(said).not.toContain('fake-tui-token-123456');
  expect(sourcesTable([created as never]).join('\n')).not.toContain('fake-tui-token');
 });
});

/* Who may change a connection, and where a token may go. No Git host is contacted: refused before, or a listener on this machine. */
const plainToken=['fixture','value','0123456789'].join('-');
const memory=()=>{const kept=new Map<string,string>();return {kept,store:{get:async(name:string)=>kept.get(name),set:async(name:string,value:string)=>{kept.set(name,value);}}};};
const codes=(app:ReturnType<typeof Fastify>)=>app.setErrorHandler((error:Error,_request:FastifyRequest,reply:FastifyReply)=>error instanceof AppError?reply.code(error.status).send({error:{code:error.code,message:error.message}}):reply.code(400).send({error:{message:error.message}}));
const loginOf='00000000-0000-4000-8000-000000000001';
const routes:[method:'GET'|'POST'|'PATCH'|'DELETE'|'PUT',path:string][]=[['GET','/git-sources'],['POST','/git-sources'],['POST','/git-sources/host-keys'],['PATCH','/git-sources/github'],['POST','/git-sources/github/token'],['POST','/git-sources/github/key'],['POST','/git-sources/github/test'],['POST','/git-sources/github/host-key'],['DELETE','/git-sources/github'],
 ['GET','/git-logins'],['PUT','/git-logins/app'],['POST','/git-logins'],['GET','/git-logins/'+loginOf],['DELETE','/git-logins/'+loginOf]];

describe('Git 소스 routes',()=>{
 const owner:Principal={id:'owner:fixture',kind:'owner',permissions:['*'],prefixes:['']};
 const signedIn={cookie:'fixture=owner'},mutation={...signedIn,origin:'http://127.0.0.1:4310','x-agent-os-csrf':'fixture'};
 const fixture=async()=>{
  const {kept,store:backing}=memory(),app=Fastify();codes(app);
  const gitSources=await new GitSourceService({store:backing,privateDir:'/nonexistent-agentos-private',run:async()=>{throw new Error('no command may run');}}).load();
  const ownerPrincipal=async(headers:Headers):Promise<Principal>=>{
   if(headers.get('cookie')==='fixture=delegated')return {...owner,delegated:true};
   if(headers.get('cookie')==='fixture=other')return {...owner,id:'agent:fixture',kind:'agent'} as Principal;
   if(headers.get('cookie')!=='fixture=owner')throw new AppError('unauthorized','Sign in',401);
   return owner;
  };
  const requireOwnerMutation=async(headers:Headers)=>{if(headers.get('origin')!==mutation.origin||headers.get('x-agent-os-csrf')!=='fixture')throw new AppError('forbidden','Origin and CSRF required',403);return ownerPrincipal(headers);};
  registerGitSourceRoutes(app,{gitSources,auth:{ownerPrincipal,requireOwnerMutation}});
  registerGitSourceCliRoutes(app,request=>authorizeCli(request,'fixture-cli',4310),()=>gitSources);
  return {app,kept,gitSources};
 };
 it('every web and CLI route is denied to agents by its own row',()=>{
  for(const base of ['/api','/api/cli'])for(const [method,path] of routes){
   const row=base+path.replace('/github','/:id').replace(loginOf,':login');
   expect(agentRoutePolicies.filter(([m,p])=>m===method&&p===row).map(item=>item[2]),method+' '+row).toEqual(['deny']);
  }
 });
 it('refuses no session, delegated and non-owner principals, and every change without CSRF or from another origin',async()=>{
  const {app,kept}=await fixture();
  try{
   for(const [method,path] of routes){
    const url='/api'+path,send=async(headers:Record<string,string>)=>(await app.inject({method,url,headers,...method==='GET'||method==='DELETE'?{}:{payload:{}}})).statusCode;
    const {cookie:_,...unsigned}=mutation;
    expect(await send(unsigned),method+url).toBe(401);
    expect(await send({...mutation,cookie:'fixture=delegated'}),method+url).toBe(403);
    expect(await send({...mutation,cookie:'fixture=other'}),method+url).toBe(403);
    if(method==='GET')continue;
    expect(await send(signedIn),method+url).toBe(403);
    expect(await send({...mutation,'x-agent-os-csrf':'wrong'}),method+url).toBe(403);
    expect(await send({...mutation,origin:'https://elsewhere.invalid'}),method+url).toBe(403);
   }
   expect(kept.size).toBe(0);
  }finally{await app.close();}
 });
 it('CLI routes need the CLI token, no browser headers and no proxy',async()=>{
  const {app,kept}=await fixture();const good={host:'127.0.0.1:4310',authorization:'Bearer fixture-cli'};
  try{
   for(const [method,path] of routes){
    const send=async(headers:Record<string,string>)=>(await app.inject({method,url:'/api/cli'+path,headers,...method==='GET'||method==='DELETE'?{}:{payload:{}}})).statusCode;
    expect(await send({host:good.host})).toBe(401);
    expect(await send({...good,origin:'http://127.0.0.1:4310'})).toBe(403);
    expect(await send({...good,'x-forwarded-for':'127.0.0.1'})).toBe(403);
    expect(await send({...good,host:'elsewhere.invalid'})).toBe(403);
   }
   expect(kept.size).toBe(0);
   expect((await app.inject({url:'/api/cli/git-sources',headers:good})).statusCode).toBe(200);
  }finally{await app.close();}
 });
 it('no answer carries the token, also not a validation error',async()=>{
  const {app,kept}=await fixture();
  try{
   const said:string[]=[];
   const call=async(method:'GET'|'POST'|'PATCH'|'DELETE',path:string,payload?:object)=>{const out=await app.inject({method,url:'/api/git-sources'+path,headers:mutation,...payload?{payload}:{}});said.push(out.body);expect(out.headers['cache-control']).toBe('no-store');return out.statusCode;};
   expect(await call('POST','',{kind:'github',method:'token',name:'GitHub',token:plainToken})).toBe(200);
   expect(await call('POST','/github/token',{token:plainToken+'-2'})).toBe(200);
   expect(await call('POST','/github/token',{token:plainToken+'\n'})).toBeGreaterThanOrEqual(400);
   expect(await call('PATCH','/github',{token:plainToken,unknown:plainToken})).toBeGreaterThanOrEqual(400);
   expect(await call('GET','')).toBe(200);
   expect([...kept.values()].join()).toContain(plainToken);
   expect(await call('DELETE','/github')).toBe(200);
   expect(said.join('\n')).not.toContain(plainToken);
   expect([...kept.values()].join()).not.toContain(plainToken);
  }finally{await app.close();}
 });
});

describe('Git 소스 keeps a token at its registered host',()=>{
 const listen=async(answer:(request:IncomingMessage,response:ServerResponse)=>void)=>{const server=createServer(answer);await new Promise<void>(done=>server.listen(0,'127.0.0.1',()=>done()));return {server,origin:'http://127.0.0.1:'+(server.address() as {port:number}).port};};
 const make=async(over:Partial<GitSourceServiceOptions>={})=>{const kept=memory();return {kept:kept.kept,service:await new GitSourceService({store:kept.store,privateDir:'/nonexistent-agentos-private',...over}).load()};};
 const gitlab={kind:'gitlab-self',method:'token',name:'GitLab',host:'https://git.example.invalid',token:plainToken} as const;
 it('refuses another host or plain http for the API address, and a new host without a new token; a refused change changes nothing',async()=>{
  const {service}=await make();
  try{
   await expect(service.create({...gitlab,apiUrl:'https://elsewhere.invalid/api/v4'})).rejects.toThrow(/API 주소/);
   await expect(service.create({...gitlab,apiUrl:'http://git.example.invalid/api/v4'})).rejects.toThrow(/http:/);
   await expect(service.create({...gitlab,kind:'github',host:'https://elsewhere.invalid'})).rejects.toThrow(/API 주소/);
   const {id}=await service.create({...gitlab,apiUrl:'https://api.git.example.invalid/api/v4'});
   const before=JSON.stringify((await service.list()).items);
   await expect(service.update(id,{host:'https://elsewhere.invalid',apiUrl:null})).rejects.toThrow(/토큰을 함께/);
   await expect(service.update(id,{host:'http://git.example.invalid'})).rejects.toThrow(/http:/);
   await expect(service.update(id,{scopes:['org'],apiUrl:'https://elsewhere.invalid'})).rejects.toThrow(/API 주소/);
   expect(JSON.stringify((await service.list()).items)).toBe(before);
   expect(await service.update(id,{host:'https://elsewhere.invalid',apiUrl:null,token:plainToken})).toMatchObject({host:'https://elsewhere.invalid',usable:true});
  }finally{await service.close();}
 });
 it('follows no redirect, neither in the relay nor in the connection test',async()=>{
  const reached:string[]=[];
  const elsewhere=await listen((request,response)=>{reached.push(request.url??'');response.end('{}');});
  const host=await listen((request,response)=>{request.resume();response.writeHead(302,{location:elsewhere.origin+(request.url??'/'),'content-type':'application/json'});response.end('{"username":"x"}');});
  const {service}=await make();
  try{
   const {id}=await service.create({...gitlab,host:host.origin,allowInsecureHttp:true});
   expect((await service.test(id,{})).status).toMatchObject({ok:false});
   const session=(await service.session({label:'local',remote:false}))!;
   const answer=await fetch('http://127.0.0.1:'+session.httpPort+'/'+session.cap+'/'+id+'/org/app.git/info/refs?service=git-upload-pack',{redirect:'manual'});
   expect(answer.status).toBe(502);expect(answer.headers.get('location')).toBeNull();expect(await answer.text()).not.toContain(plainToken);
   expect(session.events).toMatchObject([{outcome:'denied'}]);
   session.revoke();expect(reached).toEqual([]);
  }finally{await service.close();host.server.close();elsewhere.server.close();}
 });
 it('sends nothing when the CA file cannot be read, and masks the header form of the token',async()=>{
  const seen:string[]=[];const host=await listen((request,response)=>{seen.push(request.headers.authorization??'');response.writeHead(200,{'content-type':'text/plain'});response.end('ok');});
  const {service}=await make();
  try{
   const {id}=await service.create({...gitlab,host:host.origin,allowInsecureHttp:true,caBundle:'/nonexistent-agentos-ca.pem'});
   const session=(await service.session({label:'local',remote:false}))!,url='http://127.0.0.1:'+session.httpPort+'/'+session.cap+'/'+id+'/org/app.git/info/refs?service=git-upload-pack';
   expect((await fetch(url)).status).toBe(502);expect((await service.test(id,{})).status).toMatchObject({ok:false});expect(seen).toEqual([]);
   await service.update(id,{caBundle:null});
   expect((await fetch(url)).status).toBe(200);expect(seen).toHaveLength(1);
   expect(maskRelay(seen[0]!+' '+plainToken,session,'http://127.0.0.1:'+session.httpPort)).toBe('Basic [secret] [secret]');
   session.revoke();expect((await fetch(url)).status).toBe(403);
  }finally{await service.close();host.server.close();}
 });
 it('an unreadable registry gives no sources and is never written over',async()=>{
  const {kept,store:backing}=memory();kept.set(GIT_SOURCES_FILE,'{broken');const errors:unknown[]=[];
  const service=await new GitSourceService({store:backing,privateDir:'/nonexistent-agentos-private',onError:error=>{errors.push(error);}}).load();
  try{
   expect(await service.session({label:'local',remote:false})).toBeNull();expect(errors).toHaveLength(1);
   await expect(service.create(gitlab)).rejects.toThrow(/읽을 수 없어/);expect(kept.get(GIT_SOURCES_FILE)).toBe('{broken');
  }finally{await service.close();}
 });
 it('a development computer gets a session only for a source the owner allowed there',async()=>{
  const {service}=await make();
  try{
   const {id}=await service.create(gitlab);
   const forwarded:string[]=[];
   const devHosts={require:()=>({}),connections:{forward:async(alias:string)=>{forwarded.push(alias);return [41001,41002];}}} as unknown as DevHostService;
   const git=gitForRun(service,devHosts,ownerRun())!;
   expect(await git.open('lab')).toBeNull();expect(forwarded).toEqual([]);
   await service.update(id,{allowDevHosts:true});
   const session=(await git.open('lab'))!;
   expect(forwarded).toEqual(['lab']);expect(JSON.stringify(session.env)).toContain('http://127.0.0.1:41001/');expect(JSON.stringify(session.env)).not.toContain(plainToken);
   session.close();
  }finally{await service.close();}
 });
});
