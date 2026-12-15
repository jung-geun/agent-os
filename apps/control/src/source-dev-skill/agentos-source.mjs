#!/usr/bin/env node
// AgentOS source-development helper. Ships inside the reviewed agentos-repo-conventions skill (not the image) and uses Node
// built-ins only. Its path policy mirrors packages/contracts/src/source-dev.ts; Control re-validates every patch regardless.
//   prepare --snapshot DIR --work DIR       copy the read-only snapshot, make it writable, link /opt/agent-os dependencies
//   verify  --work DIR [-- TEST_FILE...]    tsc --noEmit over the whole tree, then optional vitest files
//   patch   --snapshot DIR --work DIR --out FILE [--summary TEXT]   build agent-os.source-patch.v1 from edited files
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {pathToFileURL} from 'node:url';

export const FORMAT='agent-os.source-patch.v1';
export const LIMITS={files:20,bytes:256*1024,fileBytes:1024*1024};
const IMAGE='/opt/agent-os';
const editablePrefixes=['apps/','packages/','scripts/','tests/','infra/'],editableRootFiles=['README.md','CHANGELOG.md','DEPLOYMENT.md'],migrationDirectory='packages/db/migrations/';
const segmentRules=[[/^\.git$/,'vcs'],[/^\.private/,'private'],[/^\.env/,'env'],[/^\.qa$/,'qa'],[/^node_modules$/,'dependencies'],[/^(?:dist|\.build|coverage)$/,'build-output']];
const credentialNames=[/^id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?$/,/\.(?:pem|key|p12|pfx|jks|keystore|kdbx|ovpn|gpg|token)$/i,/^\.?(?:npmrc|netrc|pgpass|pypirc)$/i,/^(?:credentials|secrets?)(?:\.(?:json|ya?ml|toml|txt|ini))?$/i,/^(?:authorized_keys|known_hosts)$/,/private[-_]?key/i,/^auth(?:-profiles)?\.json$/i,/^service-account.*\.json$/i];
export function validPath(value){return typeof value==='string'&&value.length>=1&&value.length<=400&&!value.startsWith('/')&&!/[\\\u0000-\u001f\u007f]/.test(value)&&value.split('/').every(part=>part!==''&&part!=='.'&&part!=='..');}
export function exclusion(rel,entry){
 const parts=rel.split('/'),name=parts.at(-1);
 for(const part of parts)for(const [rule,reason] of segmentRules)if(rule.test(part))return reason;
 if(entry.directory)return name.startsWith('.')?'hidden':undefined;
 if(name==='.DS_Store')return 'hidden';
 if(credentialNames.some(rule=>rule.test(name)))return 'credential';
 return entry.size>LIMITS.fileBytes?'oversize':undefined;
}
export function nextMigration(existing){
 const numbers=existing.map(name=>/^(\d{4})_/.exec(name)?.[1]).filter(value=>value!==undefined).map(Number);
 return String((numbers.length?Math.max(...numbers):0)+1).padStart(4,'0');
}
export function pathProblem(rel,op,migrations){
 if(!validPath(rel))return 'invalid relative path';
 const excluded=exclusion(rel,{directory:false,size:0});if(excluded)return 'excluded from snapshots ('+excluded+')';
 if(rel.split('/').slice(0,-1).some(part=>part.startsWith('.')))return 'hidden directory';
 if(!editablePrefixes.some(prefix=>rel.startsWith(prefix))&&!editableRootFiles.includes(rel))return 'outside the editable allowlist (apps/, packages/, scripts/, tests/, infra/, README.md, CHANGELOG.md, DEPLOYMENT.md)';
 const name=rel.split('/').at(-1);
 if(['package.json','pnpm-lock.yaml','pnpm-workspace.yaml'].includes(name))return 'dependency manifests change installs; edit them manually';
 if(/(?:^|\.)Dockerfile(?:\.|$)/i.test(name)||name==='docker-bake.hcl')return 'image build definitions need a separate owner image rebuild';
 if(/identit(?:y|ies)\.json$/i.test(name)||rel.startsWith('infra/')&&/(?:^|-)packages\.json$/.test(name)||/\.lock$/.test(name))return 'image identity and lock files are pinned release evidence';
 if(/entitlements(?:\.plist)?$/i.test(name))return 'code-signing entitlements need manual review';
 if(rel.startsWith(migrationDirectory)){
  if(rel.slice(migrationDirectory.length).includes('/'))return 'migrations live directly in packages/db/migrations';
  if(op!=='create')return 'existing migrations are immutable (forward migrations only)';
  const match=/^(\d{4})_[a-z0-9_]+\.sql$/.exec(name),next=nextMigration(migrations);
  if(!match)return 'migration names must be NNNN_name.sql';
  if(match[1]!==next||migrations.some(existing=>existing.startsWith(match[1]+'_')))return 'a new migration must take the next unused number '+next;
 }
 return undefined;
}
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const canonical=value=>value===null||typeof value!=='object'?JSON.stringify(value):Array.isArray(value)?'['+value.map(canonical).join(',')+']':'{'+Object.keys(value).sort().map(key=>JSON.stringify(key)+':'+canonical(value[key])).join(',')+'}';
/** Regular files under root, keyed by relative POSIX path; excluded entries are skipped exactly as Control's snapshot does. */
function tree(root,ignored=[]){
 const files=new Map();
 const walk=dir=>{for(const name of fs.readdirSync(dir).sort()){
  const full=path.join(dir,name),rel=path.relative(root,full).split(path.sep).join('/'),stat=fs.lstatSync(full);
  const reason=exclusion(rel,{directory:stat.isDirectory(),size:stat.size});if(reason){ignored.push({path:rel,reason});continue;}
  if(stat.isSymbolicLink())throw new Error('symlinks are not allowed in the source tree: '+rel);
  if(stat.isDirectory())walk(full);else if(stat.isFile())files.set(rel,full);else throw new Error('only regular files are allowed: '+rel);
 }};
 walk(root);return files;
}
export function manifest(snapshot){
 const files=[...tree(snapshot)].map(([rel,full])=>({path:rel,sha256:sha(fs.readFileSync(full))})).sort((a,b)=>a.path<b.path?-1:a.path>b.path?1:0);
 return {hash:sha(canonical(files)),files:new Map(files.map(file=>[file.path,file.sha256]))};
}
const utf8=new TextDecoder('utf-8',{fatal:true});
/** Post-image patch of every created or modified file. Deletions are refused (v1); policy, UTF-8 and size caps are enforced here and again by Control. */
export function buildPatch(snapshot,work,summary){
 const base=manifest(snapshot),ignored=[],edited=tree(work,ignored),problems=[],files=[];let bytes=0;
 const migrations=[...base.files.keys()].filter(rel=>rel.startsWith(migrationDirectory)&&!rel.slice(migrationDirectory.length).includes('/')).map(rel=>rel.slice(migrationDirectory.length));
 for(const rel of base.files.keys())if(!edited.has(rel))problems.push(rel+': deleted; deletion is not supported in v1 (restore the file or ask the owner to delete it manually)');
 for(const [rel,full] of edited){
  const content=fs.readFileSync(full),after=sha(content),before=base.files.get(rel)??null;
  if(before===after)continue;
  const op=before===null?'create':'modify',problem=pathProblem(rel,op,migrations);
  if(problem){problems.push(rel+': '+problem);continue;}
  try{const text=utf8.decode(content);if(text.includes('\u0000'))throw new Error();}catch{problems.push(rel+': only UTF-8 text without NUL bytes can be proposed');continue;}
  bytes+=content.length;files.push({path:rel,op,before_sha256:before,after_sha256:after,after_base64:content.toString('base64')});
 }
 if(!files.length&&!problems.length)problems.push('no changes against the base snapshot');
 if(files.length>LIMITS.files)problems.push(files.length+' changed files exceed the '+LIMITS.files+'-file patch limit; split the work');
 if(bytes>LIMITS.bytes)problems.push(bytes+' bytes of post-images exceed the '+LIMITS.bytes+'-byte patch limit; split the work');
 if(files.filter(file=>file.path.startsWith(migrationDirectory)).length>1)problems.push('at most one new migration per patch');
 if(path.basename(snapshot)!==base.hash)problems.push('snapshot directory name differs from its recomputed manifest hash '+base.hash+'; use the exact /sandbox/library/profiles/<hash> path');
 const patch={format:FORMAT,base_manifest_hash:base.hash,...summary?{summary:String(summary).trim().slice(0,2000)}:{},files};
 return {patch,problems,ignored,bytes};
}
function prepare(snapshot,work){
 if(fs.existsSync(work))throw new Error('work directory already exists: '+work);
 fs.cpSync(snapshot,work,{recursive:true,errorOnExist:true,force:false});
 const writable=dir=>{fs.chmodSync(dir,0o755);for(const name of fs.readdirSync(dir)){const full=path.join(dir,name),stat=fs.lstatSync(full);if(stat.isDirectory())writable(full);else fs.chmodSync(full,0o644);}};
 writable(work);
 // Third-party dependencies come from the image; @agent-os/* workspace links point at THIS tree so edits are type-checked, not the image copy.
 const modules=path.join(work,'node_modules');fs.mkdirSync(modules);
 for(const name of fs.readdirSync(path.join(IMAGE,'node_modules')))if(name!=='@agent-os'&&name!=='.bin')fs.symlinkSync(path.join(IMAGE,'node_modules',name),path.join(modules,name));
 fs.mkdirSync(path.join(modules,'@agent-os'));
 for(const dir of fs.readdirSync(path.join(work,'packages'))){const file=path.join(work,'packages',dir,'package.json');if(!fs.existsSync(file))continue;const name=JSON.parse(fs.readFileSync(file,'utf8')).name;if(typeof name==='string'&&/^@agent-os\/[a-z0-9-]+$/.test(name))fs.symlinkSync('../../packages/'+dir,path.join(modules,name));}
 // The image's pnpm-lock.yaml is root-only (0600); its package.json is readable and carries every pinned dependency version.
 const declared=file=>{const value=JSON.parse(fs.readFileSync(file,'utf8'));return canonical({dependencies:value.dependencies??{},devDependencies:value.devDependencies??{},pnpm:value.pnpm??null});};
 let same=null;try{same=declared(path.join(work,'package.json'))===declared(path.join(IMAGE,'package.json'));}catch{same=null;}
 console.log('prepared '+work+' from '+snapshot);
 console.log(same===true?'package.json dependencies match the agent image: third-party versions are the ones this tree declares.':same===false?'WARNING: package.json dependencies differ from the agent image; third-party dependencies resolve to the image versions, so tsc results may differ from the owner host.':'WARNING: could not compare package.json with the agent image; treat in-sandbox results as indicative only.');
}
function run(command,args,cwd){
 const result=spawnSync(command,args,{cwd,encoding:'utf8',timeout:600_000,maxBuffer:16*1024*1024,env:{...process.env,CI:'1'}});
 const output=((result.stdout??'')+(result.stderr??'')).split('\n');
 console.log(output.length>300?output.slice(0,300).join('\n')+'\n… '+(output.length-300)+' more lines':output.join('\n'));
 return result.error?'error: '+result.error.message:result.signal?'signal '+result.signal:'exit '+result.status;
}
function verify(work,tests){
 console.log('tsc: '+run(path.join(IMAGE,'node_modules/.bin/tsc'),['--noEmit','-p','tsconfig.json','--pretty','false'],work));
 if(tests.length)console.log('vitest: '+run(path.join(IMAGE,'node_modules/.bin/vitest'),['run',...tests],work));
}
function main(argv){
 const [command,...rest]=argv,options={},tests=[];
 for(let index=0;index<rest.length;index++){const arg=rest[index];if(arg==='--'){tests.push(...rest.slice(index+1));break;}if(!/^--(snapshot|work|out|summary)$/.test(arg)||rest[index+1]===undefined)throw new Error('unknown or incomplete argument '+arg);options[arg.slice(2)]=rest[++index];}
 const absolute=name=>{const value=options[name];if(!value||!path.isAbsolute(value))throw new Error('--'+name+' must be an absolute path');return path.resolve(value);};
 if(command==='prepare')return prepare(absolute('snapshot'),absolute('work'));
 if(command==='verify')return verify(absolute('work'),tests);
 if(command==='patch'){
  const work=absolute('work'),out=absolute('out');
  if(out===work||out.startsWith(work+path.sep))throw new Error('--out must be outside the work tree (for example /sandbox/work/agentos-source.patch.json)');
  const {patch,problems,ignored,bytes}=buildPatch(absolute('snapshot'),work,options.summary);
  if(ignored.some(entry=>entry.path!=='node_modules'))console.log('ignored (snapshot policy): '+ignored.filter(entry=>entry.path!=='node_modules').map(entry=>entry.path+' ['+entry.reason+']').join(', '));
  if(problems.length){console.error('patch refused:\n- '+problems.join('\n- '));process.exitCode=2;return;}
  fs.writeFileSync(out,JSON.stringify(patch),{mode:0o644});
  console.log('wrote '+out+': '+patch.files.length+' file(s), '+bytes+' bytes, base '+patch.base_manifest_hash);
  for(const file of patch.files)console.log('  '+file.op+' '+file.path+' '+file.after_sha256);
  return;
 }
 throw new Error('usage: agentos-source.mjs prepare|verify|patch (see the agentos-repo-conventions skill)');
}
if(process.argv[1]&&import.meta.url===pathToFileURL(fs.realpathSync(process.argv[1])).href){try{main(process.argv.slice(2));}catch(error){console.error(error instanceof Error?error.message:String(error));process.exitCode=1;}}
