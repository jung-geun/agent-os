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

const said:Record<NativeWake['kind'],[started:string,working:string]>={
 job:['백그라운드 작업이 끝나 다시 시작했습니다','백그라운드 작업이 끝났습니다'],
 agent:['하위 에이전트가 끝나 다시 시작했습니다','하위 에이전트가 끝났습니다'],
 monitor:['모니터에 새 출력이 있어 다시 시작했습니다','모니터에 새 출력이 있습니다'],
 hook:['훅이 깨웠습니다','훅이 알렸습니다'],
 schedule:['예약·자동화로 시작했습니다','예약·자동화가 알렸습니다'],
 restart:['AgentOS 재시작 뒤 이어서 시작했습니다','AgentOS 재시작 소식입니다'],
 notice:['AgentOS 알림(작업 결과·보고)으로 시작했습니다','AgentOS 알림입니다'],
};
export const wakeIcons:Record<NativeWake['kind'],string>={job:'⚙️',agent:'🤖',monitor:'👁️',hook:'🪝',schedule:'⏰',restart:'🔄',notice:'⚙️'};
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
 return body.filter(line=>!/^[\u27ea\u27e6]\/?tool-result\b.*[\u27eb\u27e7]$/.test(line.trim())).join('\n').trim();
}
