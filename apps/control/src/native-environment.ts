import {execFile} from 'node:child_process';
import {access,mkdir,readFile} from 'node:fs/promises';
import {promisify} from 'node:util';
import {join} from 'node:path';
import type {NativeEnvironment} from '@agent-os/contracts/native-agent';

const run=promisify(execFile);
const containerCgroup=/(?:docker|kubepods|containerd|libpod|lxc|crio)/i;
const hypervisorVendor=/(?:vmware|virtualbox|kvm|qemu|xen|microsoft corporation|parallels|amazon ec2|google compute|bochs|openstack|apple virtualization)/i;

/** Everything detection reads, injectable so the decision table is testable without a real container or VM. */
export interface EnvironmentProbe {
 platform:NodeJS.Platform;
 env:Readonly<Record<string,string|undefined>>;
 exists(path:string):Promise<boolean>;
 read(path:string):Promise<string|undefined>;
 sysctl(name:string):Promise<string|undefined>;
}
export const systemProbe:EnvironmentProbe={
 platform:process.platform,
 env:process.env,
 exists:path=>access(path).then(()=>true,()=>false),
 read:path=>readFile(path,'utf8').catch(()=>undefined),
 sysctl:name=>run('/usr/sbin/sysctl',['-n',name]).then(result=>result.stdout.trim(),()=>undefined),
};

/**
 * Container beats VM beats bare metal. A host whose kind cannot be established is treated as a container,
 * the most restricted kind: the agent never gains reach from a failed probe.
 */
export async function detectEnvironmentKind(probe:EnvironmentProbe=systemProbe):Promise<{kind:NativeEnvironment['kind'];evidence:string[]}>{
 if(probe.platform==='linux'){
  const evidence:string[]=[];
  if(await probe.exists('/.dockerenv'))evidence.push('/.dockerenv');
  if(await probe.exists('/run/.containerenv'))evidence.push('/run/.containerenv');
  if(probe.env.KUBERNETES_SERVICE_HOST)evidence.push('KUBERNETES_SERVICE_HOST');
  if(probe.env.container)evidence.push('container='+probe.env.container.slice(0,40));
  const cgroup=await probe.read('/proc/1/cgroup');
  if(cgroup&&containerCgroup.test(cgroup))evidence.push('/proc/1/cgroup');
  if(evidence.length)return {kind:'container',evidence};
  const vendors=[];
  for(const file of ['sys_vendor','product_name','board_vendor']){const value=(await probe.read('/sys/class/dmi/id/'+file))?.trim();if(value&&hypervisorVendor.test(value))vendors.push(file+'='+value.slice(0,60));}
  const cpuinfo=await probe.read('/proc/cpuinfo');
  if(cpuinfo&&/^flags\s*:.*\bhypervisor\b/m.test(cpuinfo))vendors.push('/proc/cpuinfo hypervisor flag');
  if(vendors.length)return {kind:'vm',evidence:vendors};
  return {kind:'bare_metal',evidence:['no container or hypervisor marker']};
 }
 if(probe.platform==='darwin'){
  const virtual=await probe.sysctl('kern.hv_vmm_present');
  if(virtual==='1')return {kind:'vm',evidence:['kern.hv_vmm_present=1']};
  if(virtual==='0')return {kind:'bare_metal',evidence:['kern.hv_vmm_present=0']};
  return {kind:'container',evidence:['kern.hv_vmm_present unavailable; treated as restricted']};
 }
 return {kind:'container',evidence:['unsupported platform '+probe.platform+'; treated as restricted']};
}

/** Scope follows the environment: a VM or bare-metal machine is the agent's to manage unless the owner lowers it; a container never is. */
export function nativeEnvironment(detected:{kind:NativeEnvironment['kind'];evidence:string[]},workspaceRoot:string,restrictToWorkspace:boolean):NativeEnvironment{
 const hostWide=detected.kind!=='container';
 return {kind:detected.kind,evidence:detected.evidence,scope:hostWide&&!restrictToWorkspace?'host':'workspace',workspaceRoot,restrictedByOwner:hostWide&&restrictToWorkspace};
}

export async function ensureWorkspace(home:string){
 const root=join(home,'native-workspace');
 await mkdir(root,{recursive:true,mode:0o700});
 return root;
}
