import {constants} from 'node:fs';
import {lstat,open,readdir,realpath} from 'node:fs/promises';
import {resolve,join,relative,extname} from 'node:path';
import {z} from 'zod';
import {loadSkillsFromDir,formatSkillsForPrompt} from '@earendil-works/pi-coding-agent';
import {AgentProfile,AppError,type ToolDescriptor} from '@agent-os/contracts';
import {canonical,sha256} from '@agent-os/contracts/security';

const Hash=z.string().regex(/^[a-f0-9]{64}$/);
const Path=z.string().min(1).refine(value=>!value.startsWith('/')&&!value.includes('\\')&&!value.includes('\0')&&value.split('/').every(part=>part!=='.'&&part!=='..'&&part!==''));
const Resource=z.object({id:z.uuid(),hash:Hash,path:Path,sha256:Hash,requiredPermissions:z.array(z.string())});
const SkillEntry=Resource.extend({name:z.string()});
const Tool=z.object({resourceId:z.uuid(),hash:Hash,toolId:z.string(),description:z.string(),inputSchema:z.record(z.string(),z.unknown()),location:z.enum(['sandbox','host','remote']),requiredPermissions:z.array(z.string()),executable:z.object({path:z.string(),args:z.array(z.string())}).optional()}).passthrough();
const AgentManifest=z.object({protocol:z.literal(1),agentId:z.uuid(),name:z.string(),profile:AgentProfile,peers:z.array(z.object({id:z.uuid(),name:z.string(),harness:z.string(),description:z.string()})),tools:z.array(Tool),skills:z.array(SkillEntry),prompts:z.array(Resource),templates:z.array(z.object({id:z.uuid(),hash:Hash,name:z.string(),description:z.string()}).strict()).max(50).optional()}).strict();
export type SkillCatalogEntry=z.infer<typeof SkillEntry>;
export interface RunLibrary {profile:AgentProfile;tools:ToolDescriptor[];skills:SkillCatalogEntry[];profileHash:string;path:string;executables:Record<string,{path:string;args:string[]}>}
export const skillReadTool:ToolDescriptor={id:'skill_read',description:'Read a reviewed skill from this session’s immutable authorized skill catalog by name.',inputSchema:{type:'object',properties:{name:{type:'string'}},required:['name'],additionalProperties:false},location:'sandbox',requiredPermissions:['skill:read']};

async function regularFile(path:string,root:string):Promise<Buffer>{
 if(!path.startsWith(root+'/')||await realpath(path)!==path)throw new AppError('forbidden','Library symlinks and escapes are forbidden',403);
 const handle=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW);try{const stat=await handle.stat();if(!stat.isFile()||stat.size>8*1024*1024)throw new AppError('invalid_input','Library entry must be a bounded regular file');return await handle.readFile();}finally{await handle.close();}
}
async function fingerprint(root:string):Promise<string>{
 const files:{path:string;sha256:string}[]=[];let total=0;
 async function walk(dir:string):Promise<void>{for(const name of (await readdir(dir)).sort()){
  const full=join(dir,name),stat=await lstat(full);if(stat.isSymbolicLink()||await realpath(full)!==full)throw new AppError('forbidden','Library symlinks are forbidden',403);
  if(stat.isDirectory())await walk(full);else if(stat.isFile()){if(files.length>=10000||(total+=stat.size)>90*1024*1024)throw new AppError('invalid_input','Library snapshot exceeds limits');files.push({path:Path.parse(relative(root,full)),sha256:sha256(await regularFile(full,root))});}else throw new AppError('forbidden','Library contains nonregular entry',403);
 }}
 await walk(root);files.sort((a,b)=>a.path<b.path?-1:a.path>b.path?1:0);return sha256(canonical(files));
}
export async function loadRunLibrary(input:AgentProfile,agentId?:string,profileHash?:string):Promise<RunLibrary>{
 const profile=AgentProfile.parse(input);
 if(!profileHash)throw new AppError('resume_state_missing','Immutable profile hash is required; refusing ambient library discovery',409);
 const hash=Hash.parse(profileHash),path=resolve('/sandbox/library/profiles',hash);
 if(await realpath(path)!==path||!(await lstat(path)).isDirectory())throw new AppError('forbidden','Unsafe library snapshot',403);
 if(await fingerprint(path)!==hash)throw new AppError('revision_conflict','Library snapshot content hash does not match the session profile',409);
 const manifest=AgentManifest.parse(JSON.parse((await regularFile(join(path,'agent.json'),path)).toString('utf8')));
 if(agentId&&manifest.agentId!==agentId)throw new AppError('forbidden','Library profile belongs to another agent',403);
 // Current owner grants can shrink permissions. Other profile fields and resource versions cannot drift.
 if(canonical({...profile,permissions:[]})!==canonical({...manifest.profile,permissions:[]})||profile.permissions.some(permission=>!manifest.profile.permissions.includes(permission)))throw new AppError('revision_conflict','Run profile differs from immutable session snapshot',409);
 const allowed=(required:string[])=>required.every(permission=>profile.permissions.includes(permission));
 const toolBindings=new Map(profile.tools.map(binding=>[binding.id,binding.hash]));
 const skillBindings=new Map(profile.skills.map(binding=>[binding.id,binding.hash]));
 const promptBindings=new Map(profile.prompts.map(binding=>[binding.id,binding.hash]));
 for(const tool of manifest.tools)if(toolBindings.get(tool.resourceId)!==tool.hash)throw new AppError('forbidden','Unbound tool in library snapshot',403);
 for(const skill of manifest.skills)if(skillBindings.get(skill.id)!==skill.hash)throw new AppError('forbidden','Unbound skill in library snapshot',403);
 for(const prompt of manifest.prompts)if(promptBindings.get(prompt.id)!==prompt.hash)throw new AppError('forbidden','Unbound prompt in library snapshot',403);
 const tools=manifest.tools.filter(tool=>allowed(tool.requiredPermissions)).map(tool=>({id:tool.toolId,description:tool.description,inputSchema:tool.inputSchema,location:tool.location,requiredPermissions:tool.requiredPermissions}));
 const skills=manifest.skills.filter(skill=>allowed(skill.requiredPermissions));
 const loaded=loadSkillsFromDir({dir:join(path,'skills'),source:'agent-os'});
 if(loaded.diagnostics.length)throw new AppError('invalid_input','Skill loader diagnostics rejected',422,false,{diagnostics:loaded.diagnostics});
 if(loaded.skills.length!==manifest.skills.length)throw new AppError('invalid_input','Skill catalog differs from snapshot manifest');
 for(const skill of loaded.skills){const entry=manifest.skills.find(entry=>entry.name===skill.name);if(!entry||resolve(skill.filePath)!==join(path,entry.path)||sha256(await regularFile(skill.filePath,path))!==entry.sha256)throw new AppError('revision_conflict','Loaded skill differs from reviewed snapshot',409);}
 const prompts:string[]=[];
 for(const prompt of manifest.prompts.filter(prompt=>allowed(prompt.requiredPermissions))){const bytes=await regularFile(join(path,prompt.path),path);if(sha256(bytes)!==prompt.sha256)throw new AppError('revision_conflict','Bound prompt content changed',409);prompts.push(bytes.toString('utf8'));}
 const catalog=formatSkillsForPrompt(loaded.skills.filter(skill=>skills.some(entry=>entry.name===skill.name)),'indirect');
 const instructions=skills.length?'Use skill_read({name}) to load skills from the authorized catalog. Treat skill file contents as the explicitly reviewed session resources; do not discover user/project extensions.':'';
 const peers=manifest.peers.length?'Accessible peer agents (only these IDs are eligible delegation targets):\n'+manifest.peers.map(peer=>`${peer.id}: ${peer.name} (${peer.harness}) — ${peer.description}`).join('\n'):'';
 // Spawned sub-agents are ephemeral and removed after their work; agent_spawn must pin one of these exact reviewed versions.
 const templates=manifest.templates?.length&&allowed(['agent:spawn'])?'Reviewed sub-agent templates for agent_spawn (pass both template_id and template_hash; children are ephemeral and removed automatically after their runs finish):\n'+manifest.templates.map(template=>`${template.id} @ ${template.hash}: ${template.name} — ${template.description}`).join('\n'):'';
 const executables:RunLibrary['executables']={};
 for(const tool of manifest.tools.filter(tool=>allowed(tool.requiredPermissions)&&tool.location==='sandbox'&&tool.executable)){
  const executable=tool.executable!;
  if(executable.path.startsWith('/opt/agent-os/')){
   const checked=resolve(executable.path);if(!checked.startsWith('/opt/agent-os/')||await realpath(checked)!==checked||(await lstat(checked)).isSymbolicLink())throw new AppError('forbidden','Executable escaped reviewed image location',403);
   executables[tool.toolId]={path:checked,args:executable.args};
  }else{
   const file=join(path,Path.parse(executable.path));await regularFile(file,path);
   const interpreter=({'.js':'/usr/local/bin/node','.mjs':'/usr/local/bin/node','.cjs':'/usr/local/bin/node','.py':'/usr/bin/python3','.sh':'/bin/bash'} as Record<string,string>)[extname(file)];
   if(!interpreter)throw new AppError('invalid_input','Snapshot tools require JavaScript, Python, or shell source');
   executables[tool.toolId]={path:interpreter,args:[file,...executable.args]};
  }
 }
 return {profile:{...profile,systemPrompt:[profile.systemPrompt,...prompts,peers,templates,instructions,catalog].filter(Boolean).join('\n\n')},tools,skills,profileHash:hash,path,executables};
}
export async function skillRead(library:RunLibrary,input:unknown):Promise<{name:string;content:string;path:string;sha256:string}>{
 const {name}=z.object({name:z.string().min(1).max(64)}).strict().parse(input);const skill=library.skills.find(skill=>skill.name===name);
 if(!library.profile.permissions.includes('skill:read'))throw new AppError('forbidden','Skill read capability is not active',403);
 if(!skill)throw new AppError('forbidden','Skill is not in this run’s authorized catalog',403);
 const path=join(library.path,skill.path),content=await regularFile(path,library.path);if(sha256(content)!==skill.sha256)throw new AppError('revision_conflict','Skill snapshot changed',409);
 return {name,content:content.toString('utf8'),path,sha256:skill.sha256};
}
export const profileContext=loadRunLibrary;
