import {describe,expect,it} from 'vitest';
import {detectEnvironmentKind,nativeEnvironment,type EnvironmentProbe} from '../../apps/control/src/native-environment.ts';

/** A probe with only the listed files, env and sysctl values: no real container, VM or host is consulted. */
const probe=(platform:NodeJS.Platform,facts:{files?:Record<string,string>;env?:Record<string,string>;sysctl?:Record<string,string>}={}):EnvironmentProbe=>({
 platform,env:facts.env??{},
 exists:async path=>facts.files?.[path]!==undefined,
 read:async path=>facts.files?.[path],
 sysctl:async name=>facts.sysctl?.[name],
});

describe('deployment environment decides how far the native agent may reach',()=>{
 it('detects a Linux container before a VM, and each marker on its own',async()=>{
  expect((await detectEnvironmentKind(probe('linux',{files:{'/.dockerenv':''}}))).kind).toBe('container');
  expect((await detectEnvironmentKind(probe('linux',{files:{'/proc/1/cgroup':'0::/kubepods/besteffort/pod1'}}))).kind).toBe('container');
  expect((await detectEnvironmentKind(probe('linux',{env:{KUBERNETES_SERVICE_HOST:'10.0.0.1'}}))).kind).toBe('container');
  // A container on a virtual machine is still a container: the narrower boundary wins.
  expect((await detectEnvironmentKind(probe('linux',{files:{'/.dockerenv':'','/sys/class/dmi/id/sys_vendor':'QEMU'}}))).kind).toBe('container');
 });
 it('detects a Linux VM from the hypervisor vendor or CPU flag, otherwise bare metal',async()=>{
  expect((await detectEnvironmentKind(probe('linux',{files:{'/sys/class/dmi/id/sys_vendor':'QEMU\n'}}))).kind).toBe('vm');
  expect((await detectEnvironmentKind(probe('linux',{files:{'/proc/cpuinfo':'processor : 0\nflags\t\t: fpu vme hypervisor lm\n'}}))).kind).toBe('vm');
  const metal=await detectEnvironmentKind(probe('linux',{files:{'/sys/class/dmi/id/sys_vendor':'Dell Inc.','/proc/cpuinfo':'flags : fpu vme lm\n'}}));
  expect(metal.kind).toBe('bare_metal');
 });
 it('reads kern.hv_vmm_present on macOS',async()=>{
  expect((await detectEnvironmentKind(probe('darwin',{sysctl:{'kern.hv_vmm_present':'0'}}))).kind).toBe('bare_metal');
  expect((await detectEnvironmentKind(probe('darwin',{sysctl:{'kern.hv_vmm_present':'1'}}))).kind).toBe('vm');
 });
 it('never grants reach from a failed or unknown probe',async()=>{
  expect((await detectEnvironmentKind(probe('darwin'))).kind).toBe('container');
  expect((await detectEnvironmentKind(probe('win32'))).kind).toBe('container');
 });
 it('is host-wide only on a VM or bare metal, and the owner can only lower it',()=>{
  const root='/work';
  expect(nativeEnvironment({kind:'bare_metal',evidence:[]},root,false)).toMatchObject({scope:'host',restrictedByOwner:false});
  expect(nativeEnvironment({kind:'vm',evidence:[]},root,false).scope).toBe('host');
  expect(nativeEnvironment({kind:'vm',evidence:[]},root,true)).toMatchObject({scope:'workspace',restrictedByOwner:true});
  // A container stays in its workspace whatever the owner flag says; the flag is not a way to widen it.
  expect(nativeEnvironment({kind:'container',evidence:[]},root,false)).toMatchObject({scope:'workspace',restrictedByOwner:false});
  expect(nativeEnvironment({kind:'container',evidence:[]},root,true)).toMatchObject({scope:'workspace',restrictedByOwner:false});
 });
});
