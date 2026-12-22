import type {AgentTool} from '@earendil-works/pi-agent-core';
import {Type} from 'typebox';
import {z} from 'zod';
import {AppError} from '@agent-os/contracts';
import type {NativeRole} from '@agent-os/contracts/native-agent';
import {studioConsolePath,studioCreateFields,studioKinds,StudioKind,studioLimits,studioUpdateFields,type StudioSaved} from '@agent-os/contracts/studio';
import {wasManager,type NativeRunContext} from './native-requester.ts';
import {redactText} from './native-share.ts';
import type {StudioStore,StudioWriter} from './studio-store.ts';

/*
 * The agent's artifact tools (docs/artifacts.md): artifact_create, artifact_update, artifact_read, artifact_list. For runs of the owner or
 * a manager only: run-policy.ts (ownerTools) hides them from everyone else and each call checks again. There is no tool to share, to
 * change readers or to delete. All four are optional tools (native-prompt.ts), so a run pays one prompt line until it needs them.
 *
 * Secrets: the tools are not among llm-redaction.ts restoreTools, so a hidden secret's placeholder stays a placeholder in an artifact;
 * secret shapes and known values the model wrote itself are masked before anything is stored, and in what artifact_read returns.
 */
const readChars=50_000;
const CreateInput=z.object(studioCreateFields).strict();
const UpdateInput=z.object({id:z.uuid(),...studioUpdateFields}).strict();
const ReadInput=z.object({id:z.uuid(),version:z.number().int().min(1).max(studioLimits.versions).optional(),path:z.string().max(studioLimits.pathChars).optional(),offset:z.number().int().min(0).optional()}).strict();
const ListInput=z.object({search:z.string().max(200).optional(),kind:StudioKind.optional(),pinned:z.boolean().optional(),archived:z.enum(['hide','only','all']).optional(),limit:z.number().int().min(1).max(50).optional()}).strict();

const createDescription='Make an artifact: a page or document the owner opens beside the chat and keeps in the library. kind web/design: HTML (index.html); code: any source file (set entry, e.g. main.py; .md, .html and .mmd are rendered); document, slides, spreadsheet, data, whiteboard: one JSON file (a wrong shape is answered with the right one; document: {"blocks":[{"type":"markdown","text":"…"}]}). Give content (one file) or files (path → text). HTML runs in a sealed frame: no network, CDN, cookies, storage, forms or popups — put everything in the files, images as data: URLs or SVG. Limits: 2 MB, 50 files.';
const updateDescription='Save a new version of an artifact: edits (exact text, each matching once), content (replaces the entry file) or files (replaces all). Earlier versions stay. baseVersion refuses the change when someone changed it since.';
/** The one prompt line (main runs). */
export const studioGuide='\nWhen a page, diagram or report explains better than chat text, make an artifact (artifact_create, via tool_search) and say in a sentence what it shows.';

const text=(value:string,details:Record<string,unknown>|null=null)=>({content:[{type:'text' as const,text:value}],details});

/** A run of the owner or a manager, with nobody less involved. */
export function mayUseStudio(run:NativeRunContext):boolean{
 const role=run.runRole?.();
 if(role)return role==='owner'||role==='manager';
 const {requester,taintedBy}=run.authority();
 return taintedBy === undefined&&wasManager(requester);
}

/** Embedded images and fonts are long random-looking text: the secret shapes are not looked for inside them, the known values are. */
const embedded=/data:(?:image|font)\/[a-z0-9.+-]{1,40};base64,[A-Za-z0-9+/=]*/gi;
export function studioRedact(input:string,known:readonly string[]=[]):string{
 let out='',at=0;
 for(const match of input.matchAll(embedded)){out+=redactText(input.slice(at,match.index),known,'');let kept=match[0];for(const value of known)if(value.length>=8)kept=kept.split(value).join('');out+=kept;at=match.index+match[0].length;}
 return out+redactText(input.slice(at),known,'');
}

export interface StudioToolDeps {store:StudioStore;/** The console's address, for links. */origin:string;knownSecrets:()=>readonly string[]}

export function studioTools({store,origin,knownSecrets}:StudioToolDeps,run:NativeRunContext):AgentTool[]{
 const link=(id:string)=>origin+studioConsolePath(id);
 const sanitize=(value:string)=>studioRedact(value,knownSecrets());
 const writer=():StudioWriter=>({author:'agent',sessionId:run.mainSessionId??run.sessionId,runId:run.runId,sanitize});
 const tool=<T extends z.ZodType>(name:string,description:string,mode:'parallel'|'sequential',input:T,run_:(args:z.infer<T>,toolCallId:string)=>Promise<ReturnType<typeof text>>)=>({
  name,label:name,executionMode:mode,replay:'never' as const,description,
  parameters:Type.Unsafe<Record<string,unknown>>(z.toJSONSchema(input,{io:'input'})),
  execute:async(toolCallId:string,args:unknown,signal?:AbortSignal)=>{
   signal?.throwIfAborted();
   if(!mayUseStudio(run))throw new AppError('forbidden','아티팩트는 소유자·관리자가 요청한 실행에서만 만들고 읽을 수 있습니다.',403);
   return run_(input.parse(args??{}),toolCallId);
  },
 }) satisfies AgentTool;
 const saved=async({artifact,version,changed}:StudioSaved,action:'created'|'updated')=>{
  // The chat's card (native event `artifact.saved`); a card that cannot be recorded never undoes the saved artifact.
  if(changed)await run.artifactSaved?.({artifactId:artifact.id,version:version.version,title:artifact.title,kind:artifact.kind,action,path:studioConsolePath(artifact.id)}).catch(()=>undefined);
  const said=!changed?'Nothing changed; still version '+version.version:action==='created'?'Created':'Saved version '+version.version;
  return text(said+': "'+artifact.title+'" ('+artifact.kind+')\nid: '+artifact.id+'\nlink: '+link(artifact.id),{artifactId:artifact.id,version:version.version,changed,link:link(artifact.id)});
 };
 return [
  tool('artifact_create',createDescription,'sequential',CreateInput,async args=>saved(await store.create(args,writer()),'created')),
  tool('artifact_update',updateDescription,'sequential',UpdateInput,async({id,...change})=>saved(await store.update(id,change,writer()),'updated')),
  tool('artifact_read','Read an artifact: its files, or one file by path (offset continues a long one). version: an earlier one.','parallel',ReadInput,async args=>{
   const {artifact,content}=await store.read(args.id,args.version);
   if(args.path !== undefined&&!Object.hasOwn(content.files,args.path))throw new AppError('not_found','그 버전에 없는 파일입니다: '+args.path+' (있는 파일: '+Object.keys(content.files).join(', ')+')',404);
   const paths=args.path !== undefined?[args.path]:[content.entry,...Object.keys(content.files).filter(path=>path!==content.entry)];
   const lines=['"'+sanitize(artifact.title)+'" ('+artifact.kind+') version '+content.version+' of '+artifact.currentVersion+' by '+content.author+' · '+content.size+' bytes · '+link(artifact.id),'files: '+Object.keys(content.files).join(', ')];
   let left=readChars;
   for(const path of paths){
    if(left<=0){lines.push('--- '+path+' (not shown: read it with path)');continue;}
    const whole=sanitize(content.files[path]!),start=args.path !== undefined?args.offset??0:0,part=whole.slice(start,start+left);
    left-=part.length;
    lines.push('--- '+path,part);
    if(start+part.length<whole.length)lines.push('--- '+path+' continues: '+whole.length+' characters, next offset '+(start+part.length));
   }
   return text(lines.join('\n'),{artifactId:artifact.id,version:content.version,link:link(artifact.id)});
  }),
  tool('artifact_list','List the artifacts of the library, newest first: search in titles, kind ('+studioKinds.join(', ')+'), pinned, archived.','parallel',ListInput,async args=>{
   const {items,total}=await store.list({limit:20,...args});
   if(!items.length)return text('No artifacts found.',{artifacts:0});
   return text(total+' artifact'+(total===1?'':'s')+(items.length<total?', first '+items.length:'')+':\n'+items.map(item=>'- '+item.id+' · '+item.kind+' · "'+sanitize(item.title)+'" · v'+item.currentVersion+' · '+item.updatedAt+(item.pinned?' · pinned':'')+(item.archivedAt?' · archived':'')+' · '+link(item.id)).join('\n'),{artifacts:items.length});
  }),
 ];
}

interface StudioHost {runTools:(run:NativeRunContext)=>AgentTool[];extraGuide:(role:NativeRole)=>string}
/** Wiring (main.ts, after installAgentOSSettings, which replaces extraGuide). */
export function installStudio(host:StudioHost,deps:StudioToolDeps):void{
 const tools=host.runTools,guide=host.extraGuide;
 host.runTools=run=>[...tools(run),...studioTools(deps,run)];
 host.extraGuide=role=>guide(role)+(role==='main'?studioGuide:'');
}
