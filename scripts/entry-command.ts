import {existsSync} from 'node:fs';
import {join} from 'node:path';

/*
 * One decision for how an AgentOS entry file is started (v0.1.55): the compiled JavaScript next to the TypeScript source when the
 * package build emitted it (scripts/build-js.ts), otherwise the TypeScript through the tsx loader (a source checkout, or a release
 * of 0.1.54 and older). Every spawn of an entry (services, generation supervisor, restart/upgrade runners, built-in MCP servers,
 * package setup, switch-install, sandbox runner daemon, the bin launcher) asks here, and every process identity check that compares
 * a command line with an entry path uses entryMatches(), so both forms are accepted (an update from tsx to compiled and a rollback).
 *
 * The logical entry stays the TypeScript path (`apps/control/src/main.ts`): *-process.json records, retention and doctor keep naming
 * that, whichever form actually runs.
 */

export const tsxLoaderOf=(root:string)=>join(root,'node_modules','tsx','dist','loader.mjs');
/** `x.ts` → `x.js`, `x.tsx` → `x.js`, `x.mts` → `x.mjs` (the compiled twin of a source path); other paths are returned unchanged. */
export const compiledTwin=(path:string)=>path.replace(/\.tsx?$/,'.js').replace(/\.mts$/,'.mjs');
/** The two command-line spellings of a root-relative entry. */
export const entryForms=(rel:string)=>rel.endsWith('.ts')||rel.endsWith('.tsx')?[rel,compiledTwin(rel)]:[rel];
/** Does a command line (or a path) name this entry, as TypeScript or as emitted JavaScript? */
export const entryMatches=(text:string,rel:string)=>entryForms(rel).some(form=>text.includes(form));
export const entryEndsWith=(text:string,rel:string)=>entryForms(rel).some(form=>text.endsWith('/'+form));
/** The root-relative TypeScript entry a path ends with, or null. */
export function logicalEntryOf(path:string,rels:readonly string[]):string|null{for(const rel of rels)if(entryEndsWith(path,rel))return rel;return null;}

export interface EntryCommand {
 /** `js`: emitted JavaScript with source maps; `tsx`: TypeScript through the loader. */
 form:'js'|'tsx';
 /** Node flags before the file (`--enable-source-maps`, or `--import <tsx loader>`). */
 flags:string[];
 /** The file Node runs. */
 file:string;
 /** flags + file */
 args:string[];
}

/**
 * How to start `<root>/<rel>`. `rel` is the TypeScript path. Compiled JavaScript wins when it exists, unless AGENTOS_ENTRY=tsx
 * (debugging: run the sources of a package that also carries output).
 */
export function resolveEntry(root:string,rel:string,options:{exists?:(path:string)=>boolean;env?:NodeJS.ProcessEnv}={}):EntryCommand{
 const exists=options.exists??existsSync,env=options.env??process.env;
 const js=join(root,compiledTwin(rel));
 if(compiledTwin(rel)!==rel&&env.AGENTOS_ENTRY!=='tsx'&&exists(js)){const flags=['--enable-source-maps'];return {form:'js',flags,file:js,args:[...flags,js]};}
 const file=join(root,rel),flags=['--import',tsxLoaderOf(root)];
 return {form:'tsx',flags,file,args:[...flags,file]};
}

/** The file to `import()` for a root-relative TypeScript module of a package: its emitted twin when there is one (no loader needed). */
export const loadablePath=(root:string,rel:string,exists:(path:string)=>boolean=existsSync)=>exists(join(root,compiledTwin(rel)))&&process.env.AGENTOS_ENTRY!=='tsx'?join(root,compiledTwin(rel)):join(root,rel);
