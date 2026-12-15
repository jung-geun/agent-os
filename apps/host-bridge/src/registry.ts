import {z} from 'zod';
import {lstat,realpath,readFile} from 'node:fs/promises';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {isAbsolute,relative,resolve} from 'node:path';
import {AppError} from '@agent-os/contracts';
import {payloadHash,sha256} from '@agent-os/contracts/security';
import {SshExecInput,SshHostConfiguration} from '@agent-os/contracts/remote-hosts';

const Identifier=z.string().regex(/^[a-zA-Z0-9_-]{1,100}$/);
const Origin=z.string().transform(value=>{const u=new URL(value);if(!['http:','https:'].includes(u.protocol)||u.username||u.password||u.origin!==value)throw new AppError('invalid_input','Expected an exact HTTP origin');return u.origin;});
export const ResourceInput=z.discriminatedUnion('kind',[
 z.object({kind:z.literal('xcode'),root:z.string(),projectPath:z.string(),builds:z.array(z.object({id:Identifier,scheme:z.string().min(1).max(200),destination:z.string().min(1).max(500),configuration:z.string().min(1).max(100)}).strict()).min(1).max(50)}).strict(),
 z.object({kind:z.literal('applescript'),root:z.string(),scriptPath:z.string(),scriptHash:z.string().regex(/^[a-f0-9]{64}$/),arguments:z.array(z.object({name:Identifier,type:z.enum(['string','number','boolean']),enum:z.array(z.union([z.string(),z.number(),z.boolean()])).optional(),maxLength:z.number().int().positive().max(10000).optional()}).strict()).max(30)}).strict(),
 z.object({kind:z.literal('browser'),endpoint:z.string().url(),origins:z.array(Origin).min(1).max(30),connectionMode:z.enum(['owner-attached','qa-profile'])}).strict(),
 SshHostConfiguration
]);
export type ResourceConfiguration=z.infer<typeof ResourceInput>;
const xcode=z.object({project_id:z.uuid(),build_config_id:Identifier}).strict();
const target=z.object({browser_id:z.uuid(),target_id:z.string().min(1).max(200)}).strict();
export const InputSchemas={xcode_build:xcode,xcode_test:xcode,applescript_run:z.object({workflow_id:z.uuid(),args:z.record(z.string(),z.union([z.string().max(10000),z.number().finite(),z.boolean()]))}).strict(),browser_navigate:target.extend({url:z.string().url().max(10000)}).strict(),browser_snapshot:target,browser_click:target.extend({selector:z.string().min(1).max(2000)}).strict(),browser_fill:target.extend({selector:z.string().min(1).max(2000),text:z.string().max(100000)}).strict(),ssh_exec:SshExecInput};
export type ToolId=keyof typeof InputSchemas;
export const ToolIdSchema=z.enum(['xcode_build','xcode_test','applescript_run','browser_navigate','browser_snapshot','browser_click','browser_fill','ssh_exec']);
let bridgeBinary=fileURLToPath(new URL('../../../.build/host-bridge/host-bridge',import.meta.url)),cachedHash:{path:string;hash:string}|undefined;
/** Test seam: point the registry at another executable. Production always uses `.build/host-bridge/host-bridge`. */
export function configureBridgeBinary(path:string){bridgeBinary=path;cachedHash=undefined;}
/** The bridge is a shipped binary and its identity is the SHA-256 of that file. Read on first use; a missing binary fails closed. */
export function bridgeImplementationHash():string{
 if(cachedHash?.path===bridgeBinary)return cachedHash.hash;
 let bytes:Buffer;try{bytes=readFileSync(bridgeBinary);}catch{throw new AppError('runtime_unavailable','Host bridge executable is missing; build it with pnpm host-bridge:build and ship it with the release',503);}
 cachedHash={path:bridgeBinary,hash:sha256(bytes)};return cachedHash.hash;
}
export const Tools=Object.entries(InputSchemas).map(([id,schema])=>{
 const base={id:id as ToolId,inputSchema:z.toJSONSchema(schema),resourceKind:id.startsWith('xcode_')?'xcode':id==='applescript_run'?'applescript':id==='ssh_exec'?'ssh':'browser',requiredGrant:'host:invoke',timeoutMs:id.startsWith('xcode_')?1800000:id==='ssh_exec'?135000:30000,maxOutputBytes:1024*1024,adapter:id};
 let derived:{version:string;implementationHash:string;contentHash:string}|undefined;
 const resolveIdentity=()=>{const implementationHash=bridgeImplementationHash();if(derived?.implementationHash!==implementationHash){const version='1-'+implementationHash.slice(0,16);derived={version,implementationHash,contentHash:payloadHash({...base,version,implementationHash})};}return derived;};
 return {...base,get version(){return resolveIdentity().version;},get implementationHash(){return resolveIdentity().implementationHash;},get contentHash(){return resolveIdentity().contentHash;}};
});
export function parseInput(toolId:ToolId,input:unknown):Record<string,unknown>{return InputSchemas[toolId].parse(input) as Record<string,unknown>;}
export function resourceId(input:Record<string,unknown>):string{return String(input.project_id??input.workflow_id??input.browser_id);}
export function httpOrigin(value:string):string{const u=new URL(value);if(!['http:','https:'].includes(u.protocol)||u.username||u.password)throw new AppError('forbidden','Only credential-free HTTP(S) browser URLs are supported',403);return u.origin;}
export async function fixedPath(root:string,path:string):Promise<string>{if(!isAbsolute(root)||!isAbsolute(path))throw new AppError('invalid_input','Host roots and paths must be absolute');const actualRoot=await realpath(root),actual=await realpath(path);if(actualRoot!==resolve(root)||actual!==resolve(path)||relative(actualRoot,actual).split('/').includes('..')||isAbsolute(relative(actualRoot,actual)))throw new AppError('forbidden','Symlink or path outside registered root',403);let cursor=resolve(path);while(cursor!==actualRoot){if((await lstat(cursor)).isSymbolicLink())throw new AppError('forbidden','Symlinks are not accepted in registered paths',403);const parent=resolve(cursor,'..');if(parent===cursor)throw new AppError('forbidden','Path outside root',403);cursor=parent;}return actual;}
export async function validateResource(value:unknown):Promise<ResourceConfiguration>{const config=ResourceInput.parse(value);if(config.kind==='ssh')return config;if(config.kind==='browser'){const u=new URL(config.endpoint);if(!['http:','https:'].includes(u.protocol)||u.username||u.password||u.search||u.hash||!['127.0.0.1','localhost','[::1]'].includes(u.hostname))throw new AppError('invalid_input','CDP endpoint must be an explicitly registered loopback HTTP endpoint');}else{const path=await fixedPath(config.root,config.kind==='xcode'?config.projectPath:config.scriptPath);if(config.kind==='xcode'&&!/\.(xcodeproj|xcworkspace)$/.test(path))throw new AppError('invalid_input','Register an xcodeproj or xcworkspace');if(config.kind==='applescript'&&(!(await lstat(path)).isFile()||sha256(await readFile(path))!==config.scriptHash))throw new AppError('revision_conflict','Registered AppleScript bytes differ from scriptHash',409);}return config;}
export function workflowArgs(config:Extract<ResourceConfiguration,{kind:'applescript'}>,input:Record<string,unknown>):string[]{const args=input.args as Record<string,unknown>;if(Object.keys(args).length!==config.arguments.length||Object.keys(args).some(key=>!config.arguments.some(arg=>arg.name===key)))throw new AppError('invalid_input','Workflow argument names must match the fixed schema');return config.arguments.map(arg=>{const value=args[arg.name];if(typeof value!==arg.type||arg.enum&&!arg.enum.includes(value as string|number|boolean)||typeof value==='string'&&value.length>(arg.maxLength??10000))throw new AppError('invalid_input','Workflow argument violates schema: '+arg.name);return String(value);});}
export function risk(toolId:string):string{return toolId.startsWith('xcode_')?'macOS 사용자 권한으로 프로젝트 build scripts와 native code를 실행합니다. 프로젝트 코드를 신뢰해야 합니다. Linux sandbox 격리가 적용되지 않습니다.':toolId==='applescript_run'?'등록된 AppleScript가 macOS 앱과 파일을 변경할 수 있습니다. TCC/Automation 승인이 필요할 수 있습니다.':toolId==='ssh_exec'?'호스트 사용자의 SSH 키(ssh-agent)로 원격 서버에 접속해 표시된 명령을 그 서버 계정 권한으로 실행합니다. 원격 파일·서비스·데이터 변경은 되돌릴 수 없고 AgentOS 격리가 적용되지 않습니다. 별칭과 명령 인자를 정확히 확인하세요. 범위 자동 승인은 제공하지 않습니다.':'소유자가 연결한 실제 브라우저의 페이지·계정에 효과가 발생할 수 있습니다. 클릭·입력과 페이지 코드의 외부 효과는 rollback되지 않습니다.';}
