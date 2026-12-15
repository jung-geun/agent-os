import {PluginStateFile,emptyPluginState,pluginSource,type PluginManifest,type PluginStateEntry} from '@agent-os/contracts/plugin';
import type {PrivateStore} from './config.ts';

/*
 * On/off state of the plugins (docs/plugins.md §4.5, work unit W2): PrivateStore `plugins-state.json` (0600, format
 * agentos-plugins-state/1). A missing file or entry means "use the manifest default" (pluginEnabled in the contract). A file that does not
 * parse is not fatal: the host starts with defaults, remembers the problem (`problem`) and overwrites the file at the next change.
 */
export const pluginStateName='plugins-state.json';

export class PluginStateStore {
 private state:PluginStateFile=emptyPluginState();
 private loaded=false;
 private queue:Promise<unknown>=Promise.resolve();
 /** Why the stored file was ignored, if it was. */
 problem:string|null=null;
 constructor(private readonly store:Pick<PrivateStore,'get'|'set'>){}

 async load():Promise<PluginStateFile>{
  const text=await this.store.get(pluginStateName);
  this.loaded=true;this.problem=null;
  if(text===undefined){this.state=emptyPluginState();return this.state;}
  let value:unknown;
  try{value=JSON.parse(text);}catch{this.problem=pluginStateName+'가 올바른 JSON이 아니어서 기본값으로 시작했습니다.';this.state=emptyPluginState();return this.state;}
  const parsed=PluginStateFile.safeParse(value);
  if(!parsed.success){this.problem=pluginStateName+' 형식이 올바르지 않아 기본값으로 시작했습니다: '+parsed.error.issues.slice(0,3).map(i=>i.path.join('.')+' '+i.message).join('; ');this.state=emptyPluginState();return this.state;}
  this.state=parsed.data;return this.state;
 }
 entry(id:string):PluginStateEntry|undefined{return Object.prototype.hasOwnProperty.call(this.state.plugins,id)?this.state.plugins[id]:undefined;}
 snapshot():PluginStateFile{return structuredClone(this.state);}

 /** Records the owner's choice for a first-party plugin; writes are serialized so concurrent toggles never lose an entry. */
 async setEnabled(manifest:PluginManifest,enabled:boolean,changedBy:string,now=new Date()):Promise<PluginStateEntry>{
  const run=this.queue.then(async()=>{
   if(!this.loaded)await this.load();
   const previous=this.entry(manifest.id);
   const entry:PluginStateEntry={...previous,enabled,source:pluginSource(manifest),version:previous?.version??'builtin',changedAt:now.toISOString(),changedBy:changedBy.slice(0,120)};
   const next:PluginStateFile={...this.state,plugins:{...this.state.plugins,[manifest.id]:entry}};
   PluginStateFile.parse(next);
   await this.store.set(pluginStateName,JSON.stringify(next,null,1)+'\n');
   this.state=next;this.problem=null;
   return entry;
  });
  this.queue=run.catch(()=>undefined);
  return run;
 }
}
