import {describe,expect,it} from 'vitest';
import {compiledTwin,entryEndsWith,entryForms,entryMatches,loadablePath,resolveEntry} from '../../scripts/entry-command.ts';
import {rewriteSpecifiers} from '../../scripts/build-js.ts';

describe('entry resolver',()=>{
 it('uses compiled JavaScript when it exists and tsx otherwise',()=>{
  const compiled=resolveEntry('/r','apps/control/src/main.ts',{exists:path=>path==='/r/apps/control/src/main.js',env:{}});
  expect(compiled).toMatchObject({form:'js',file:'/r/apps/control/src/main.js',args:['--enable-source-maps','/r/apps/control/src/main.js']});
  const source=resolveEntry('/r','apps/control/src/main.ts',{exists:()=>false,env:{}});
  expect(source.args).toEqual(['--import','/r/node_modules/tsx/dist/loader.mjs','/r/apps/control/src/main.ts']);
  expect(resolveEntry('/r','scripts/agentos.ts',{exists:()=>true,env:{AGENTOS_ENTRY:'tsx'}}).form).toBe('tsx');
 });
 it('identity checks accept both spellings',()=>{
  expect(entryForms('apps/control/src/main.ts')).toEqual(['apps/control/src/main.ts','apps/control/src/main.js']);
  expect(entryMatches('node --import x /h/current/apps/control/src/main.ts --agent-os-home h','apps/control/src/main.ts')).toBe(true);
  expect(entryMatches('node --enable-source-maps /h/current/apps/control/src/main.js --agent-os-home h','apps/control/src/main.ts')).toBe(true);
  expect(entryMatches('node other.js','apps/control/src/main.ts')).toBe(false);
  expect(entryEndsWith('/a/b/scripts/agent-os.js','scripts/agent-os.ts')).toBe(true);
  expect(compiledTwin('a/x.mts')).toBe('a/x.mjs');
  expect(loadablePath('/r','scripts/services.ts',path=>path==='/r/scripts/services.js')).toBe('/r/scripts/services.js');
 });
});
describe('specifier rewrite',()=>{
 it('rewrites relative .ts specifiers only',()=>{
  const code='import {a} from "./a.ts";export * from "../b.ts";await import("./c.ts");new URL("./w.ts", import.meta.url);import x from "pkg/y.ts";const s="./z.ts";';
  expect(rewriteSpecifiers(code)).toBe('import {a} from "./a.js";export * from "../b.js";await import("./c.js");new URL("./w.js", import.meta.url);import x from "pkg/y.ts";const s="./z.ts";');
 });
});

it('service files keep naming the TypeScript entry although the compiled one is there, so that a rollback to 0.1.54 starts',async()=>{
 const {mkdtemp,mkdir,writeFile,rm}=await import('node:fs/promises'),{tmpdir}=await import('node:os'),{join}=await import('node:path');
 const {supervisorArgumentsFor}=await import('../../scripts/services.ts'),{resolveEntry}=await import('../../scripts/entry-command.ts');
 const root=await mkdtemp(join(tmpdir(),'aos-entry-'));
 try{
  await mkdir(join(root,'scripts'));for(const name of ['agent-os.ts','agent-os.js'])await writeFile(join(root,'scripts',name),'');
  expect(resolveEntry(root,'scripts/agent-os.ts',{env:{}}).file).toBe(join(root,'scripts/agent-os.js'));
  const args=supervisorArgumentsFor(root,'/home/x','/node');
  expect(args).toContain(join(root,'scripts/agent-os.ts'));expect(args.some(arg=>arg.endsWith('agent-os.js'))).toBe(false);expect(args).toContain('--import');
 }finally{await rm(root,{recursive:true,force:true});}
});
