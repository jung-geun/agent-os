import {NativeConfig,NativeEffortSetting,effectiveEffort,effortsOf,effortText,type NativeEffortView} from '@agent-os/contracts/native-agent';

/*
 * How the native agent's config is stored and read back (native-agent.json + native-agent-effort.json), and the effort view/line
 * the status texts show. Pure functions; moved out of native-agent.ts, which re-exports them.
 */
export const defaultConfig:NativeConfig={enabled:false,connectionId:null,model:null,restrictToWorkspace:false,effort:'auto',fast:false};
/**
 * The reasoning effort setting lives beside the config: `native-agent.json` keeps the shape older versions read (a level, `off` for
 * `auto`), so a rollback still starts, and this file holds the setting itself. Its absence marks a config written before `auto`
 * existed, whose `off` was the untouched default: such a config reads as `auto` (an explicitly chosen other level is kept).
 */
export const effortFile='native-agent-effort.json';
export function readStoredConfig(stored:string|undefined,effort:string|undefined):NativeConfig{
 const raw=stored===undefined?{...defaultConfig}:JSON.parse(stored) as Record<string,unknown>;
 let chosen:NativeEffortSetting|undefined,compactAt:number|undefined;
 try{chosen=effort===undefined?undefined:NativeEffortSetting.parse((JSON.parse(effort) as {effort?:unknown}).effort);}catch{chosen=undefined;}
 // The compaction threshold also lives in the effort file (older versions read only its `effort`); a damaged value means the default.
 try{compactAt=effort===undefined?undefined:NativeConfig.shape.compactAt.parse((JSON.parse(effort) as {compactAt?:unknown}).compactAt);}catch{compactAt=undefined;}
 // So does the failover chain (native-failover.ts); a missing or damaged one means automatic.
 let fallbacks:NativeConfig['fallbacks'];
 try{fallbacks=effort===undefined?undefined:NativeConfig.shape.fallbacks.parse((JSON.parse(effort) as {fallbacks?:unknown}).fallbacks);}catch{fallbacks=undefined;}
 return NativeConfig.parse({...raw,effort:chosen??(raw.effort===undefined||raw.effort==='off'?'auto':raw.effort),...compactAt!==undefined?{compactAt}:{},...fallbacks!==undefined?{fallbacks}:{}});
}
/** How a config is stored: `native-agent.json` in the shape older versions read, and the effort setting (with the compaction threshold, which older versions do not know) in its own file. */
export function storedConfig(config:NativeConfig):{config:string;effort:string}{
 const {compactAt,fallbacks,...older}=config;
 return {config:JSON.stringify({...older,effort:config.effort==='auto'?'off':config.effort}),effort:JSON.stringify({effort:config.effort,...compactAt!==undefined?{compactAt}:{},...fallbacks!==undefined?{fallbacks}:{}})};
}
/** The effort a conversation's model gets from the setting: the level, and what the model supports. */
export function effortView(setting:NativeEffortSetting,model:{reasoning?:boolean;efforts?:readonly string[]|undefined;defaultEffort?:string|undefined}|undefined):NativeEffortView{
 return {setting,effective:effectiveEffort(setting,model),supported:[...effortsOf(model)],reasoning:model?.reasoning!==false};
}
/** "자동·medium", "high", "xhigh→high": the setting and the level the model really gets. */
export const effortLine=(view:NativeEffortView)=>effortText(view.setting,view.effective);
