import {fileURLToPath} from 'node:url';
import {describe,expect,it} from 'vitest';
import {discoverKubernetesContexts} from '../../apps/control/src/kubernetes-contexts.ts';

const executable=fileURLToPath(new URL('../fixtures/fake-kubectl.cjs',import.meta.url));
const fake=(scenario:string,timeoutMs=3000)=>discoverKubernetesContexts({executable,timeoutMs,env:{PATH:process.env.PATH,FAKE_KUBECTL_CASE:scenario,KUBECONFIG:'/nonexistent/fake-only'}});

describe('Kubernetes context discovery (fixture only)',()=>{
 it('lists names, including k3s contexts, without reading configuration details',async()=>{
  expect(await fake('contexts')).toEqual({state:'ready',contexts:['local-k3s','remote cluster']});
 });
 it('distinguishes an empty configuration from a missing executable',async()=>{
  expect(await fake('empty')).toEqual({state:'ready',contexts:[]});
  expect(await discoverKubernetesContexts({executable:'/nonexistent/kubectl-fixture'})).toEqual({state:'missing',contexts:[]});
 });
 it.each(['failure','invalid','many','large'])('fails closed and never returns diagnostics for %s',async scenario=>{
  expect(await fake(scenario)).toEqual({state:'error',contexts:[]});
 });
 it('terminates a stalled fixture',async()=>{
  expect(await fake('slow',100)).toEqual({state:'error',contexts:[]});
 });
});
