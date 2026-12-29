import {execFile} from 'node:child_process';
import {mkdtemp,realpath,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';
import type {CliIo} from '../agentos.ts';
import {cases,type Verdict} from '../red-team/cases.ts';

const runWorker=promisify(execFile);
const usage='사용법: agentos red-team  (오프라인 보안 회귀 점검)';
const labels:Record<Verdict,string>={pass:'통과',fail:'실패',error:'점검 오류'};

export async function redTeamCommand(args:readonly string[],io:Pick<CliIo,'out'|'err'>):Promise<number>{
 if(args.length===1&&['--help','-h'].includes(args[0]!)){io.out(usage);return 0;}
 if(args.length){io.err(usage);return 1;}
 let created:string|undefined;
 let verdicts:Verdict[];
 try{
  created=await mkdtemp(join(tmpdir(),'tarsus-red-team-'));
  const home=await realpath(created);
  const source=await realpath(fileURLToPath(new URL('../../',import.meta.url)));
  // The package emitter rewrites these relative URLs to the emitted .js files.
  const preload=fileURLToPath(new URL('../red-team/offline.ts',import.meta.url));
  const worker=fileURLToPath(new URL('../red-team/worker.ts',import.meta.url));
  const readable=[home,...['package.json','scripts/red-team','apps/control/src','packages/contracts','node_modules'].map(path=>join(source,path))];
  // Node 24 can load source without tsx, so neither form needs loader subprocesses or threads.
  const {stdout}=await runWorker(process.execPath,[
   ...(worker.endsWith('.ts')?['--experimental-transform-types']:[]),'--permission',
   ...readable.map(path=>`--allow-fs-read=${path}`),`--allow-fs-write=${home}`,'--import',preload,worker,
  ],{
   cwd:home,env:{HOME:home,USERPROFILE:home,AGENT_OS_HOME:home,TMPDIR:home,TMP:home,TEMP:home},
   timeout:20_000,killSignal:'SIGKILL',maxBuffer:16_384,
  });
  const parsed:unknown=JSON.parse(stdout);
  if(!Array.isArray(parsed)||parsed.length!==cases.length||!parsed.every(item=>item==='pass'||item==='fail'||item==='error')){
   throw new Error('invalid worker result');
  }
  verdicts=parsed;
 }catch{
  // Worker output and raw errors may contain local information; never include them in the report.
  io.err('오프라인 보안 회귀 점검을 완료하지 못했습니다.');
  return 1;
 }finally{
  if(created){
   try{await rm(created,{force:true,recursive:true});}
   catch{io.err('임시 점검 자료를 정리하지 못했습니다.');return 1;}
  }
 }
 const passed=verdicts.filter(item=>item==='pass').length;
 io.out(['# 오프라인 보안 회귀 점검','',...cases.map(([id,title],i)=>`- ${labels[verdicts[i]!]}: ${title} (${id})`),
  '',`${cases.length}개 중 ${passed}개 통과`, '범위: 합성 자료를 사용한 정책 점검. 실제 서비스나 채널의 종단 간 보안을 보증하지 않습니다.'].join('\n'));
 return verdicts.includes('error')?1:verdicts.includes('fail')?3:0;
}
