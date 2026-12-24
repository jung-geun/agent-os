import {mkdir,mkdtemp,readFile,realpath,rm,symlink,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import Fastify from 'fastify';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import {KubeLogText,KubeSnapshot} from '@agent-os/contracts/kubernetes';
import {agentRoutePolicy} from '../../apps/control/src/agent-route-policy.ts';
import {registerKubernetesRoutes} from '../../apps/control/src/kubernetes-routes.ts';
import {kubernetesTool} from '../../apps/control/src/kubernetes-tool.ts';
import {KubernetesService} from '../../apps/control/src/kubernetes.ts';
import {kubeconfigPaths} from '../../apps/control/src/kubernetes-contexts.ts';
import {execSandboxProfile,resolveNativePath} from '../../apps/control/src/native-agent-tools.ts';
import {isSecretPath,namesSecretPath} from '../../apps/control/src/run-taint.ts';
import {allowTool} from '../../apps/control/src/run-policy.ts';
import type {NativeRunContext} from '../../apps/control/src/native-requester.ts';
import {parseCli} from '../../scripts/agentos-cli/args.ts';

const executable=fileURLToPath(new URL('../fixtures/fake-kubectl.cjs',import.meta.url));
let dir:string;
beforeEach(async()=>{dir=await mkdtemp(join(tmpdir(),'kube-'));await writeFile(join(dir,'version'),'7');});
afterEach(async()=>{await rm(dir,{recursive:true,force:true});});
const service=(env:NodeJS.ProcessEnv={})=>new KubernetesService({executable,timeoutMs:5000,env:{PATH:process.env.PATH,FAKE_KUBECTL_CASE:'cluster',FAKE_KUBECTL_LOG:join(dir,'log'),FAKE_KUBECTL_VERSION_FILE:join(dir,'version'),KUBECONFIG:'/nonexistent/fake-only',...env}});
const calls=async()=>(await readFile(join(dir,'log'),'utf8')).trim().split('\n').map(line=>JSON.parse(line) as {args:string[];stdin:string});
const scope={context:'local-k3s',namespace:'default'};
const restart={...scope,action:'restart',kind:'deployment',name:'web'} as const;

describe('Kubernetes service (fake kubectl only)',()=>{
 it('projects a bounded snapshot with explicit context and timeout on every command',async()=>{
  const data=KubeSnapshot.parse(await service().snapshot(scope));
  expect(data.nodes.items).toEqual([{name:'node-a',status:'Ready'}]);
  expect(data.workloads.items).toEqual(expect.arrayContaining([
   {name:'web',kind:'deployment',status:'Ready',desired:2,ready:2},
   {name:'web-1',kind:'pod',status:'CrashLoopBackOff',desired:null,ready:null},
   {name:'web-2',kind:'pod',status:'Running',desired:null,ready:null},
  ]));
  expect(data.nodeUsage.items).toEqual([{name:'node-a',cpuMillicores:250,memoryBytes:512*1024**2}]);
  expect(data.podUsage.items).toEqual([{name:'web-1',cpuMillicores:5,memoryBytes:20*1024**2}]);
  expect(data.events.items[1]).toEqual({name:'web-1.def',type:'Normal',reason:'Other',count:1,time:''});
  expect(JSON.stringify(data)).not.toContain('hunter2');
  for(const call of await calls())expect(call.args.slice(0,2)).toEqual(['--context=local-k3s','--request-timeout=5s']);
 });
 it('keeps working without metrics-server and exports only owner observations',async()=>{
  const none=service({FAKE_KUBECTL_METRICS:'none'});
  expect((await none.snapshot(scope,{observe:true})).nodeUsage.state).toBe('unavailable');
  expect(await none.metrics()).toEqual([]);
  const kube=service();await kube.snapshot(scope);expect(await kube.metrics()).toEqual([]);
  await kube.snapshot(scope,{observe:true});
  expect((await kube.metrics()).map(family=>family.name)).toEqual(['agentos_kubernetes_node_cpu_cores','agentos_kubernetes_node_memory_bytes']);
 });
 it('refuses unknown contexts, option-like names and Secret targets',async()=>{
  const kube=service();
  await expect(kube.snapshot({context:'other'})).rejects.toMatchObject({code:'not_found'});
  await expect(kube.logs({...scope,pod:'--all'})).rejects.toMatchObject({code:'invalid_input'});
  await expect(kube.propose({...restart,action:'delete',kind:'secret'},'owner')).rejects.toMatchObject({code:'invalid_input'});
 });
 it('masks credential-shaped log text',async()=>{
  const logs=KubeLogText.parse(await service().logs({...scope,pod:'web-1'}));
  expect(logs.text).toContain('started');
  for(const value of ['hunter2','abc.def','QWxhZGRp'])expect(logs.text).not.toContain(value);
 });
 it('applies a proposal once, only with the typed name, pinned to uid and version',async()=>{
  const kube=service(),proposal=await kube.propose(restart,'agent');
  expect((await calls()).some(call=>call.args.includes('patch'))).toBe(false);
  await expect(kube.apply({id:proposal.id,confirmName:'nope'})).rejects.toMatchObject({code:'kubernetes_target_changed'});
  await expect(kube.apply({id:proposal.id,confirmName:'web'})).resolves.toEqual({applied:true});
  await expect(kube.apply({id:proposal.id,confirmName:'web'})).rejects.toMatchObject({code:'kubernetes_target_changed'});
  const patch=(await calls()).find(call=>call.args.includes('patch'))!;
  expect(JSON.parse(patch.args[patch.args.indexOf('-p')+1]!).metadata).toEqual({uid:'uid-1',resourceVersion:'7'});
 });
 it('deletes with preconditions and refuses a target that changed',async()=>{
  const kube=service(),gone=await kube.propose({...scope,action:'delete',kind:'pod',name:'web-1'},'owner');
  await kube.apply({id:gone.id,confirmName:'web-1'});
  const call=(await calls()).find(item=>item.args.includes('delete'))!;
  expect(call.args).toContain('--raw=/api/v1/namespaces/default/pods/web-1');
  expect(JSON.parse(call.stdin).preconditions).toEqual({uid:'uid-1',resourceVersion:'7'});
  const stale=await kube.propose(restart,'owner');await writeFile(join(dir,'version'),'8');
  await expect(kube.apply({id:stale.id,confirmName:'web'})).rejects.toMatchObject({code:'kubernetes_target_changed'});
 });
 it('reports an uncertain write without diagnostics',async()=>{
  const kube=service({FAKE_KUBECTL_WRITE:'fail'}),proposal=await kube.propose(restart,'owner');
  const error=await kube.apply({id:proposal.id,confirmName:'web'}).catch((caught:unknown)=>caught as Error&{code:string});
  expect(error).toMatchObject({code:'kubernetes_write_uncertain'});
  expect(String((error as Error).message)).not.toContain('sensitive');
 });
});

const run=(role:'owner'|'manager'|'member')=>({runRole:()=>role}) as unknown as NativeRunContext;
describe('Kubernetes access rules',()=>{
 it('lets an owner run propose but never apply, and refuses everyone else',async()=>{
  const kube=service(),tool=kubernetesTool(kube,run('owner'));
  const result=await tool.execute('1',{action:'propose',context:'local-k3s',namespace:'default',change:'scale',kind:'deployment',name:'web',replicas:0},undefined);
  expect(JSON.stringify(result)).toContain('\\"applied\\":false');
  expect(kube.listProposals()).toHaveLength(1);
  expect((await calls()).some(call=>call.args.includes('patch'))).toBe(false);
  await expect(tool.execute('2',{action:'apply'},undefined)).rejects.toThrow();
  await expect(tool.execute('3',{action:'logs'},undefined)).rejects.toThrow();
  for(const role of ['manager','member'] as const){
   await expect(kubernetesTool(kube,run(role)).execute('4',{action:'contexts'},undefined)).rejects.toMatchObject({code:'forbidden'});
   expect(allowTool({tools:{}} as never,role,'kubernetes').allow).toBe(false);
  }
 });
 it('denies both route families to agents and serves the owner console',async()=>{
  for(const base of ['/api/kubernetes','/api/cli/kubernetes']){
   for(const path of ['/contexts','/status','/logs','/proposals'])expect(agentRoutePolicy('GET',base+path)).toBe('deny');
   for(const path of ['/proposals','/apply'])expect(agentRoutePolicy('POST',base+path)).toBe('deny');
  }
  const app=Fastify();
  const owner={kind:'owner',id:'owner',permissions:['*'],prefixes:[]};
  registerKubernetesRoutes(app,{kubernetes:service(),auth:{ownerPrincipal:async()=>owner,requireOwnerMutation:async()=>owner} as never});
  const response=await app.inject({method:'GET',url:'/api/kubernetes/contexts'});
  expect(response.json()).toEqual({state:'ready',contexts:['local-k3s']});
  expect(response.headers['cache-control']).toBe('no-store');
  await app.close();
 });
});

describe('agentos kube arguments',()=>{
 it('parses reads and changes and requires an explicit context',()=>{
  expect(parseCli(['kube']).command).toMatchObject({kind:'kube',action:'contexts'});
  expect(parseCli(['kube','scale','deployment','web','3','--context','c','--namespace','n']).command).toMatchObject({action:'change',change:{action:'scale',kind:'deployment',name:'web',replicas:3}});
  for(const argv of [['kube','status'],['kube','delete','pod','x','--context','c'],['kube','confirm'],['status','--context','c']])expect(()=>parseCli(argv)).toThrow();
 });
});

describe('kubeconfig stays out of the agent file tools and sandbox',()=>{
 it('protects ~/.kube, KUBECONFIG files and symlink targets',async()=>{
  const home=await realpath(dir),kube=join(home,'.kube'),linked=join(home,'dotfiles'),extra=join(home,'lab.yaml');
  await mkdir(kube);await mkdir(linked);
  await writeFile(join(linked,'config'),'fake');await writeFile(extra,'fake');await writeFile(join(home,'note.txt'),'fake');
  await symlink(join(linked,'config'),join(kube,'config'));await symlink(home,join(kube,'loop'));
  const paths=kubeconfigPaths({KUBECONFIG:extra+':'+join(home,'absent')},home);
  expect(paths).toEqual(expect.arrayContaining([kube,join(linked,'config'),extra]));
  expect(paths).not.toContain(home);
  const context={scope:'host' as const,root:home,protectedRoots:paths};
  for(const path of [join(kube,'config'),join(linked,'config'),extra,join(kube,'new')])await expect(resolveNativePath(context,path)).rejects.toMatchObject({code:'forbidden'});
  await expect(resolveNativePath(context,join(home,'note.txt'))).resolves.toBe(join(home,'note.txt'));
  const profile=execSandboxProfile('host',home,paths);
  for(const path of paths)expect(profile).toContain('(deny file-read* file-write* (subpath '+JSON.stringify(path)+'))');
 });
 it('adds nothing when there is no kubeconfig',()=>{
  expect(kubeconfigPaths({},join(dir,'absent')).filter(path=>path.startsWith(dir))).toEqual([]);
 });
 it('counts cluster credential files as secret paths',()=>{
  for(const path of ['~/.kube/config','/etc/rancher/k3s/k3s.yaml','/etc/rancher/rke2/rke2.yaml','/etc/kubernetes/admin.conf','lab.kubeconfig'])expect(isSecretPath(path),path).toBe(true);
  for(const input of [{command:'kubectl get pods'},{path:'docs/kubernetes.md'},{path:'deploy/admin.conf'}])expect(namesSecretPath(input),JSON.stringify(input)).toBe(false);
 });
});
