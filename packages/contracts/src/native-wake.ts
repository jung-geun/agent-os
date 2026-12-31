import {z} from 'zod';

/*
 * Why a conversation works on without a message of a person (docs/background-work.md): recorded with the run it started or was put into
 * (`run.queued` / `run.steered` payload `wake`), and shown by every surface as one line instead of AgentOS's own notice text.
 */
export const NativeWake=z.object({
 kind:z.enum(['job','agent','monitor','hook','schedule','restart','notice']),
 /** The job, sub-agent, hook or automation; masked, one line. */
 name:z.string().max(120).optional(),
});
export type NativeWake=z.infer<typeof NativeWake>;

/** Wakes started by AgentOS itself that may finish quietly, unlike schedules and restarts. */
export function isQuietWake(wake:NativeWake|null|undefined):boolean{
 return !!wake&&(wake.kind==='monitor'||wake.kind==='job'||wake.kind==='agent'||wake.kind==='hook'||wake.kind==='notice');
}

/** The whole reply (whitespace aside), never a chat message. */
export const quietReply='NO_REPLY';
/** Without the control word on a last line of its own, after other words: those stay, the word is never shown. Mentions inside a line stay. */
export const dropQuietLine=(text:string)=>text.replace(/\s*\n[ \t]*NO_REPLY\s*$/,'');
/** How much of a streamed text can be shown now: a last line that may still become the control word waits. */
export function quietLineStart(text:string):number{
 const tail=/\n\s*([A-Z_]*)\s*$/.exec(text);
 return tail&&quietReply.startsWith(tail[1]!)?tail.index:text.length;
}
export const quietWakeInstruction='필요한 일이 있으면 하세요. 이 이벤트로 시작한 실행에서 소유자가 새로 알아야 하거나 결정해야 할 일이 없으면 NO_REPLY만 답하세요. 그 외에는 새로 알릴 내용만 쓰고 이전 보고는 반복하지 마세요.';

/** Empty text is reserved for a successful silent wake; null is an ordinary missing answer. */
export function isQuietCompletion(run:{state:string;finalText:string|null;question?:string|null;ask?:unknown;quiet?:boolean}):boolean{
 return run.state==='succeeded'&&(run.finalText===null||run.finalText==='')&&(run.quiet??run.finalText==='')&&!run.question&&!run.ask;
}

const said:Record<NativeWake['kind'],[started:string,working:string]>={
 job:['백그라운드 작업이 끝나 다시 시작했습니다','백그라운드 작업이 끝났습니다'],
 agent:['하위 에이전트가 끝나 다시 시작했습니다','하위 에이전트가 끝났습니다'],
 // One word for both (owner, 2026-12-26): something the owner or the agent watches happened.
 monitor:['이벤트가 도착해 다시 시작했습니다','이벤트가 도착했습니다'],
 hook:['이벤트가 도착해 다시 시작했습니다','이벤트가 도착했습니다'],
 schedule:['예약·자동화로 시작했습니다','예약·자동화가 알렸습니다'],
 restart:['AgentOS 재시작 뒤 이어서 시작했습니다','AgentOS 재시작 소식입니다'],
 notice:['AgentOS 알림(작업 결과·보고)으로 시작했습니다','AgentOS 알림입니다'],
};
export const wakeIcons:Record<NativeWake['kind'],string>={job:'⚙️',agent:'🤖',monitor:'🔔',hook:'🔔',schedule:'⏰',restart:'🔄',notice:'⚙️'};
const oneLine=(text:string)=>text.replace(/\s+/g,' ').trim();
const clip=(text:string,max:number)=>text.length>max?text.slice(0,max-1)+'…':text;
/** "백그라운드 작업이 끝나 다시 시작했습니다 · exec "npm test"". `working`: it went into a run already at work. */
export function wakeLine(wake:NativeWake,working=false):string{
 const name=wake.name?clip(oneLine(wake.name),80):'';
 return said[wake.kind][working?1:0]+(name?' · '+name:'');
}
export function makeWake(kind:NativeWake['kind'],name?:string|null):NativeWake{
 const line=clip(oneLine(name??''),120);
 return {kind,...line?{name:line}:{}};
}
/** The recorded reason, or for a run from before it was recorded what its sender ("AgentOS") says; null: a person's message. */
export function wakeOf(value:unknown,sender:unknown,text:string):NativeWake|null{
 const parsed=NativeWake.safeParse(typeof value==='string'?safeJson(value):value);
 if(parsed.success)return parsed.data;
 if(sender!=='AgentOS'||!text.startsWith('[AgentOS]'))return null;
 return {kind:text.startsWith('[AgentOS] 소유자의 백그라운드 훅')?'hook':/^\[AgentOS\] 분리 실행한 백그라운드/.test(text)?'job':/^\[AgentOS\] 분리 실행한 하위/.test(text)?'agent':'notice'};
}
const safeJson=(text:string):unknown=>{try{return JSON.parse(text);}catch{return null;}};
/** What a notice reports, without AgentOS's instructions to the model (its first line) and the tool-result boundary. */
export function wakeReport(text:string):string{
 const lines=text.replace(/\r/g,'').split('\n');
 const body=lines[0]?.startsWith('[AgentOS]')?lines.slice(1):lines;
 return body.filter(line=>!line.startsWith('[AgentOS] 모니터 ')&&!/^[\u27ea\u27e6]\/?tool-result\b.*[\u27eb\u27e7]$/.test(line.trim())).join('\n').trim();
}
