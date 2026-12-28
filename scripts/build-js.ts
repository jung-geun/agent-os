import {createHash} from 'node:crypto';
import {readFile,readdir,lstat,realpath,stat,writeFile} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {basename,dirname,join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';

/*
 * Emits JavaScript next to the TypeScript of a package tree (v0.1.55): per-file transpile with esbuild (no bundle: every module keeps its
 * place, so import.meta.url, plugin discovery, migrations, assets and scripts started by path keep working), `x.ts` → `x.js` and
 * `x.js.map` (external source map naming `x.ts`, which is shipped too, so stack traces read TypeScript with --enable-source-maps).
 * Relative specifiers `./y.ts` in import/export/dynamic import/import.meta.resolve/new URL(…, import.meta.url) become `./y.js`.
 * Workspace packages' package.json exports are rewritten to the emitted files. Only the packaged copy is touched, never the checkout.
 * Every output ends with `// agentos-source sha256:<hash of the .ts>` so verifyEmitted() finds stale output.
 */

const STAMP=/\n\/\/ agentos-source sha256:([0-9a-f]{64})/;
const sha=(bytes:Buffer|string)=>createHash('sha256').update(bytes).digest('hex');
const isSource=(path:string)=>/\.(ts|mts)$/.test(path)&&!/\.d\.m?ts$/.test(path);

/** `.ts`/`.mts` relative specifiers in emitted code → `.js`/`.mjs`. */
export function rewriteSpecifiers(code:string):string{
 return code.replace(/(\bfrom\s*|\bimport\s*\(\s*|\bimport\s+|\bimport\.meta\.resolve\(\s*|\bnew URL\(\s*)(["'])(\.{1,2}\/[^"'\n]*?)\.(ts|mts)\2/g,
  (_all,lead:string,quote:string,path:string,ext:string)=>lead+quote+path+(ext==='mts'?'.mjs':'.js')+quote);
}

type Esbuild={transform(code:string,options:Record<string,unknown>):Promise<{code:string;map:string}>};
async function loadEsbuild(root:string):Promise<Esbuild>{
 const tsx=await realpath(join(root,'node_modules','tsx','package.json'));
 return createRequire(tsx)('esbuild') as Esbuild;
}

/** Source files (.ts/.mts, not declaration files) under `dir`, relative, sorted. node_modules and dot folders are skipped. */
export async function sourceFilesUnder(dir:string,base=''):Promise<string[]>{
 const out:string[]=[];
 for(const name of (await readdir(join(dir,base))).sort()){
  if(name==='node_modules'||name.startsWith('.'))continue;
  const path=base?base+'/'+name:name,info=await lstat(join(dir,path));
  if(info.isDirectory())out.push(...await sourceFilesUnder(dir,path));
  else if(info.isFile()&&isSource(name))out.push(path);
  else if(info.isFile()&&name.endsWith('.tsx'))throw new Error('.tsx 는 변환 대상이 아닙니다: '+path);
 }
 return out;
}

export interface EmitResult {files:number;bytes:number}
/** Emits `<x>.js` + `<x>.js.map` for every source file of the roots under `dir` (default: everything the runtime ships). */
export async function emitJavaScript(dir:string,options:{root:string;roots?:string[];log?:(line:string)=>void}):Promise<EmitResult>{
 const esbuild=await loadEsbuild(options.root),roots=options.roots??['apps/control/src','apps/host-bridge/src','packages','scripts'];
 const files:string[]=[];
 for(const base of roots)if(await stat(join(dir,base)).then(info=>info.isDirectory(),()=>false))files.push(...await sourceFilesUnder(dir,base));
 let bytes=0;
 const queue=[...files];
 await Promise.all(Array.from({length:4},async()=>{
  for(let file=queue.shift();file;file=queue.shift()){
   const path=join(dir,file),text=await readFile(path),outFile=file.replace(/\.ts$/,'.js').replace(/\.mts$/,'.mjs');
   const result=await esbuild.transform(text.toString('utf8'),{loader:'ts',format:'esm',target:'node24',sourcemap:'external',sourcefile:basename(file),sourcesContent:false,
    tsconfigRaw:{compilerOptions:{target:'ES2024',useDefineForClassFields:true}},legalComments:'none'});
   const code=rewriteSpecifiers(result.code)+'\n// agentos-source sha256:'+sha(text)+'\n//# sourceMappingURL='+basename(outFile)+'.map\n';
   const map=JSON.parse(result.map) as {sources:string[]};map.sources=[basename(file)];
   await writeFile(join(dir,outFile),code);await writeFile(join(dir,outFile+'.map'),JSON.stringify(map));bytes+=code.length;
  }
 }));
 // Workspace packages: package.json exports/main point at the emitted files (the installer links packages/* as node_modules/@agent-os/*).
 for(const name of await readdir(join(dir,'packages')).catch(()=>[] as string[])){
  const path=join(dir,'packages',name,'package.json'),text=await readFile(path,'utf8').catch(()=>null);
  if(!text)continue;
  const json=JSON.parse(text) as Record<string,unknown>,swap=(value:unknown):unknown=>typeof value==='string'?value.replace(/\.ts$/,'.js'):Array.isArray(value)?value.map(swap):value&&typeof value==='object'?Object.fromEntries(Object.entries(value).map(([key,item])=>[key,swap(item)])):value;
  for(const key of ['exports','main','module','types'])if(key in json)json[key]=swap(json[key]);
  await writeFile(path,JSON.stringify(json,null,2)+'\n');
 }
 options.log?.('JavaScript 변환: '+files.length+'개 파일');
 return {files:files.length,bytes};
}

/** Problems of the emitted output under `dir`: missing/stale `.js`/`.map`, relative specifiers that do not resolve. Empty when fine. */
export async function verifyEmitted(dir:string,roots=['apps/control/src','apps/host-bridge/src','packages','scripts']):Promise<string[]>{
 const problems:string[]=[];
 for(const base of roots){
  if(!await stat(join(dir,base)).then(info=>info.isDirectory(),()=>false))continue;
  for(const file of await sourceFilesUnder(dir,base)){
   const out=file.replace(/\.ts$/,'.js').replace(/\.mts$/,'.mjs'),code=await readFile(join(dir,out),'utf8').catch(()=>null);
   if(code===null){problems.push(out+': 없음');continue;}
   const stamp=STAMP.exec(code)?.[1];
   if(!stamp||stamp!==sha(await readFile(join(dir,file))))problems.push(out+': 소스와 다름(오래된 출력)');
   if(!await stat(join(dir,out+'.map')).then(info=>info.isFile(),()=>false))problems.push(out+'.map: 없음');
   for(const match of code.matchAll(/(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)(["'])(\.{1,2}\/[^"'\n]+)\1/g)){
    const target=resolve(dirname(join(dir,out)),match[2]!);
    if(!await stat(target).then(info=>info.isFile(),()=>false))problems.push(out+': '+match[2]+' 를 찾을 수 없음');
   }
  }
 }
 const pkgs=await readdir(join(dir,'packages')).catch(()=>[] as string[]);
 for(const name of pkgs){const json=JSON.parse(await readFile(join(dir,'packages',name,'package.json'),'utf8').catch(()=>'{}')) as Record<string,unknown>;if(/\.ts"/.test(JSON.stringify([json.exports,json.main])))problems.push('packages/'+name+'/package.json: exports가 .ts를 가리킴');}
 return problems;
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
 const [dir]=process.argv.slice(2);
 if(!dir){console.error('node --import tsx scripts/build-js.ts <패키지 폴더>');process.exit(2);}
 const result=await emitJavaScript(resolve(dir),{root:process.cwd(),log:line=>console.error(line)});
 const problems=await verifyEmitted(resolve(dir));
 console.log(JSON.stringify({...result,problems}));
 if(problems.length)process.exitCode=1;
}
