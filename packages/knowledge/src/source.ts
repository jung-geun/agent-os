import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, readdir, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, join, posix, relative, resolve, sep } from 'node:path';
import { parseDocument, stringify } from 'yaml';
import { unified } from 'unified';
import remarkParse from 'remark-parse';
import { z } from 'zod';
import { AppError, KnowledgeName, OntologyPublication, OntologyVocabularyPublication, SourceRef } from '@agent-os/contracts';
import { payloadHash } from '@agent-os/contracts/security';

export const hash=(value:string|Buffer):string=>createHash('sha256').update(value).digest('hex');
export function canonical(value:unknown):string { if(Array.isArray(value))return '['+value.map(canonical).join(',')+']';if(value!==null&&typeof value==='object')return '{'+Object.entries(value).sort(([a],[b])=>a.localeCompare(b)).map(([key,item])=>JSON.stringify(key)+':'+canonical(item)).join(',')+'}';return JSON.stringify(value)??'null'; }
export type ParsedSource={path:string;revision:string;recordId:string;kind:'knowledge'|'relation'|'external';type:string;title:string;body:string;properties:Record<string,unknown>;sourceRefs:SourceRef[];predecessor:string|null;baseRevision:string|null;links:string[];headings:{offset:number;title:string}[]};
type AstNode={type:string;value?:string;url?:string;identifier?:string;depth?:number;position?:{start:{offset?:number};end:{offset?:number}};children?:AstNode[]};
const parser=unified().use(remarkParse);
const object=z.record(z.string(),z.json());
export function parseSource(path:string,raw:Buffer,vaultId:string):ParsedSource {
 const text=raw.toString('utf8');let body=text,properties:Record<string,unknown>={};
 const front=text.match(/^\uFEFF?---\r?\n([\s\S]*?)\r?\n(?:---|\.\.\.)(?:\r?\n|$)/);
 if(front){const doc=parseDocument(front[1]!,{uniqueKeys:true});if(doc.errors.length)throw new AppError('invalid_frontmatter',doc.errors[0]!.message);properties=object.parse(doc.toJS({maxAliasCount:0})??{});body=text.slice(front[0].length);}
 const managed=properties.aos_kind!==undefined||properties.aos_id!==undefined;
 const kind=managed?z.enum(['knowledge','relation']).parse(properties.aos_kind):'external';
 const recordId=managed?z.uuid().parse(properties.aos_id):'weak:'+hash(vaultId+'\0'+path);
 const type=kind==='relation'?'note':managed?KnowledgeName.parse(properties.aos_type):'note';
 if(managed){z.uuid().parse(properties.aos_operation_id);z.iso.datetime({offset:true}).parse(properties.aos_created_at);if(properties.aos_created_by!==undefined)z.string().regex(/^(owner|agent|oauth):.+$/).parse(properties.aos_created_by);}
 const predecessor=properties.aos_supersedes===undefined?null:z.uuid().parse(properties.aos_supersedes);
 const baseRevision=properties.aos_base_revision===undefined?null:z.string().regex(/^[a-f0-9]{64}$/).parse(properties.aos_base_revision);
 if((predecessor===null)!==(baseRevision===null))throw new AppError('invalid_lineage','Supersedes and base revision must appear together');
 const sourceRefs=properties.aos_sources===undefined?[]:z.array(SourceRef).parse(JSON.parse(z.string().parse(properties.aos_sources)));
 if(properties.aos_ontology!==undefined){
  const ontology=OntologyPublication.parse(JSON.parse(z.string().parse(properties.aos_ontology)));
  if(!managed||properties.aos_ontology_version!==ontology.dictionary_version||properties.aos_claim_state!==ontology.claim_state||canonical(JSON.parse(z.string().parse(properties.aos_evidence)))!==canonical(ontology.evidence)||canonical(sourceRefs)!==canonical(ontology.evidence))throw new AppError('invalid_ontology','Ontology metadata and structured evidence must agree');
  for(const key of ['aos_valid_from','aos_valid_until'])if(properties[key]!==undefined&&properties[key]!==null)z.iso.datetime({offset:true}).parse(properties[key]);
 }else if(['aos_ontology_version','aos_claim_state','aos_evidence'].some(key=>properties[key]!==undefined)||sourceRefs.some(ref=>ref.kind==='evidence'))throw new AppError('invalid_ontology','Evidence requires complete ontology metadata');
 if(properties.aos_ontology_vocabulary!==undefined){
  const vocabulary=OntologyVocabularyPublication.parse(JSON.parse(z.string().parse(properties.aos_ontology_vocabulary)));
  const manifest=z.object({format:z.literal('agentos-ontology-vocabulary'),version:z.number(),types:z.unknown(),relations:z.unknown()}).parse(JSON.parse(body.replace(/^\s*# [^\n]*\n+/,'').trim()));
  if(kind!=='knowledge'||properties.aos_ontology!==undefined||sourceRefs.length||manifest.version!==vocabulary.version||canonical(manifest.types)!==canonical(vocabulary.types)||canonical(manifest.relations)!==canonical(vocabulary.relations)||vocabulary.schema_hash!==payloadHash({types:vocabulary.types,relations:vocabulary.relations}))throw new AppError('invalid_ontology','Vocabulary metadata and manifest must agree');
 }
 if(kind==='relation'){z.string().min(1).parse(properties.aos_source);z.string().min(1).parse(properties.aos_target);KnowledgeName.parse(properties.aos_relation);z.string().regex(/^[a-f0-9]{64}$/).parse(properties.aos_source_revision);z.string().regex(/^[a-f0-9]{64}$/).parse(properties.aos_target_revision);}
 const tree=parser.parse(body) as AstNode;const links:string[]=[],headings:{offset:number;title:string}[]=[];const definitions=new Map<string,string>();
 const textOf=(node:AstNode):string=>node.value??node.children?.map(textOf).join('')??'';
 function definitionsIn(node:AstNode):void{if(node.type==='definition'&&node.identifier&&node.url)definitions.set(node.identifier.toLowerCase(),node.url);node.children?.forEach(definitionsIn);}definitionsIn(tree);
 function walk(node:AstNode,inLink=false):void {
  if(['code','inlineCode','html'].includes(node.type))return;
  if(node.type==='heading')headings.push({offset:node.position?.start.offset??0,title:textOf(node)});
  if(node.type==='link'&&node.url)links.push(node.url);
  if(node.type==='linkReference'&&node.identifier){const url=definitions.get(node.identifier.toLowerCase());if(url)links.push(url);}
  if(node.type==='text'&&node.value&&!inLink){for(const match of node.value.matchAll(/!?\[\[([^\]\n]+)\]\]/g))links.push(match[1]!.split('|')[0]!);}
  node.children?.forEach(child=>walk(child,inLink||node.type==='link'||node.type==='linkReference'));
 }walk(tree);
 return {path,revision:hash(raw),recordId,kind,type,title:typeof properties.aos_title==='string'?properties.aos_title:headings[0]?.title??posix.basename(path,'.md'),body,properties,sourceRefs,predecessor,baseRevision,links,headings};
}
export function document(properties:Record<string,unknown>,body:string):string {return '---\n'+stringify(properties,{lineWidth:0,aliasDuplicateObjects:false})+'---\n\n'+body.replace(/^\n+/,'')+'\n';}
export function chunks(source:Pick<ParsedSource,'body'|'headings'>):{content:string;heading:string|null}[]{
 const sections=source.headings.length?[{offset:0,title:source.headings[0]!.offset===0?source.headings[0]!.title:''},...source.headings.filter(h=>h.offset>0)]:[{offset:0,title:''}];const result:{content:string;heading:string|null}[]=[];
 for(let i=0;i<sections.length;i++){const section=sections[i]!,chars=Array.from(source.body.slice(section.offset,sections[i+1]?.offset));for(let at=0;at<chars.length;at+=1400){const content=chars.slice(at,at+1600).join('');if(content.trim())result.push({content,heading:section.title||null});if(at+1600>=chars.length)break;}}
 return result;
}
export function isVaultReadFailure(error:unknown):boolean{return error instanceof AppError&&error.code==='vault_unavailable'||['ENOENT','ENOTDIR','EACCES','EPERM','EIO','ESTALE','ENODEV','ENXIO','ETIMEDOUT','EMFILE','ENFILE'].includes((error as NodeJS.ErrnoException)?.code??'');}
export async function safeRoot(vault:string):Promise<string>{if(!isAbsolute(vault))throw new AppError('vault_unavailable','Vault must be an absolute path',503);try{const root=await realpath(vault);const stat=await lstat(vault);if(!stat.isDirectory()||stat.isSymbolicLink()||root!==resolve(vault))throw new AppError('vault_unavailable','Vault root must be a real directory without symlink aliases',503);return root;}catch(error){if(!isVaultReadFailure(error))throw error;throw new AppError('vault_unavailable','Vault root is not available as a real directory',503,true);}}
export async function safePath(root:string,path:string,missingLeaf=false):Promise<string>{
 if(!path||path.includes('\\')||isAbsolute(path)||path.split('/').some(part=>!part||part==='.'||part==='..'))throw new AppError('forbidden','Invalid vault-relative path',403);
 const full=resolve(root,path);if(!full.startsWith(root+sep))throw new AppError('forbidden','Path leaves vault',403);
 const parts=path.split('/');for(let i=0;i<parts.length;i++){const current=join(root,...parts.slice(0,i+1));try{const stat=await lstat(current);if(stat.isSymbolicLink()||(i<parts.length-1&&!stat.isDirectory()))throw new AppError('forbidden','Vault symlinks are not followed',403);}catch(error){if(missingLeaf&&i===parts.length-1&&(error as NodeJS.ErrnoException).code==='ENOENT'){if(await realpath(dirname(full))!==dirname(full))throw new AppError('forbidden','Vault parent changed',403);return full;}throw error;}}
 if(await realpath(dirname(full))!==dirname(full))throw new AppError('forbidden','Vault parent changed',403);return full;
}
export async function readSource(root:string,path:string):Promise<Buffer>{const full=await safePath(root,path),file=await open(full,constants.O_RDONLY|constants.O_NOFOLLOW);try{if(!(await file.stat()).isFile())throw new AppError('forbidden','Expected regular source file',403);const data=await file.readFile();if(await realpath(full)!==full)throw new AppError('forbidden','Source moved outside vault',403);return data;}finally{await file.close();}}
export async function scan(root:string):Promise<string[]>{const paths:string[]=[];async function walk(directory:string):Promise<void>{for(const entry of await readdir(directory,{withFileTypes:true})){if(entry.isSymbolicLink()||['.obsidian','.git'].includes(entry.name))continue;const full=join(directory,entry.name);if(entry.isDirectory())await walk(full);else if(entry.isFile()&&entry.name.toLowerCase().endsWith('.md'))paths.push(relative(root,full).split(sep).join('/'));}}await walk(root);return paths.sort();}
export function resolveLink(source:ParsedSource,link:string,all:ParsedSource[]):{target?:ParsedSource;reason?:string} {
 let target:string;try{target=decodeURIComponent(link.split('#')[0]!.split('^')[0]!);}catch{return {reason:'invalid_link'};}
 if(/^[a-z][a-z0-9+.-]*:/i.test(target)||target.startsWith('//'))return {};
 if(!target)return {target:source};
 target=target.replace(/\.md$/i,'');const without=(path:string)=>path.replace(/\.md$/i,'');
 let candidates:ParsedSource[];
 if(target.startsWith('/'))candidates=all.filter(item=>without(item.path)===posix.normalize(target.slice(1)));
 else if(target.includes('/')){const local=posix.normalize(posix.join(posix.dirname(source.path),target));candidates=all.filter(item=>without(item.path)===local);if(!candidates.length)candidates=all.filter(item=>without(item.path)===posix.normalize(target));}
 else candidates=all.filter(item=>posix.basename(without(item.path))===target||aliases(item).includes(target));
 return candidates.length===1?{target:candidates[0]}:{reason:candidates.length?'ambiguous_link':'missing_link'};
}
function aliases(source:ParsedSource):string[]{const value=source.properties.aliases??source.properties.alias;return typeof value==='string'?[value]:Array.isArray(value)?value.filter((v):v is string=>typeof v==='string'):[];}
