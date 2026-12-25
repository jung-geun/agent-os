import {z} from 'zod';
import type {NativeRequester,NativeRole} from '@agent-os/contracts/native-agent';

// Scheduling, not authority: a user-facing project orchestrator is interactive too.
export function interactiveRun(role:NativeRole,who:NativeRequester|null|undefined){
 return role==='main'&&who?.kind!=='automation'&&who?.kind!=='orchestrator'&&who?.kind!=='mcp';
}
export interface ForegroundPolicy {budgetMs:number;guard:boolean}
export const foregroundDefaults:ForegroundPolicy={budgetMs:10_000,guard:true};
export const foregroundFiles={budget:'native-foreground-budget.txt',guard:'native-blocking-guard.txt'};
export const budgetSeconds=z.union([z.number(),z.string().trim().regex(/^\d+$/).transform(Number)]).pipe(z.number().int().min(0).max(900));
export async function foregroundPolicy(store:{get(key:string):Promise<string|undefined>}):Promise<ForegroundPolicy>{
 const [seconds,guard]=await Promise.all([store.get(foregroundFiles.budget).catch(()=>undefined),store.get(foregroundFiles.guard).catch(()=>undefined)]);
 const parsed=budgetSeconds.safeParse(seconds);
 return {budgetMs:parsed.success?parsed.data*1000:foregroundDefaults.budgetMs,guard:guard!=='off'};
}
export const shortWait=(requested:number,policy?:ForegroundPolicy)=>Math.min(requested,policy?.budgetMs||Infinity);
export const delayAdvice='sleep으로 기다리지 마세요 — 끝나면 알려 드립니다. 완료 감지는 automation_save의 사건 트리거나 백그라운드 작업의 종료 알림을 쓰세요. 지연이 정말 필요하면 background:true로 시작하세요.';

// Intentionally not a shell interpreter. Unknown syntax falls through to the runtime budget.
// No substring search, command substitutions, redirects to arbitrary files or mixed payloads.
const duration='(\\d+(?:\\.\\d+)?)([smhd]?)';
const sleep=new RegExp('^(?:/bin/|/usr/bin/)?sleep\\s+'+duration+'$');
const units:Record<string,number>={s:1,m:60,h:3600,d:86400};
function sleepSeconds(cmd:string){const m=sleep.exec(cmd);return m?Number(m[1])*(units[m[2]??'']??1):null;}
function probe(cmd:string){
 const safe=cmd.trim().replace(/\s+(?:(?:2?>)\s*\/dev\/null|2>&1)/g,'');
 return !/[;&|<>`$()\n]/.test(safe)&&/^(?:!\s+)?(?:true|:|date(?:\s+\+[^ ]+)?|(?:test|\[\[?|pgrep|ps|stat|ls|kill\s+-0)(?:\s+[^;]+)?)$/.test(safe);
}
export function pureDelay(command:unknown):boolean{
 if(typeof command!=='string'||command.length>16000)return false;
 const cmd=command.trim().replace(/;$/,'').trim();
 const loop=/^(?:while|until)\s+([^;\n]+)[;\n]\s*do\s+([\s\S]+?)[;\n]\s*done$/.exec(cmd);
 if(loop){const body=loop[2]!.split(/[;\n]/).map(s=>s.trim()).filter(Boolean);return probe(loop[1]!)&&body.some(s=>sleepSeconds(s)!==null)&&body.every(s=>sleepSeconds(s)!==null||probe(s));}
 const sequence=cmd.split(/;|&&|\n/).map(s=>sleepSeconds(s.trim()));
 if(sequence.every((s):s is number=>s!==null))return sequence.reduce((sum,s)=>sum+s,0)>=2;
 if(/^wait(?:\s+(?:-n|\d+|%\d+|\$!|\$[a-zA-Z_]\w*))*$/.test(cmd))return true;
 if(/^timeout\s+(?:\/t\s+)?\d+(?:\s+\/nobreak)?$/i.test(cmd))return true;
 const timeout=/^timeout\s+\d+[smhd]?\s+(.+)$/.exec(cmd);if(timeout&&sleepSeconds(timeout[1]!)!==null)return true;
 const watch=/^watch(?:\s+-n\s*\d+(?:\.\d+)?)?(?:\s+(.+))?$/.exec(cmd);return !!watch&&(!watch[1]||probe(watch[1]));
}

/** Used before an approval card and at execution (after tool hooks have had their say). */
export function delayRefusal(policy:ForegroundPolicy|undefined,tool:string,input:Record<string,unknown>){
 return policy?.guard&&tool==='exec'&&input.background!==true&&input.monitor==null&&pureDelay(input.command)?delayAdvice:null;
}
