import { isIP } from 'node:net';
import { z } from 'zod';
import { create } from '@bufbuild/protobuf';
import { SandboxPolicySchema, NetworkAccessPreset, NetworkEnforcementMode, type SandboxPolicy } from '@nvidia/openshell-sdk/raw';

const Binary = z.string().regex(/^\/(?:[A-Za-z0-9_.+@-]+\/)*[A-Za-z0-9_.+@-]+$/).refine(p => !p.split('/').includes('..'));
const Host = z.string().toLowerCase().regex(/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/).refine(host => !isIP(host) && !/(?:^|\.)(localhost|local|internal|test|invalid)$/.test(host), 'Public exact DNS hostname required');
const Endpoint = z.object({ host: Host, port: z.number().int().min(1).max(65535), protocol: z.literal('rest'), enforcement: z.literal(NetworkEnforcementMode.ENFORCE), access: z.union([z.literal(NetworkAccessPreset.READ_ONLY),z.literal(NetworkAccessPreset.READ_WRITE)]), allowedIps:z.array(z.never()).optional() }).strict();
const Rule = z.object({name:z.string().min(1),endpoints:z.array(Endpoint).min(1),binaries:z.array(z.object({path:Binary}).strict()).min(1)}).strict();
export const RuntimePolicy = z.object({
 version:z.literal(1),
 filesystem:z.object({includeWorkdir:z.literal(false),readOnly:z.array(z.string()),readWrite:z.tuple([z.literal('/sandbox/work'),z.literal('/tmp'),z.literal('/dev/null'),z.literal('/dev/ptmx'),z.literal('/dev/pts')])}).strict(),
 landlock:z.object({compatibility:z.literal('hard_requirement')}).strict(),
 process:z.object({runAsUser:z.literal('1000'),runAsGroup:z.literal('1000')}).strict(),
 networkPolicies:z.record(z.string().regex(/^[a-z][a-z0-9_]{0,63}$/),Rule),
 networkMiddlewares:z.object({}).strict().optional(),
}).strict();
const READ_ONLY = ['/bin','/usr','/lib','/lib64','/etc','/proc','/dev/urandom','/opt/agent-os','/sandbox/library'];
export function parseSandboxPolicy(input:Record<string,unknown>):SandboxPolicy {
 const policy=RuntimePolicy.parse(input);
 if(JSON.stringify(policy.filesystem.readOnly)!==JSON.stringify(READ_ONLY)) throw new Error('Sandbox read-only roots must match the static AgentOS policy');
 return create(SandboxPolicySchema,policy);
}
export interface NetworkAllowance {name:string;host:string;port?:number;binaries:string[];readOnly?:boolean}
export function buildSandboxPolicy(allowances:NetworkAllowance[]=[]):Record<string,unknown> {
 const networkPolicies=Object.fromEntries(allowances.map(rule=>[rule.name,{name:rule.name,endpoints:[{host:rule.host,port:rule.port??443,protocol:'rest',enforcement:NetworkEnforcementMode.ENFORCE,access:rule.readOnly?NetworkAccessPreset.READ_ONLY:NetworkAccessPreset.READ_WRITE}],binaries:rule.binaries.map(path=>({path}))}]));
 const policy={version:1,filesystem:{includeWorkdir:false,readOnly:READ_ONLY,readWrite:['/sandbox/work','/tmp','/dev/null','/dev/ptmx','/dev/pts']},landlock:{compatibility:'hard_requirement'},process:{runAsUser:'1000',runAsGroup:'1000'},networkPolicies};
 RuntimePolicy.parse(policy);
 return policy;
}
export const ModelBinaryPaths=z.array(Binary).min(1);
