import type {ComponentType} from 'react';
/*
 * Web entry points of the first-party plugins built into the web bundle (docs/plugins.md §5, loading way A).
 * A plugin adds `apps/web/src/plugins/<plugin id>/index.tsx` that exports `apps`: app name → component. The app name is the last
 * part of the manifest app id (`plugin.<id>.<name>`); the plugin's single main app (`plugin.<id>`) is named `default`.
 * Vite's import.meta.glob finds the files at build time (no vite config change); each plugin becomes its own lazy chunk.
 */
export type PluginAppComponents=Record<string,ComponentType>;
export interface PluginWebEntry{apps:PluginAppComponents}
type Loader=()=>Promise<unknown>;
const globbed=import.meta.glob('./plugins/*/index.tsx') as Record<string,Loader>;
export function entryIdOfPath(path:string):string|null{const m=/^\.\/plugins\/([^/]+)\/index\.tsx$/.exec(path);return m?m[1]!:null;}
export function buildLoaders(files:Record<string,Loader>):Map<string,Loader>{
 const map=new Map<string,Loader>();
 for(const [path,loader] of Object.entries(files)){const id=entryIdOfPath(path);if(id)map.set(id,loader);}
 return map;
}
const loaders=buildLoaders(globbed);
export function hasPluginWebEntry(pluginId:string,table:Map<string,Loader>=loaders):boolean{return table.has(pluginId);}
export function pluginWebEntryIds():string[]{return [...loaders.keys()].sort();}
/** The app name inside the plugin for an app id like `plugin.notes.board` → `board`; `plugin.notes` → `default`. */
export function appNameOf(pluginId:string,appId:string):string{
 const prefix='plugin.'+pluginId;
 return appId===prefix?'default':appId.startsWith(prefix+'.')?appId.slice(prefix.length+1):'default';
}
/** Loads the plugin's entry; resolves null when the bundle has none, rejects when the chunk fails to load or has the wrong shape. */
export async function loadPluginWebEntry(pluginId:string,table:Map<string,Loader>=loaders):Promise<PluginWebEntry|null>{
 const loader=table.get(pluginId);if(!loader)return null;
 const mod=await loader() as {apps?:unknown;default?:{apps?:unknown}};
 const apps=mod.apps??mod.default?.apps;
 if(!apps||typeof apps!=='object')throw new Error('플러그인 웹 진입점이 apps 객체를 내보내지 않습니다.');
 return {apps:apps as PluginAppComponents};
}
