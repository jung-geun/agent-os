/**
 * The input box's "/" list: Control's built-in commands, then the user's own commands and prompt templates, then skills
 * (`/skill:name`). Both kinds come from files, so the list is read from GET /api/native-agent/commands (custom-commands.ts).
 */
export interface CustomCommandEntry{name:string;description:string;argumentHint:string;kind:'command'|'skill';scope:'global'|'project'|'skill';origin:string;displayPath:string}
export interface CustomCommandList{commands:CustomCommandEntry[];warnings:string[]}
export interface CompletionItem{name:string;args:string;description:string;kind:'builtin'|'command'|'skill'}

/** The word being typed after "/" when the draft is only that word, else undefined. Names may hold digits and `_ . : -` (`frontend:new`, `skill:pdf`). */
export const typedCommand=(draft:string)=>/^\/([A-Za-z0-9_.:-]*)$/.exec(draft)?.[1];

export function completionItems(typed:string|undefined,builtin:readonly {name:string;args:string;description:string}[],custom:readonly CustomCommandEntry[]|undefined,limit=12):CompletionItem[]{
 if(typed===undefined)return [];
 const wanted=typed.toLowerCase(),starts=(name:string)=>name.toLowerCase().startsWith(wanted);
 const own=(kind:'command'|'skill')=>(custom??[]).filter(item=>item.kind===kind&&starts(item.name)).slice(0,limit)
  .map(item=>({name:item.name,args:item.argumentHint,description:item.description||(kind==='skill'?'스킬':'사용자 명령')+' · '+item.displayPath,kind}));
 // A user's command named like a built-in that gives way to it (/review, /diff: custom-commands.ts overridableBuiltins) is the one that runs.
 const mine=new Set((custom??[]).filter(item=>item.kind==='command').map(item=>item.name));
 return [...builtin.filter(item=>starts(item.name)&&!mine.has(item.name)).map(item=>({...item,kind:'builtin' as const})),...own('command'),...own('skill')];
}
