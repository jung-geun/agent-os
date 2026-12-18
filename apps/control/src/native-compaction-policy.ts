import type {AgentMessage} from '@earendil-works/pi-agent-core';
import {AppError} from '@agent-os/contracts';
import {messageTokens,planCut,type Compaction} from './native-compaction.ts';

/*
 * Compaction policy beyond the trigger share (`agent.compactAt`, in the agent config): how many recent turns stay unsummarized, the
 * shape of the summary, and whether a context-overflow error from the provider is answered by one compaction and a retry.
 * Files the agent read and changed are tracked from its tool calls and carried across compactions inside the summary text itself.
 */
type Store={get(name:string):Promise<string|undefined>;set(name:string,value:string):Promise<void>};
const file='native-compaction-policy.json';
export const compactionKeepTurnsRange={min:1,max:50} as const;
export interface CompactionPolicy {
 /** Newest user turns kept as they are; null keeps about a fifth of the window (the built-in default). */
 keepTurns:number|null;
 /** `structured`: Goal / Decisions / Progress / Remaining with the file lists; `free`: the plain summary of before. */
 format:'structured'|'free';
 /** One compaction and one retry when the provider says the context is too long. */
 retryOnOverflow:boolean;
}
export const defaultCompactionPolicy:CompactionPolicy={keepTurns:null,format:'structured',retryOnOverflow:true};

export async function readCompactionPolicy(store:Pick<Store,'get'>):Promise<CompactionPolicy>{
 try{
  const value=JSON.parse(await store.get(file)??'{}') as Partial<Record<keyof CompactionPolicy,unknown>>;
  const turns=value.keepTurns;
  return {
   keepTurns:typeof turns==='number'&&Number.isInteger(turns)&&turns>=compactionKeepTurnsRange.min&&turns<=compactionKeepTurnsRange.max?turns:null,
   format:value.format==='free'?'free':'structured',
   retryOnOverflow:value.retryOnOverflow!==false,
  };
 }catch{return {...defaultCompactionPolicy};}
}
async function patch(store:Store,change:Partial<CompactionPolicy>){await store.set(file,JSON.stringify({...await readCompactionPolicy(store),...change}));}
const invalid=(message:string)=>new AppError('invalid_input',message,422);

/** Rows for the agentos_settings catalogue (spread into its list). */
export function compactionPolicySettingRows(store:Store){
 return [
  {key:'agent.compactKeepTurns',group:'에이전트',description:'자동·수동 압축 때 요약하지 않고 그대로 두는 최근 사용자 턴 수. null이면 컨텍스트 창의 약 20%. 다음 실행부터 적용.',
   values:compactionKeepTurnsRange.min+' ~ '+compactionKeepTurnsRange.max+' (턴) 또는 null',who:'manager' as const,
   read:async()=>(await readCompactionPolicy(store)).keepTurns,
   parse:(input:unknown)=>{
    if(input===null||typeof input==='string'&&['null','기본','default',''].includes(input.trim().toLowerCase()))return null;
    const value=typeof input==='string'?Number(input.trim()):input;
    if(typeof value!=='number'||!Number.isInteger(value)||value<compactionKeepTurnsRange.min||value>compactionKeepTurnsRange.max)throw invalid(compactionKeepTurnsRange.min+'~'+compactionKeepTurnsRange.max+' 사이의 정수이거나 null이어야 합니다.');
    return value;
   },
   write:async(value:unknown)=>patch(store,{keepTurns:value as number|null})},
  {key:'agent.compactFormat',group:'에이전트',description:'압축 요약의 형식. structured: 목표·결정·진행·남은 일 + 읽은/수정한 파일 목록. free: 자유 형식.',values:'structured | free',who:'manager' as const,
   read:async()=>(await readCompactionPolicy(store)).format,
   parse:(input:unknown)=>{const value=typeof input==='string'?input.trim().toLowerCase():input;if(value!=='structured'&&value!=='free')throw invalid('structured 또는 free여야 합니다.');return value;},
   write:async(value:unknown)=>patch(store,{format:value as 'structured'|'free'})},
  {key:'agent.compactRetryOnOverflow',group:'에이전트',description:'모델이 컨텍스트 초과 오류를 내면 한 번 압축한 뒤 같은 요청을 다시 보냅니다.',values:'true | false',who:'manager' as const,
   read:async()=>(await readCompactionPolicy(store)).retryOnOverflow,
   parse:(input:unknown)=>{if(input===true||input==='true')return true;if(input===false||input==='false')return false;throw invalid('true 또는 false여야 합니다.');},
   write:async(value:unknown)=>patch(store,{retryOnOverflow:value as boolean})},
 ];
}

/** A provider error that says the request did not fit the model's context window. */
export const contextOverflow=/prompt is too long|context[ _](?:length|window)|maximum context|context_length_exceeded|exceed(?:s|ed)? (?:the )?(?:context|token)|too many tokens|input is too long|request too large|input \+ max_tokens exceed/i;
export const isContextOverflow=(text:string|undefined|null)=>typeof text==='string'&&contextOverflow.test(text);

/**
 * Where a summary ends when the owner keeps the newest `turns` user turns: the Nth user message from the end. Null (so the caller
 * falls back to the share-of-window rule) when there are not more turns than that, or the kept turns alone would fill half the window.
 */
export function planCutByTurns(messages:AgentMessage[],compaction:Compaction|null,contextWindow:number,turns:number):number|null{
 const from=compaction?.upTo??0;
 let seen=0,cut=-1;
 for(let index=messages.length-1;index>=from;index--){
  if(messages[index]!.role!=='user')continue;
  if(++seen===turns){cut=index;break;}
 }
 if(cut<=from)return null;
 let kept=0;
 for(let index=cut;index<messages.length;index++)kept+=messageTokens(messages[index]!);
 if(kept>contextWindow*0.5)return null;
 return messages.slice(from,cut).some(message=>message.role!=='system')?cut:null;
}
/** `planCut` with the owner's policy. */
export function policyCut(messages:AgentMessage[],compaction:Compaction|null,contextWindow:number,policy:CompactionPolicy):number|null{
 return (policy.keepTurns!==null?planCutByTurns(messages,compaction,contextWindow,policy.keepTurns):null)??planCut(messages,compaction,contextWindow);
}

// ---- files read and changed --------------------------------------------------------------------------------------------------

export interface TrackedFiles {read:string[];modified:string[]}
const modifying=new Set(['write_file','edit_file']),reading=new Set(['read_file']);
const maxFiles=60;
type Block={type:string;text?:string;name?:string;arguments?:unknown};
const blocksOf=(message:AgentMessage):Block[]=>{const content=(message as {content?:unknown}).content;return typeof content==='string'?[{type:'text',text:content}]:Array.isArray(content)?content as Block[]:[];};

const sectionTags={modified:'modified-files',read:'read-files'} as const;
/** The lists as a summary carries them, so a later compaction reads them back from the text. */
export function filesSection(files:TrackedFiles):string{
 const part=(tag:string,paths:string[])=>paths.length?'<'+tag+'>\n'+paths.slice(-maxFiles).join('\n')+'\n</'+tag+'>':'';
 const out=[part(sectionTags.modified,files.modified),part(sectionTags.read,files.read.filter(path=>!files.modified.includes(path)))].filter(Boolean).join('\n');
 return out?'\n\n## 수정한 파일 / 읽은 파일\n'+out:'';
}
function parseSection(text:string,tag:string):string[]{
 const match=new RegExp('<'+tag+'>\\n([\\s\\S]*?)\\n</'+tag+'>').exec(text);
 return match?match[1]!.split('\n').map(line=>line.trim()).filter(Boolean):[];
}
const add=(list:string[],path:string)=>{const at=list.indexOf(path);if(at>=0)list.splice(at,1);list.push(path);};
/**
 * Files the conversation read and changed: from the tool calls in `messages` and from the lists an earlier summary carried (the
 * summary note of a transcript that was compacted before, or `previous`). Newest last.
 */
export function trackFiles(messages:readonly AgentMessage[],previous?:string):TrackedFiles{
 const files:TrackedFiles={read:[],modified:[]};
 const absorb=(text:string)=>{for(const path of parseSection(text,sectionTags.read))add(files.read,path);for(const path of parseSection(text,sectionTags.modified))add(files.modified,path);};
 if(previous)absorb(previous);
 for(const message of messages){
  for(const block of blocksOf(message)){
   if(block.type==='text'&&message.role==='user'&&block.text?.startsWith('[AgentOS 컨텍스트 요약]'))absorb(block.text);
   if(block.type!=='toolCall'||!block.name)continue;
   const path=(block.arguments as {path?:unknown}|undefined)?.path;
   if(typeof path!=='string'||!path||path.length>500)continue;
   if(modifying.has(block.name))add(files.modified,path);
   else if(reading.has(block.name))add(files.read,path);
  }
 }
 files.read=files.read.slice(-maxFiles);files.modified=files.modified.slice(-maxFiles);
 return files;
}

/** Instructions that give the summary the structure of `policy.format`; empty for `free`. */
export const structuredInstruction='\n\nWrite the summary in exactly these Markdown sections, in the language the conversation uses (Korean headings): "## 목표" (what the user wants and how the request changed), "## 결정" (decisions with their reasons, constraints, what failed), "## 진행 상황" (the current state of the work), "## 남은 일" (the next steps and open questions). Do not write a section about files: the lists of files read and changed are added to the summary separately.';
