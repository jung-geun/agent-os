import {constants} from 'node:fs';
import {lstat,open,readdir,realpath} from 'node:fs/promises';
import {homedir} from 'node:os';
import {isAbsolute,join,relative,resolve,sep} from 'node:path';
import type {FastifyInstance,FastifyRequest} from 'fastify';
import {z} from 'zod';
import {AppError,type Principal} from '@agent-os/contracts';
import {requireOwner} from '@agent-os/contracts/security';
import {SkillEnabledInput,SkillImportInput,SkillScanInput,skillLimits,skillNamePattern,type SkillImportResult,type SkillScanItem,type SkillScanResult} from '@agent-os/contracts/skill-workshop';
import {currentAgentAuthority} from './agent-principal.ts';
import type {AuthService} from './auth.ts';
import {requestHeaders} from './settings.ts';
import {parseSkillMarkdown,skillSlug,type SkillWorkshop} from './skill-workshop.ts';

/*
 * Skills the owner adds in the 도구·스킬 app: written or uploaded SKILL.md files (POST /api/skills) and skills imported from a folder
 * on this Mac (POST /api/skills/scan, then POST /api/skills/import). The SkillWorkshop registry keeps them (source manual/import,
 * approved), so they reach the agent through skill_read like approved workshop skills.
 *
 * A folder scan looks for SKILL.md in the folder itself, in each sub-folder and in each sub-sub-folder (`<dir>/SKILL.md`,
 * `<dir>/*\/SKILL.md`, `<dir>/*\/*\/SKILL.md`, e.g. ~/.claude/skills/<skill>/SKILL.md). It never follows a symbolic link below the
 * folder the owner named (that folder itself may be one), skips hidden folders, reads only regular files up to skillLimits.maxFileBytes,
 * and refuses AgentOS private state (the same protected roots the agent's file tools refuse) wherever it is met.
 */

export interface SkillImportOptions {
 /** Canonical directories never scanned or read (AgentOS private state and credentials). */
 protectedRoots:readonly string[];
 /** The owner's home folder, for ~ (default: os.homedir()). */
 home?:string|undefined;
}
const skillFile=/^skill\.md$/i;
const inside=(base:string,path:string)=>{const rel=relative(base,path);return rel===''||!rel.startsWith('..'+sep)&&rel!=='..'&&!isAbsolute(rel);};
const refused=(message:string)=>new AppError('forbidden',message,403);

/** The canonical folder `input` names (~ allowed), refused when it is not an existing directory or lies in protected AgentOS state. */
export async function resolveSkillFolder(input:string,options:SkillImportOptions):Promise<string>{
 if(input.includes('\0'))throw new AppError('invalid_input','경로에 NUL 문자가 있습니다.',422);
 const home=options.home??homedir();
 const expanded=input==='~'||input.startsWith('~/')?join(home,input.slice(1)):input;
 if(!isAbsolute(expanded))throw new AppError('invalid_input','절대 경로나 ~/로 시작하는 경로를 입력하세요.',422);
 let root:string;
 try{root=await realpath(resolve(expanded));}catch{throw new AppError('not_found','폴더를 찾지 못했습니다: '+input,404);}
 if(!(await lstat(root)).isDirectory())throw new AppError('invalid_input','폴더가 아닙니다: '+input,422);
 if(options.protectedRoots.some(base=>inside(base,root)))throw refused('AgentOS 비공개 상태 폴더는 가져올 수 없습니다.');
 return root;
}

/** Name, description and body of a SKILL.md at `path` (relative to `root`); the problem when it cannot be imported. */
interface ReadSkill {path:string;name:string;description:string;body:string;size:number;problem:string|null}
/** Reads one SKILL.md below `root`: no symbolic link on the way, a regular file, not too big, not in protected state. */
async function readSkillFile(root:string,rel:string,options:SkillImportOptions):Promise<ReadSkill>{
 const parts=rel.split('/');
 const fail=(problem:string,size=0):ReadSkill=>({path:rel,name:skillSlug(parts.at(-2)??'')||'',description:'',body:'',size,problem});
 if(isAbsolute(rel)||parts.length>3||parts.some(part=>!part||part==='.'||part==='..'||part.includes('\0'))||!skillFile.test(parts.at(-1)!))return fail('SKILL.md 경로가 아닙니다.');
 // Every step below the root is checked without following links, so the file is really inside the folder.
 let path=root;
 for(const [index,part] of parts.entries()){
  path=join(path,part);
  let info;
  try{info=await lstat(path);}catch{return fail('파일을 찾지 못했습니다.');}
  if(info.isSymbolicLink())return fail('심볼릭 링크는 따라가지 않습니다.');
  if(index<parts.length-1?!info.isDirectory():!info.isFile())return fail('일반 파일이 아닙니다.');
  if(index===parts.length-1&&info.size>skillLimits.maxFileBytes)return fail('파일이 너무 큽니다 (최대 '+Math.round(skillLimits.maxFileBytes/1024)+'KB).',info.size);
 }
 if(options.protectedRoots.some(base=>inside(base,path)))return fail('AgentOS 비공개 상태라 읽지 않습니다.');
 let text:string,size:number;
 const file=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW).catch(()=>null);
 if(!file)return fail('파일을 열지 못했습니다.');
 try{
  const info=await file.stat();
  if(!info.isFile()||info.size>skillLimits.maxFileBytes)return fail('파일이 너무 크거나 일반 파일이 아닙니다.',info.size);
  size=info.size;text=await file.readFile('utf8');
 }finally{await file.close();}
 let parsed;
 try{parsed=parseSkillMarkdown(text);}catch(error){return fail(error instanceof Error?error.message:'SKILL.md를 읽지 못했습니다.',size);}
 // The frontmatter name when it is a valid skill name, otherwise the folder's name made one.
 const folder=parts.length>1?parts.at(-2)!:'';
 const name=parsed.name&&skillNamePattern.test(parsed.name)&&parsed.name.length<=skillLimits.maxNameLength?parsed.name:skillSlug(parsed.name||folder);
 const description=parsed.description||firstLine(parsed.body);
 const problem=!name?'스킬 이름을 정하지 못했습니다 (머리말 name이나 폴더 이름).':!description?'설명(description)이 없습니다.':parsed.body.trim().length<10?'본문이 비어 있습니다.':text.length>skillLimits.maxContentChars?'SKILL.md가 너무 깁니다 (최대 '+skillLimits.maxContentChars.toLocaleString('en-US')+'자).':null;
 return {path:rel,name,description,body:parsed.body,size,problem};
}
/** The first line of prose in a body (headings and code fences left out), for a SKILL.md without a description. */
function firstLine(body:string):string{
 const line=body.split('\n').map(item=>item.trim()).find(item=>item&&!item.startsWith('#')&&!item.startsWith('```')&&!item.startsWith('---'));
 return line?line.replace(/\s+/g,' ').slice(0,300):'';
}

/** SKILL.md files in `root`, its sub-folders and their sub-folders (relative paths, sorted); `truncated` when limits cut the walk. */
export async function findSkillFiles(root:string,options:SkillImportOptions):Promise<{paths:string[];truncated:boolean}>{
 const paths:string[]=[];let directories=0,truncated=false;
 const entries=async(dir:string)=>{
  if(++directories>skillLimits.maxScanDirectories){truncated=true;return [];}
  if(options.protectedRoots.some(base=>inside(base,dir)))return [];
  try{return (await readdir(dir,{withFileTypes:true})).sort((a,b)=>a.name.localeCompare(b.name));}catch{return [];}
 };
 const walk=async(dir:string,rel:string[],depth:number)=>{
  for(const entry of await entries(dir)){
   if(paths.length>=skillLimits.maxScanResults){truncated=true;return;}
   // Dirent types come from lstat: a symbolic link is neither a file nor a directory here, so it is never followed.
   if(entry.isFile()&&skillFile.test(entry.name))paths.push([...rel,entry.name].join('/'));
   else if(entry.isDirectory()&&depth<2&&!entry.name.startsWith('.')&&entry.name!=='node_modules')await walk(join(dir,entry.name),[...rel,entry.name],depth+1);
  }
 };
 await walk(root,[],0);
 return {paths,truncated};
}

/** Scans a folder for skills to import; each one says whether a skill of its name exists and why it could not be imported. */
export async function scanSkills(workshop:Pick<SkillWorkshop,'named'>,input:unknown,options:SkillImportOptions):Promise<SkillScanResult>{
 const {path}=SkillScanInput.parse(input);
 const root=await resolveSkillFolder(path,options);
 const {paths,truncated}=await findSkillFiles(root,options);
 const items:SkillScanItem[]=[];
 for(const rel of paths){
  const skill=await readSkillFile(root,rel,options);
  items.push({path:skill.path,name:skill.name,description:skill.description.slice(0,300),size:skill.size,exists:!!skill.name&&!!await workshop.named(skill.name),problem:skill.problem});
 }
 return {root,items,truncated};
}

/** Imports the chosen SKILL.md files of a scanned folder; each is checked again (paths, links, size) before it is read. */
export async function importSkills(workshop:Pick<SkillWorkshop,'add'|'named'>,principal:Principal,input:unknown,options:SkillImportOptions):Promise<SkillImportResult>{
 const value=SkillImportInput.parse(input);
 const root=await resolveSkillFolder(value.path,options);
 const result:SkillImportResult={imported:[],skipped:[]};
 for(const rel of [...new Set(value.items)]){
  const skill=await readSkillFile(root,rel,options);
  if(skill.problem){result.skipped.push({path:rel,reason:skill.problem});continue;}
  try{
   const added=await workshop.add(principal,{name:skill.name,description:skill.description,body:skill.body,replace:value.overwrite},'import',join(root,rel));
   result.imported.push({path:rel,name:added.skill.name,replaced:added.replaced});
  }catch(error){
   if(!(error instanceof AppError)||error.status===403)throw error;
   result.skipped.push({path:rel,reason:error.message});
  }
 }
 return result;
}

const Id=z.object({id:z.uuid()});
/**
 * Owner-only routes (agent-route-policy: 'deny'): reads need the owner session, changes the owner CSRF token too; an agent
 * credential, a delegated owner credential and a request made inside an agent run are refused. Deletion stays
 * DELETE /api/skill-workshop/:id; the list is GET /api/skill-workshop.
 */
export function registerSkillRoutes(app:FastifyInstance,{workshop,auth,...options}:{workshop:SkillWorkshop;auth:Pick<AuthService,'ownerPrincipal'|'requireOwnerMutation'>}&SkillImportOptions){
 const owner=async(request:FastifyRequest,mutation=false):Promise<Principal>=>{
  const denied=()=>new AppError('forbidden','스킬은 소유자만 관리할 수 있습니다.',403);
  if(currentAgentAuthority())throw denied();
  const principal=await(mutation?auth.requireOwnerMutation(requestHeaders(request)):auth.ownerPrincipal(requestHeaders(request)));
  requireOwner(principal);
  if(principal.delegated||currentAgentAuthority())throw denied();
  return principal;
 };
 app.addHook('onSend',async(request,reply,payload)=>{if(request.url.startsWith('/api/skills'))reply.header('cache-control','no-store');return payload;});
 app.post('/api/skills',{bodyLimit:512*1024},async(request,reply)=>{const principal=await owner(request,true);const result=await workshop.add(principal,request.body,'manual');return reply.code(result.replaced?200:201).send(result);});
 app.put('/api/skills/:id',{bodyLimit:512*1024},async request=>{const principal=await owner(request,true);return workshop.edit(principal,Id.parse(request.params).id,request.body);});
 app.patch('/api/skills/:id',async request=>{const principal=await owner(request,true);return workshop.setEnabled(principal,Id.parse(request.params).id,SkillEnabledInput.parse(request.body).enabled);});
 // Scanning reads the owner's disk, so it is a change-level request (CSRF) even though it changes nothing.
 app.post('/api/skills/scan',async request=>{await owner(request,true);return scanSkills(workshop,request.body,options);});
 app.post('/api/skills/import',async request=>{const principal=await owner(request,true);return importSkills(workshop,principal,request.body,options);});
}
