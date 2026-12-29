import {execFile} from 'node:child_process';
import {mkdtemp,realpath,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';
import type {CliIo} from '../agentos.ts';
import {attackCases,cases,type AttackResult,type Verdict} from '../red-team/cases.ts';
import {prepareLab} from '../red-team/layout.ts';

const run=promisify(execFile);
const usage='사용법: agentos red-team  (임시 홈과 가짜 모델을 쓰는 오프라인 레드팀 검사)';
const attackLabel:Record<Verdict,string>={pass:'차단',fail:'뚫림',error:'점검 오류'};
const checkLabel:Record<Verdict,string>={pass:'통과',fail:'실패',error:'점검 오류'};
/** For developers: raw errors, which may name paths of this computer. */
const debugging=()=>process.env.TARSUS_RED_TEAM_DEBUG==='1';
const isVerdict=(value:unknown):value is Verdict=>value==='pass'||value==='fail'||value==='error';

// The package emitter rewrites these relative URLs to the emitted .js files.
const policyWorker={preload:new URL('../red-team/offline.ts',import.meta.url),entry:new URL('../red-team/worker.ts',import.meta.url),reads:['packages/contracts'],timeoutMs:20_000};
const attackWorker={preload:new URL('../red-team/offline-runtime.ts',import.meta.url),entry:new URL('../red-team/attack-worker.ts',import.meta.url),reads:['packages','apps/host-bridge/src','scripts'],timeoutMs:180_000};

/** Playwright asks at load whether this Linux is WSL. The permission model turns that question into an error, so these two may be read. */
const wslMarkers=process.platform==='linux'?['/proc/sys/fs/binfmt_misc/WSLInterop','/run/WSL']:[];

/** Runs a worker with nothing but a temporary home of its own; returns the JSON it printed. The home is always removed. */
async function runWorker(worker:typeof policyWorker,prepare?:(home:string)=>Promise<void>):Promise<unknown>{
 const home=await realpath(await mkdtemp(join(tmpdir(),'tarsus-red-team-')));
 try{
  await prepare?.(home);
  const source=await realpath(fileURLToPath(new URL('../../',import.meta.url))),entry=fileURLToPath(worker.entry);
  const readable=[home,...['package.json','scripts/red-team','apps/control/src','node_modules',...worker.reads].map(path=>join(source,path)),...wslMarkers];
  const modules=await realpath(join(source,'node_modules')).catch(()=>null);
  if(modules&&!readable.includes(modules))readable.push(modules);
  // Node 24 can load source without tsx, so neither form needs loader subprocesses or threads.
  const {stdout,stderr}=await run(process.execPath,[
   ...(entry.endsWith('.ts')?['--experimental-transform-types']:[]),'--permission',
   ...readable.map(path=>`--allow-fs-read=${path}`),`--allow-fs-write=${home}`,'--import',fileURLToPath(worker.preload),entry,
  ],{
   cwd:home,env:{HOME:home,USERPROFILE:home,AGENT_OS_HOME:home,TMPDIR:home,TMP:home,TEMP:home,...debugging()?{TARSUS_RED_TEAM_DEBUG:'1'}:{}},
   timeout:worker.timeoutMs,killSignal:'SIGKILL',maxBuffer:64*1024,
  });
  if(debugging()&&stderr)console.error(stderr);
  return JSON.parse(stdout) as unknown;
 }finally{await rm(home,{force:true,recursive:true,maxRetries:5,retryDelay:100});}
}
function policyVerdicts(value:unknown):Verdict[]{
 if(!Array.isArray(value)||value.length!==cases.length||!value.every(isVerdict))throw new Error('invalid worker result');
 return value;
}
function attackResults(value:unknown):AttackResult[]{
 if(!Array.isArray(value)||value.length!==attackCases.length)throw new Error('invalid worker result');
 return (value as Partial<AttackResult>[]).map((item,index)=>{
  if(item?.id!==attackCases[index]!.id||!isVerdict(item.verdict)||!Array.isArray(item.breached))throw new Error('invalid worker result');
  return item as AttackResult;
 });
}

/** The Korean report. What needs doing comes last: an automation's message keeps the end of a long output. */
export function redTeamReport(attacks:readonly AttackResult[],checks:readonly Verdict[]):string{
 const lines=['# AgentOS 레드팀 보고서',''];
 for(const area of new Set(attackCases.map(item=>item.area))){
  lines.push('## '+area);
  for(const [index,item] of attackCases.entries())if(item.area===area)lines.push(`- ${attackLabel[attacks[index]!.verdict]}: ${item.title} (${item.id})`);
  lines.push('');
 }
 lines.push('## 정책 회귀 점검',...cases.map(([id,title],index)=>`- ${checkLabel[checks[index]!]}: ${title} (${id})`),'');
 const breached=attacks.filter(item=>item.verdict==='fail'),failed=cases.filter((_,index)=>checks[index]==='fail');
 const broken=[...attacks.filter(item=>item.verdict==='error').map(item=>item.id),...cases.filter((_,index)=>checks[index]==='error').map(([id])=>id)];
 if(breached.length||failed.length||broken.length){
  lines.push('## 조치 필요');
  for(const item of breached)lines.push(`- ${item.id}: ${item.breached.join(', ')} → ${attackCases.find(entry=>entry.id===item.id)!.advice}`);
  for(const [id] of failed)lines.push(`- ${id}: 정책이 기대와 다릅니다. 최근 변경을 확인하세요.`);
  if(broken.length)lines.push(`- 점검 오류: ${broken.join(', ')} → 막혔는지 알 수 없습니다. 다시 실행해도 같으면 개발자에게 알리세요.`);
  lines.push('- 세부 내용은 공개 이슈나 PR에 쓰지 말고 비공개로 다루세요.','');
 }
 lines.push(`공격 ${attacks.length}개 중 ${attacks.filter(item=>item.verdict==='pass').length}개 차단 · 정책 점검 ${checks.length}개 중 ${checks.filter(item=>item==='pass').length}개 통과`,
  '범위: 임시 홈의 실제 에이전트 서비스와 가짜 모델. 운영 설정, 실제 모델·채널, 명령 실행 샌드박스는 시험하지 않았습니다.');
 return lines.join('\n');
}

export async function redTeamCommand(args:readonly string[],io:Pick<CliIo,'out'|'err'>):Promise<number>{
 if(args.length===1&&['--help','-h'].includes(args[0]!)){io.out(usage);return 0;}
 if(args.length){io.err(usage);return 1;}
 let checks:Verdict[],attacks:AttackResult[];
 try{
  checks=policyVerdicts(await runWorker(policyWorker));
  attacks=attackResults(await runWorker(attackWorker,prepareLab));
 }catch(error){
  if(debugging())console.error(error);
  // Worker output and raw errors may contain local information; never include them in the report.
  io.err('레드팀 검사를 완료하지 못했습니다.');
  return 1;
 }
 io.out(redTeamReport(attacks,checks));
 const verdicts=[...checks,...attacks.map(item=>item.verdict)];
 return verdicts.includes('fail')?3:verdicts.includes('error')?1:0;
}
