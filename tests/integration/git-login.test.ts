import {spawnSync} from 'node:child_process';
import {chmod,mkdir,mkdtemp,readFile,rm,symlink,writeFile} from 'node:fs/promises';
import {createServer,type IncomingMessage,type Server} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {QueryClient,QueryClientProvider} from '@tanstack/react-query';
import {createElement} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import {AppError} from '@agent-os/contracts';
import {gitHostKeyAdvice,gitLoginKinds,gitLoginRunning,gitLoginScopes,gitOAuthAppSetup,type GitLoginView} from '@agent-os/contracts/git-login';
import {gitHostKeyTrouble,type GitSourceList} from '@agent-os/contracts/git-sources';
import {gitHttp} from '../../apps/control/src/git-sources-http.ts';
import {localPublicKeys} from '../../apps/control/src/git-sources-login.ts';
import {GIT_OAUTH_FILE,GIT_SECRETS_FILE,GITHUB_META,GitSourceService,runCommand,sshFingerprint} from '../../apps/control/src/git-sources.ts';
import {SSH_BINARY,SSH_KEYSCAN} from '../../apps/host-bridge/src/ssh.ts';
import {GitSourcesSettings} from '../../apps/web/src/git-sources.tsx';
import {ControlError,type ControlClient} from '../../scripts/agentos-cli/client.ts';
import {gitCommand} from '../../scripts/agentos-cli/git.ts';
import {gitLoginFlow,loginLines,terminalUi,type LoginUi} from '../../scripts/agentos-cli/git-login.ts';
import {painter} from '../../scripts/agentos-cli/text.ts';
import {App,type Modals} from '../../scripts/agentos-cli/tui-app.ts';
import {gitSourcesFlow} from '../../scripts/agentos-cli/tui-git.ts';

/*
 * Git 소스 로그인 (docs/git-sources.md) against fake GitHub and GitLab hosts on this machine: every address the service asks for is sent to
 * the fake, and one it does not know fails the test, so no real account, key or host is ever touched. ssh, ssh-keyscan, gh and glab are
 * answered here too; only ssh-keygen really runs, in a temporary folder.
 */
const fake=(name:string)=>['fake',name,'0123456789'].join('-');
const codeOf=fake('device'),tokenOf=fake('access'),refreshOf=fake('renewal'),clientId='fakeclient0001';
/** GitLab.com's published ED25519 host key (its documentation's known_hosts entry): the constant in git-sources.ts must match it. */
const gitlabKey='AAAAC3NzaC1lZDI1NTE5AAAAIAfuCHKVTjquxvt6CM6tdG4SLp1Btn/nOeHHE5UOzRdf';
const hostBlob=(seed:string)=>Buffer.concat([Buffer.from([0,0,0,11]),Buffer.from('ssh-ed25519'),Buffer.from([0,0,0,32]),Buffer.alloc(32,seed)]).toString('base64');
interface Seen {method:string;path:string;body:string;authorization:string}

describe('Git 소스 로그인 with fake hosts',()=>{
 let root='',server:Server,origin='',clock=0,seen:Seen[]=[],waits:number[]=[],commands:{file:string;args:readonly string[];input:string|undefined}[]=[],audits:string[]=[],files:Map<string,string>;
 let answers:Record<string,(request:Seen)=>{status?:number;body?:unknown;headers?:Record<string,string>}>,keys:{key:string;title?:string}[],offered:string,service:GitSourceService,sshKnows:()=>boolean;
 /** What the token endpoint says, one after the other; the last answer stays. */
 let polls:{status?:number;body?:unknown}[];
 const secrets=()=>[codeOf,tokenOf,refreshOf];
 const listed=()=>JSON.stringify([...files.entries()]);

 beforeEach(async()=>{
  root=await mkdtemp(join(tmpdir(),'agentos-git-login-'));await mkdir(join(root,'ssh'));
  clock=Date.parse('2026-12-24T00:00:00Z');seen=[];waits=[];commands=[];audits=[];files=new Map();keys=[];offered=hostBlob('k');sshKnows=()=>keys.length>0;
  polls=[{status:400,body:{error:'authorization_pending'}},{body:{access_token:tokenOf,token_type:'bearer',scope:'repo,workflow'}}];
  const code={device_code:codeOf,user_code:'WDJB-MJHT',expires_in:900,interval:5};
  const token=()=>polls.length>1?polls.shift()!:polls[0]!;
  const userKeys=(request:Seen)=>{
   if(request.method==='GET')return {body:keys};
   keys.push(JSON.parse(request.body) as {key:string});return {status:201,body:{id:1}};
  };
  answers={
   '/login/device/code':()=>({body:{...code,verification_uri:origin+'/login/device'}}),'/login/oauth/access_token':token,
   '/oauth/authorize_device':()=>({body:{...code,verification_uri:origin+'/oauth/device'}}),'/oauth/token':token,
   '/user':()=>({body:{login:'fake-owner'}}),'/api/v3/user':()=>({body:{login:'fake-owner'}}),'/api/v4/user':()=>({body:{username:'fake-owner'}}),
   '/user/keys':userKeys,'/api/v3/user/keys':userKeys,'/api/v4/user/keys':userKeys,
   '/meta':()=>({body:{ssh_keys:['ssh-ed25519 '+hostBlob('k')]}}),
  };
  server=createServer((request:IncomingMessage,response)=>{
   const chunks:Buffer[]=[];request.on('data',(chunk:Buffer)=>chunks.push(chunk));
   request.on('end',()=>{
    const entry={method:request.method??'',path:(request.url??'').split('?')[0]!,body:Buffer.concat(chunks).toString(),authorization:String(request.headers.authorization??'')};seen.push(entry);
    const said=answers[entry.path]?.(entry)??{status:404,body:{message:'Not Found'}};
    response.writeHead(said.status??200,{'content-type':'application/json',...said.headers});response.end(JSON.stringify(said.body??null));
   });
  });
  await new Promise<void>(done=>server.listen(0,'127.0.0.1',()=>done()));
  origin='http://127.0.0.1:'+(server.address() as {port:number}).port;
  service=await open();
 });
 afterEach(async()=>{await service.close();await new Promise(done=>{server.close(done);server.closeAllConnections();});await rm(root,{recursive:true,force:true});});
 const open=()=>new GitSourceService({
  store:{get:async name=>files.get(name),set:async(name,value)=>{files.set(name,value);}},privateDir:join(root,'private'),sshDir:join(root,'ssh'),
  audit:async(type,payload)=>{audits.push(type+JSON.stringify(payload));},now:()=>new Date(clock),wait:async(ms,signal)=>{signal.throwIfAborted();waits.push(ms);clock+=ms;},
  http:(url,request)=>{
   const mapped=url===GITHUB_META?origin+'/meta':url.replace(/^https:\/\/(?:api\.)?(?:github|gitlab)\.com(?=\/)/,origin);
   if(!mapped.startsWith(origin+'/'))throw new Error('no such fake host: '+url);
   return gitHttp(mapped,request);
  },
  run:async(file,args,options)=>{
   if(file===SSH_KEYSCAN)return {code:0,stdout:'host ssh-ed25519 '+offered+'\n',stderr:''};
   if(file===SSH_BINARY){
    // As OpenSSH with StrictHostKeyChecking: the pinned file has to hold the key the host offers, whatever the account says.
    const pinned=await readFile(args.find(arg=>arg.startsWith('UserKnownHostsFile='))!.slice('UserKnownHostsFile='.length).replace(/^"|"$/g,''),'utf8').catch(()=>'');
    if(!pinned.includes(offered))return {code:255,stdout:'',stderr:'No ED25519 host key is known for agentos-git-x and you have requested strict checking.\nHost key verification failed.\n'};
   }
   if(file===SSH_BINARY)return sshKnows()?{code:1,stdout:'',stderr:"Hi fake-owner! You've successfully authenticated, but GitHub does not provide shell access."}:{code:255,stdout:'',stderr:'git@host: Permission denied (publickey).'};
   if(file==='gh'||file==='glab'){commands.push({file,args,input:options.input});return file==='gh'?{code:0,stdout:tokenOf+'\n',stderr:''}:{code:0,stdout:'capability[]=authtype\nusername=oauth2\npassword='+tokenOf+'\npassword_expiry_utc='+(clock/1000+7200)+'\noauth_refresh_token='+refreshOf+'\n',stderr:''};}
   if(!/ssh-keygen$/.test(file))throw new Error('no such command here: '+file);
   return runCommand(file,args,options);
  }}).load();
 const ended=async(id:string):Promise<GitLoginView>=>{for(let tries=0;tries<400;tries++){const view=service.login.view(id);if(!gitLoginRunning(view))return view;await new Promise(done=>setTimeout(done,10));}throw new Error('the login did not end');};
 const states=(view:GitLoginView)=>Object.fromEntries(view.steps.map(step=>[step.id,step.state]));
 const app=(kind:'github'|'gitlab'|'gitlab-self')=>service.login.setApp({kind,clientId,...kind==='gitlab-self'?{host:origin,allowInsecureHttp:true}:{}});
 const selfHosted={kind:'gitlab-self',host:'',allowInsecureHttp:true} as const;

 it('GitHub in the browser over SSH: code shown, key uploaded, host key verified and pinned, tested; the token is not kept',async()=>{
  await app('github');
  polls=[{body:{error:'authorization_pending'}},{body:{error:'slow_down',interval:10}},{body:{error:'authorization_pending'}},{body:{access_token:tokenOf,scope:'write:public_key'}}];
  const started=await service.login.start({kind:'github',method:'device',protocol:'ssh',key:'generated',upload:true,keyTitle:'Fake Mac'});
  expect(started).toMatchObject({state:'waiting',device:{userCode:'WDJB-MJHT',verificationUri:'https://github.com/login/device'},source:null});
  const view=await ended(started.id);
  expect(view).toMatchObject({state:'done',account:'fake-owner',device:null,source:{method:'ssh',usable:true,ssh:{hostKeyFingerprint:sshFingerprint(hostBlob('k'))}}});
  expect(states(view)).toEqual({'sign-in':'done',save:'done',upload:'done','host-key':'done',test:'done'});
  expect(waits).toEqual([5000,5000,10_000,10_000]);
  const asked=new URLSearchParams(seen[0]!.body);
  expect([asked.get('client_id'),asked.get('scope')]).toEqual([clientId,'write:public_key']);
  expect(keys).toEqual([{title:'Fake Mac',key:view.source!.ssh!.publicKey!.split(' ').slice(0,2).join(' ')}]);
  for(const secret of secrets()){expect(listed()).not.toContain(secret);expect(JSON.stringify([started,view,audits,await service.list()])).not.toContain(secret);}
 });

 it('GitLab over HTTPS: the token is stored, renewed once before it ends, and its end is said when it cannot be',async()=>{
  await app('gitlab-self');
  polls=[{body:{access_token:tokenOf,refresh_token:refreshOf,expires_in:7200,scope:'read_user read_repository write_repository'}}];
  const view=await ended((await service.login.start({...selfHosted,host:origin,method:'device',protocol:'https',scopes:['team']})).id);
  expect(view).toMatchObject({state:'done',source:{method:'token',hasToken:true,usable:true,oauth:{refreshable:true,expiresAt:'2026-12-24T02:00:05.000Z'},status:{ok:true,login:'fake-owner'}}});
  expect(seen[0]).toMatchObject({path:'/oauth/authorize_device'});expect(new URLSearchParams(seen[0]!.body).get('scope')).toBe('read_user read_repository write_repository');
  expect(files.get(GIT_SECRETS_FILE)).toContain(tokenOf);expect(files.get(GIT_SECRETS_FILE)).not.toContain(refreshOf);
  expect(JSON.stringify([view,audits])).not.toMatch(new RegExp(secrets().join('|')));
  // Two uses in the last minutes: one renewal, with the stored client ID, and the new pair is kept over a restart.
  const id=view.source!.id;clock=Date.parse('2026-12-24T01:58:00Z');seen=[];
  polls=[{body:{access_token:tokenOf+'-2',refresh_token:refreshOf+'-2',expires_in:7200}}];
  await Promise.all([service.test(id,{}),service.test(id,{})]);
  const renewals=seen.filter(item=>item.path==='/oauth/token');
  expect(renewals.map(item=>Object.fromEntries(new URLSearchParams(item.body)))).toEqual([{client_id:clientId,grant_type:'refresh_token',refresh_token:refreshOf}]);
  expect(seen.filter(item=>item.path==='/api/v4/user').map(item=>item.authorization)).toEqual(['Bearer '+tokenOf+'-2','Bearer '+tokenOf+'-2']);
  await service.close();service=await open();
  expect((await service.list()).items[0]).toMatchObject({usable:true,oauth:{refreshable:true}});
  // A lost connection is tried again later; a refused renewal ends the sign-in.
  clock=Date.parse('2026-12-24T05:00:00Z');polls=[{status:503}];
  expect((await service.test(id,{})).status).toMatchObject({ok:false});expect((await service.list()).items[0]).toMatchObject({usable:true});
  polls=[{status:400,body:{error:'invalid_grant'}}];
  expect((await service.test(id,{})).status?.error).toMatch(/다시 로그인/);
  expect((await service.list()).items[0]).toMatchObject({usable:false,problem:expect.stringMatching(/다시 로그인/)});
  // Signing in again replaces the token in the same source; a pasted token has no sign-in behind it.
  polls=[{body:{access_token:tokenOf+'-3',expires_in:7200}}];
  const again=await ended((await service.login.start({source:id,method:'device'})).id);
  expect(again).toMatchObject({state:'done',source:{id,usable:true,oauth:{refreshable:false}}});expect((await service.list()).items).toHaveLength(1);
  expect((await service.rotate(id,{token:fake('typed')})).oauth).toBeNull();
  await service.remove(id);expect(files.get(GIT_OAUTH_FILE)).not.toContain(refreshOf);
 });

 it('ends on a refusal, an expired code and a cancel, and saves nothing',async()=>{
  await app('github');
  const go=()=>service.login.start({kind:'github',method:'device',protocol:'https'});
  polls=[{body:{error:'access_denied'}}];expect(await ended((await go()).id)).toMatchObject({state:'failed',code:'access_denied',error:expect.stringMatching(/거부/)});
  polls=[{body:{error:'authorization_pending'}}];expect(await ended((await go()).id)).toMatchObject({state:'failed',code:'expired_token'});
  polls=[{body:{error:'device_flow_disabled'}}];expect((await ended((await go()).id)).error).toContain('Enable Device Flow');
  polls=[{body:{error:'\u001b[31mhostile words'}}];expect((await ended((await go()).id)).error).toBe('호스트가 로그인을 거부했습니다.');
  // Cancelled while the first wait runs: the token endpoint is not asked again.
  const slow=new GitSourceService({...service.options,wait:(_ms,signal)=>new Promise((_done,refuse)=>signal.addEventListener('abort',()=>refuse(new Error('aborted')),{once:true}))});await slow.load();seen=[];
  const id=(await slow.login.start({kind:'github',method:'device',protocol:'https'})).id;
  expect(slow.login.cancel(id)).toMatchObject({state:'cancelled',device:null});await new Promise(done=>setTimeout(done,30));
  expect(slow.login.view(id).state).toBe('cancelled');expect(seen.map(item=>item.path)).toEqual(['/login/device/code']);
  slow.login.cancel(id);expect(()=>slow.login.view(id)).toThrow(/다시 시작/);await slow.close();
  expect((await service.list()).items).toEqual([]);
 });

 it('asks for a client ID first, has none built in, and takes neither a foreign page nor a redirect from the host',async()=>{
  await expect(service.login.start({kind:'github',method:'device',protocol:'https'})).rejects.toMatchObject({code:'oauth_app_missing'});
  expect(seen).toEqual([]);expect((await service.login.options()).apps).toEqual([]);
  for(const kind of gitLoginKinds)expect(gitOAuthAppSetup(kind,'https://git.example.invalid').steps.join()).toMatch(/Client ID|Application ID/);
  await app('github');
  answers['/login/device/code']=()=>({body:{device_code:codeOf,user_code:'WDJB-MJHT',verification_uri:'https://elsewhere.invalid/login'}});
  const foreign=await service.login.start({kind:'github',method:'device',protocol:'https'});
  expect(foreign.device?.verificationUri).toBe('https://github.com/login/device');await service.remove((await ended(foreign.id)).source!.id);
  answers['/login/device/code']=()=>({body:{device_code:codeOf,user_code:'\u001b]0;x',verification_uri:'https://github.com/login/device'}});
  await expect(service.login.start({kind:'github',method:'device',protocol:'https'})).rejects.toMatchObject({code:'sign_in_refused'});
  seen=[];answers['/login/device/code']=()=>({status:302,headers:{location:origin+'/elsewhere'}});
  await expect(service.login.start({kind:'github',method:'device',protocol:'https'})).rejects.toMatchObject({code:'unsupported'});
  expect(seen.map(item=>item.path)).toEqual(['/login/device/code']);
 });

 it('a key that is on the account already counts as uploaded; one used elsewhere does not, and the source stays',async()=>{
  const go=async(over:object={})=>ended((await service.login.start({kind:'github',method:'token',token:tokenOf,protocol:'ssh',key:'generated',upload:true,...over})).id);
  // Listed only after the refused POST: added meanwhile.
  answers['/user/keys']=request=>{if(request.method==='GET')return {body:keys};keys.push(JSON.parse(request.body) as {key:string});return {status:422,body:{errors:[{message:'key is already in use'}]}};};
  const first=await go();expect(first.steps.find(step=>step.id==='upload')).toMatchObject({state:'done',note:expect.stringMatching(/이미/)});
  seen=[];const id=first.source!.id;
  const again=await ended((await service.login.start({source:id,method:'token',token:tokenOf,upload:true})).id);
  expect(states(again).upload).toBe('done');expect(seen.filter(item=>item.method==='POST')).toEqual([]);
  await expect(go()).rejects.toMatchObject({code:'conflict',details:{source:id}});
  await service.remove(id);keys=[];sshKnows=()=>false;
  answers['/user/keys']=request=>request.method==='GET'?{body:[]}:{status:422,body:{errors:[{message:'key is already in use'}]}};
  const refused=await go();
  expect(refused).toMatchObject({state:'done',source:{method:'ssh'}});expect(refused.steps.find(step=>step.id==='upload')).toMatchObject({state:'failed',note:expect.stringMatching(/다른 계정/)});
  expect(refused.steps.find(step=>step.id==='test')?.note).toMatch(/공개 키가 없/);
  await service.remove(refused.source!.id);
  // A token that may not add keys is refused before anything is saved.
  answers['/user']=()=>({body:{login:'fake-owner'},headers:{'x-oauth-scopes':'repo'}});
  expect(await go()).toMatchObject({state:'failed',code:'missing_scope'});expect((await service.list()).items).toEqual([]);
  expect(listed()+audits.join()).not.toContain(tokenOf);
 });

 it('pins only a published host key by itself: GitLab.com by its documented fingerprint, others when the owner confirms',async()=>{
  const add=(over:object)=>service.create({method:'ssh',name:'Fake',...over});
  offered=gitlabKey;const gitlab=await add({kind:'gitlab'});
  expect(gitlab.problem).toMatch(/호스트 키/);
  expect(await service.hostKey(gitlab.id,{})).toMatchObject({pinned:true,official:'match',officialUrl:expect.stringContaining('docs.gitlab.com'),source:{problem:null}});
  const github=await add({kind:'github'});offered=hostBlob('x');const strange=sshFingerprint(hostBlob('x'));
  expect(await service.hostKey(github.id,{})).toMatchObject({pinned:false,official:'mismatch',source:{usable:false}});
  await expect(service.hostKey(github.id,{confirm:strange})).rejects.toMatchObject({code:'ssh_host_key_mismatch'});
  answers['/meta']=()=>({status:503});
  expect(await service.hostKey(github.id,{})).toMatchObject({pinned:false,official:'unavailable'});
  const own=await add({kind:'gitlab-self',host:'https://git.example.invalid'});
  const check=await service.hostKey(own.id,{});
  expect(check).toMatchObject({pinned:false,official:'none',officialUrl:null,keys:[{type:'ssh-ed25519',fingerprint:strange}]});
  await expect(service.hostKey(own.id,{confirm:sshFingerprint(hostBlob('y'))})).rejects.toMatchObject({code:'ssh_host_key_mismatch'});
  expect((await service.list()).items.find(item=>item.id===own.id)?.usable).toBe(false);
  expect(await service.hostKey(own.id,{confirm:strange})).toMatchObject({pinned:true,source:{usable:true,ssh:{hostKeyFingerprint:strange}}});
  expect(audits.filter(line=>line.startsWith('git_sources.host_key'))).toEqual([expect.stringContaining('docs.gitlab.com'),expect.stringContaining('"verified":"owner"')]);
 });

 it('a pinned host key that is another one now, or lost: the test says so, and the same fix as for a missing one works',async()=>{
  const find=async(id:string)=>(await service.list()).items.find(item=>item.id===id)!,known=(id:string)=>join(root,'private','git-sources-known',id);
  keys=[{key:'any'}];const old=sshFingerprint(hostBlob('k')),next=sshFingerprint(hostBlob('n'));
  const own=(await service.create({kind:'gitlab-self',method:'ssh',name:'Own',host:'https://git.example.invalid',confirmHostKey:old})).id;
  expect((await service.test(own,{})).status).toMatchObject({ok:true});expect(gitHostKeyTrouble(await find(own))).toBeNull();
  // Another key: nothing changes until the owner chooses, and both fingerprints are shown.
  offered=hostBlob('n');const failed=await service.test(own,{});
  expect(failed.status).toMatchObject({ok:false,code:'ssh_host_key_mismatch',error:expect.stringMatching(/고정한 호스트 키와 다르거나/)});expect(gitHostKeyTrouble(failed)).toBe('changed');
  const check=await service.hostKey(own,{});
  expect(check).toMatchObject({pinned:false,official:'none',previous:old,keys:[{fingerprint:next}],source:{ssh:{hostKeyFingerprint:old}}});expect(gitHostKeyAdvice(check)).toContain(old);
  expect(await readFile(known(own),'utf8')).toContain(hostBlob('k'));
  const fixed=await service.hostKey(own,{confirm:next});
  expect(fixed).toMatchObject({pinned:true,previous:old,source:{status:{ok:true},ssh:{hostKeyFingerprint:next}}});expect(gitHostKeyTrouble(fixed.source)).toBeNull();
  // The same key with its file gone: the owner confirmed it before, so it is written again.
  await rm(known(own));expect(gitHostKeyTrouble(await service.test(own,{}))).toBe('changed');
  expect(await service.hostKey(own,{})).toMatchObject({pinned:true,previous:null,source:{status:{ok:true}}});
  // Typed in by the owner (`agentos git pin ID SHA256:…`): the failure of the old key is over.
  offered=hostBlob('k');await service.test(own,{});expect(gitHostKeyTrouble(await service.update(own,{confirmHostKey:old}))).toBeNull();
  // GitHub.com changed its key: the published one replaces it, also in the middle of a sign-in; one that is not published never does.
  const github=(await service.create({kind:'github',method:'ssh',name:'GitHub',confirmHostKey:old})).id;
  offered=hostBlob('x'); // Neither the pinned key nor the published replacement.
  answers['/meta']=()=>({body:{ssh_keys:['ssh-ed25519 '+hostBlob('n')]}});
  expect(gitHostKeyTrouble(await service.test(github,{}))).toBe('changed');
  expect(await service.hostKey(github,{})).toMatchObject({pinned:false,official:'mismatch',source:{ssh:{hostKeyFingerprint:old}}});
  offered=hostBlob('n');
  const again=await ended((await service.login.start({source:github,method:'token',token:tokenOf,upload:true})).id);
  expect(states(again)).toEqual({'sign-in':'done',save:'done',upload:'done','host-key':'done',test:'done'});expect(again.source?.ssh?.hostKeyFingerprint).toBe(next);
 });

 it('lists ~/.ssh/*.pub alone and uses an existing key by its path without opening the private half',async()=>{
  const ssh=join(root,'ssh');
  expect(spawnSync('ssh-keygen',['-q','-t','ed25519','-N','','-C','me@fake','-f',join(ssh,'id_fake')]).status).toBe(0);
  const secret=(await readFile(join(ssh,'id_fake'),'utf8')).split('\n')[1]!;await chmod(join(ssh,'id_fake'),0o000);
  await writeFile(join(ssh,'orphan.pub'),'ssh-ed25519 '+hostBlob('o')+' alone\n');await writeFile(join(ssh,'config'),'Host secret-host\n');await writeFile(join(ssh,'notes.pub'),'not a key\n');await symlink(join(ssh,'config'),join(ssh,'link.pub'));
  const options=await service.login.options();
  expect(options.sshKeys).toEqual([{name:'id_fake.pub',keyPath:join(ssh,'id_fake'),type:'ssh-ed25519',comment:'me@fake',fingerprint:expect.stringMatching(/^SHA256:/),usable:true},expect.objectContaining({name:'orphan.pub',usable:false})]);
  expect(await localPublicKeys(join(root,'no-such-folder'))).toEqual([]);expect(commands).toEqual([]);
  const view=await ended((await service.login.start({kind:'github',method:'token',token:tokenOf,protocol:'ssh',key:'path',keyPath:join(ssh,'id_fake'),upload:true})).id);
  expect(view.source?.ssh).toMatchObject({keySource:'path',keyPath:join(ssh,'id_fake')});expect(keys[0]!.key).toBe((await readFile(join(ssh,'id_fake.pub'),'utf8')).split(' ').slice(0,2).join(' '));
  expect(JSON.stringify([options,view,seen,audits])+listed()).not.toContain(secret);
  await chmod(join(ssh,'id_fake'),0o600);
 });

 it('reads the gh or glab sign-in only when that login is started, and leaves the CLI signed in',async()=>{
  await service.login.options();expect(commands).toEqual([]);
  const github=await ended((await service.login.start({kind:'github',method:'import',protocol:'https'})).id);
  expect(github).toMatchObject({state:'done',method:'import',source:{method:'token',oauth:null}});
  const gitlab=await ended((await service.login.start({...selfHosted,host:origin,method:'import',protocol:'https'})).id);
  expect(gitlab.source?.oauth).toEqual({expiresAt:'2026-12-24T02:00:00.000Z',refreshable:false});expect(gitlab.steps.find(step=>step.id==='save')?.note).toMatch(/자동으로 갱신되지 않습니다/);
  expect(commands).toEqual([{file:'gh',args:['auth','token','--hostname=github.com'],input:undefined},{file:'glab',args:['auth','git-credential','get'],input:'protocol=http\nhost='+new URL(origin).host+'\n\n'}]);
  expect(listed()).not.toContain(refreshOf);expect(JSON.stringify([github,gitlab,audits])).not.toContain(tokenOf);
  clock+=3*3600_000;expect((await service.list()).items.find(item=>item.id===gitlab.source!.id)?.problem).toMatch(/다시 로그인/);
 });

 it('uploads nothing unless it was asked for, and refuses what it could not save before signing in',async()=>{
  const start=(value:object)=>service.login.start(value);
  await expect(start({kind:'github',method:'token',token:tokenOf,protocol:'ssh'})).rejects.toThrow(/올릴지/);
  await expect(start({kind:'github',protocol:'https'})).rejects.toThrow(/로그인 방법/);
  await expect(start({...selfHosted,host:'http://git.example.invalid',allowInsecureHttp:false,method:'token',token:tokenOf,protocol:'https'})).rejects.toThrow(/http/);
  await expect(start({kind:'github',method:'token',token:tokenOf,protocol:'ssh',key:'path',keyPath:join(root,'missing'),upload:true})).rejects.toThrow(/파일이 없/);
  expect(seen).toEqual([]);sshKnows=()=>false;
  const view=await ended((await start({kind:'github',protocol:'ssh',upload:false})).id);
  expect(states(view)).toEqual({save:'done',upload:'skipped','host-key':'done',test:'action'});
  expect(seen.map(item=>item.path)).toEqual(['/meta']);expect(loginLines(view).join('\n')).toContain(view.source!.ssh!.publicKey!);
  await expect(start({source:view.source!.id,method:'token',token:tokenOf})).rejects.toThrow(/upload/);
 });

 /** The CLI's client, answered by the service itself. */
 const client=()=>({call:(method:string,path:string,_schema:unknown,body?:unknown)=>handle(method,path,body).catch(error=>{throw error instanceof AppError?new ControlError(error.status,error.code,error.message,error.details):error;})} as unknown as ControlClient);
 const handle=async(method:string,path:string,body:unknown):Promise<unknown>=>{
  const rest=path.replace('/api/cli/','');
  if(rest==='git-logins')return method==='GET'?service.login.options():service.login.start(body);
  if(rest==='git-logins/app')return service.login.setApp(body);
  if(rest.startsWith('git-logins/'))return method==='DELETE'?service.login.cancel(rest.split('/')[1]!):service.login.view(rest.split('/')[1]!);
  if(rest==='git-sources')return service.list();
  const tested=/^git-sources\/([^/]+)\/test$/.exec(rest);if(tested)return service.test(tested[1]!,body);
  const pin=/^git-sources\/([^/]+)\/host-key$/.exec(rest);if(pin)return service.hostKey(pin[1]!,body);
  throw new Error('unexpected '+method+' '+path);
 };
 const scripted=(choices:(string|RegExp)[],texts:string[]):{ui:LoginUi;shown:string[]}=>{
  const shown:string[]=[];
  return {shown,ui:{
   choose:async options=>{shown.push(options.title);const want=choices.shift()!;const at=options.items.findIndex(item=>typeof want==='string'?item.label===want:want.test(item.label));if(at<0)throw new Error(options.title+': '+options.items.map(item=>item.label).join(' | '));return at;},
   prompt:async options=>{shown.push(options.title+(options.secret?' (숨김)':''));return texts.shift()!;},confirm:async options=>{shown.push(options.title);return true;},
   wait:async(options,until)=>{shown.push(...options.body);await until;return true;}}};
 };

 it('asks in a terminal as gh does: service, sign-in, protocol, key, then the one-time code',async()=>{
  offered=hostBlob('s');
  const {ui,shown}=scripted(['자체 호스팅 GitLab','웹 브라우저로 로그인','SSH',/새로 만들기/,/^SHA256:/],[origin,'Fake Mac',clientId]);
  const view=(await gitLoginFlow(ui,client(),{more:{allowInsecureHttp:true}},async()=>{await new Promise(done=>setTimeout(done,5));}))!;
  expect(shown).toEqual(expect.arrayContaining(['어느 서비스에 로그인할까요?','호스트 주소','어떻게 로그인할까요?','Git 작업에 쓸 프로토콜은?','어떤 SSH 공개 키를 계정에 올릴까요?','OAuth 앱 클라이언트 ID','일회용 코드: WDJB-MJHT']));
  expect(view).toMatchObject({state:'done',source:{usable:true}});expect(states(view)['host-key']).toBe('done');expect(keys[0]).toMatchObject({title:'Fake Mac',usage_type:'auth'});
  expect(loginLines(view).join('\n')).toMatch(/연결했습니다/);expect(shown.join()+loginLines(view).join()).not.toMatch(new RegExp(secrets().join('|')));
  // The same host again: offered as a sign-in to the source that exists.
  const second=scripted([],[]);
  const again=await gitLoginFlow(second.ui,client(),{kind:'gitlab-self',host:origin,method:'token',token:tokenOf,protocol:'ssh',key:'new',keyTitle:'x',more:{allowInsecureHttp:true}},async()=>{await new Promise(done=>setTimeout(done,5));});
  expect(second.shown[0]).toBe('이미 등록한 소스');expect(again?.source?.id).toBe(view.source!.id);expect((await service.list()).items).toHaveLength(1);
 });
 it('a client ID the host does not know is asked for again, and the CLI sign-in is read only after a yes',async()=>{
  await service.login.setApp({kind:'github',clientId:'mistyped00'});
  const good=answers['/login/device/code']!;answers['/login/device/code']=request=>new URLSearchParams(request.body).get('client_id')===clientId?good(request):{status:404,body:{error:'Not Found'}};
  await expect(service.login.start({kind:'github',method:'device',protocol:'https'})).rejects.toMatchObject({code:'oauth_app_refused'});
  const pause=async()=>{await new Promise(done=>setTimeout(done,5));},{ui,shown}=scripted([],[clientId]);
  expect(await gitLoginFlow(ui,client(),{kind:'github',method:'device',protocol:'https'},pause)).toMatchObject({state:'done'});
  expect(shown[0]).toBe('OAuth 앱 클라이언트 ID');expect((await service.login.options()).apps).toMatchObject([{clientId}]);
  // Nobody to ask: the refusal itself is what is said.
  await service.login.setApp({kind:'github',clientId:'mistyped00'});
  await expect(gitLoginFlow({...ui,prompt:async()=>{throw new Error('no terminal');}},client(),{kind:'github',method:'device',protocol:'https'},pause)).rejects.toMatchObject({code:'oauth_app_refused'});
  const asked=scripted([/^gh CLI/],[]);
  expect(await gitLoginFlow({...asked.ui,confirm:async options=>{asked.shown.push(...options.body);return false;}},client(),{kind:'github',protocol:'https'},pause)).toBeNull();
  expect(asked.shown.join()).toMatch(/한 번 읽습니다.*저장합니다/);expect(commands).toEqual([]);
  // A gh sign-in without the scope for keys: how to add it, and nothing saved.
  answers['/user']=()=>({body:{login:'fake-owner'},headers:{'x-oauth-scopes':'repo, gist'}});
  const refused=await ended((await service.login.start({kind:'github',method:'import',protocol:'ssh',key:'generated',upload:true})).id);
  expect(refused).toMatchObject({state:'failed',code:'missing_scope',error:expect.stringContaining('gh auth refresh --hostname github.com --scopes '+gitLoginScopes('github','ssh').join())});
 });
 it('the TUI offers the host key fix right where the connection test failed',async()=>{
  keys=[{key:'any'}];const id=(await service.create({kind:'gitlab-self',method:'ssh',name:'Own',host:'https://git.example.invalid',confirmHostKey:sshFingerprint(hostBlob('k'))})).id;
  offered=hostBlob('n');
  const {ui,shown}=scripted([/^Own/,'연결 시험',sshFingerprint(hostBlob('n'))],['']);
  const said=await gitSourcesFlow({...ui,message:async()=>{}} as Modals,client());
  expect(shown).toEqual(['Git 소스','Own','연결 시험','연결 시험','호스트 키 확인: git.example.invalid:22']);expect(said).toContain('시험 성공');
  expect((await service.list()).items.find(item=>item.id===id)?.ssh?.hostKeyFingerprint).toBe(sshFingerprint(hostBlob('n')));
 });
 it('cancelling the wait ends the login in Control',async()=>{
  await app('github');polls=[{body:{error:'authorization_pending'}}];
  const held=new GitSourceService({...service.options,wait:(_ms,signal)=>new Promise((_done,refuse)=>signal.addEventListener('abort',()=>refuse(new Error('aborted')),{once:true}))});await held.load();const real=service;service=held;
  try{
   const {ui}=scripted([],[]);
   const view=await gitLoginFlow({...ui,wait:async()=>false},client(),{kind:'github',method:'device',protocol:'https'},async()=>{});
   expect(view).toMatchObject({state:'cancelled',source:null});expect((await held.list()).items).toEqual([]);
  }finally{await held.close();service=real;}
 });
});

describe('Git 소스 cards',()=>{
 it('offer the host key fix for a key that is missing and for one that changed, and for nothing else',()=>{
  const ssh={keySource:'generated',keyPath:null,publicKey:'ssh-ed25519 AAAAfake fake',keyFingerprint:'SHA256:own',user:'git',port:22,hostname:'git.example.invalid',hostKeyFingerprint:'SHA256:pinned',hostKeyType:'ssh-ed25519'} as const;
  const card=(over:object)=>{
   const item={id:'own',name:'Own',kind:'gitlab-self',kindLabel:'GitLab',host:'https://git.example.invalid',insecureHttp:false,apiUrl:null,method:'ssh',username:null,hasToken:false,tokenRef:null,ssh,scopes:[],protectedBranches:[],allowDevHosts:false,caBundle:null,memo:'',usable:true,problem:null,status:null,lastUsedAt:null,addedAt:'2026-12-24T00:00:00Z',updatedAt:'2026-12-24T00:00:00Z',...over};
   const cache=new QueryClient();cache.setQueryData(['git-sources'],{items:[item],recent:[],helper:{active:true,note:null}} as GitSourceList);
   return renderToStaticMarkup(createElement(QueryClientProvider,{client:cache},createElement(GitSourcesSettings)));
  };
  const status=(code:string,error:string)=>({ok:false,checkedAt:'2026-12-24T00:00:00Z',via:'ssh',error,code}),fix='호스트 키 확인·고정</button>';
  expect(card({problem:'호스트 키를 확인·고정하지 않았습니다',usable:false,ssh:{...ssh,hostKeyFingerprint:null}})).toContain(fix);
  const changed=card({status:status('ssh_host_key_mismatch','고정한 키와 다릅니다')});expect(changed).toContain(fix);expect(changed.split('고정한 키와 다릅니다')).toHaveLength(2);
  const other=card({status:status('ssh_failed','Permission denied')});expect(other).not.toContain(fix);expect(other).toContain('Permission denied');
 });
});

describe('Git 소스 로그인 in the terminal',()=>{
 const said=()=>{const out:string[]=[];return {out,io:{out:(line:string)=>{out.push(line);},err:(line:string)=>{out.push(line);}} as never};};
 it('asks nothing without a terminal and takes no token as an argument',async()=>{
  const {io,out}=said(),input={isTTY:false} as NodeJS.ReadStream;
  const ui=terminalUi(io,async()=>'',"모두 옵션으로 지정하세요",input);
  await expect(ui.choose({title:'x',items:[{label:'a'}]})).rejects.toThrow(/옵션/);await expect(ui.prompt({title:'x',body:[]})).rejects.toThrow(/옵션/);expect(out).toEqual([]);
  await expect(gitCommand(['login','github','--token','x'],{home:'/nonexistent-agentos-home',io})).rejects.toThrow(/--token-stdin/);
 });
 it('the TUI keeps the code on screen until the sign-in ends, and Esc cancels it',async()=>{
  const app=new App(new Map(),'chat',painter(false));
  const work=Promise.withResolvers<void>(),first=app.wait({title:'코드',body:['일회용 코드: WDJB-MJHT']},work.promise);
  expect(app.frame(80,20).lines.join('\n')).toContain('WDJB-MJHT');await app.handle({name:'enter'});expect(app.modalOpen).toBe(true);
  work.resolve();expect(await first).toBe(true);expect(app.modalOpen).toBe(false);
  const second=app.wait({title:'코드',body:[]},new Promise(()=>{}));await app.handle({name:'escape'});expect(await second).toBe(false);
 });
});
