import {chmod,mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {describe,expect,it,vi} from 'vitest';
import {RunnerBaseSetupNative} from '../../apps/control/src/vz-base-setup.ts';

const caps=(extra:string)=>`#!/bin/sh\nif [ "$1" = capabilities ]; then echo '{"supported":true${extra},"maxSlots":2,"minCPUCount":2,"maxCPUCount":8,"minMemoryBytes":4294967296,"maxMemoryBytes":17179869184}'; exit 0; fi\necho '{"url":"https://updates.cdn-apple.com/x.ipsw","buildVersion":"26B123","minimumMemoryBytes":4294967296,"minimumCPUCount":2}'\n`;
async function native(script:string){
 const dir=await mkdtemp(join(tmpdir(),'vz-runner-compat-')),runnerPath=join(dir,'runner');
 await writeFile(runnerPath,script);await chmod(runnerPath,0o700);
 return {dir,native:new RunnerBaseSetupNative({runnerPath,admission:async()=>({admitted:true} as never),freeDisk:async()=>0,validate:async()=>({} as never),remove:async()=>{},guestCommand:()=>''})};
}
describe('base setup runner compatibility',()=>{
 it('refuses a runner that predates --provision-fd before downloading anything',async()=>{
  const h=await native(caps(''));
  try{await expect(h.native.latest(AbortSignal.timeout(10000))).rejects.toThrow(/provision-fd|vz:build/);}finally{await rm(h.dir,{recursive:true,force:true});}
 });
 it('refuses a runner without the VZ host-key attestation capability before downloading',async()=>{
  const h=await native(caps(',"provisionFd":true'));
  try{await expect(h.native.latest(AbortSignal.timeout(10000))).rejects.toThrow(/attestation|vz:build/);}finally{await rm(h.dir,{recursive:true,force:true});}
 });
 it('accepts a runner that advertises descriptor provisioning and host-key attestation',async()=>{
  const h=await native(caps(',"provisionFd":true,"hostKeyAttestation":true'));
  vi.stubGlobal('fetch',vi.fn(async()=>new Response(null,{status:200,headers:{'content-length':'42'}})));
  try{await expect(h.native.latest(AbortSignal.timeout(10000))).resolves.toMatchObject({buildVersion:'26B123',bytes:42});}finally{vi.unstubAllGlobals();await rm(h.dir,{recursive:true,force:true});}
 });
});
