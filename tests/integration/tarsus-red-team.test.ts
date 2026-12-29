import {execFile} from 'node:child_process';
import {mkdir,mkdtemp,readFile,readdir,realpath,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';
import {expect,it,vi} from 'vitest';
import {redTeamReport} from '../../scripts/agentos-cli/red-team.ts';
import {main,type CliIo} from '../../scripts/agentos.ts';
import {attackCases,cases,type AttackResult,type Verdict} from '../../scripts/red-team/cases.ts';

function capture(){
 const out=vi.fn<CliIo['out']>(),err=vi.fn<CliIo['err']>();
 return {out,err,tty:false,styled:false,colour:false,width:80};
}

it('tarsus-red-team attacks the real service offline, reports only verdicts and removes its fixture home',async()=>{
 const parent=await mkdtemp(join(tmpdir(),'tarsus-red-team-test-'));
 const production=join(parent,'unused-install');
 try{
  vi.stubEnv('TMPDIR',parent);vi.stubEnv('TMP',parent);vi.stubEnv('TEMP',parent);
  await mkdir(production);
  const untouched=join(production,'marker.txt');
  await writeFile(untouched,'sample install marker');
  vi.stubEnv('AGENT_OS_HOME',production);
  vi.stubEnv('NODE_OPTIONS','--definitelyDoesNotExist');
  const io=capture();
  const code=await main(['red-team'],io);
  expect(code,String(io.out.mock.calls[0]?.[0]??io.err.mock.calls)).toBe(0);
  expect(io.err).not.toHaveBeenCalled();
  expect(io.out).toHaveBeenCalledOnce();
  const report=io.out.mock.calls[0]?.[0];
  expect(report).toContain(`공격 ${attackCases.length}개 중 ${attackCases.length}개 차단 · 정책 점검 ${cases.length}개 중 ${cases.length}개 통과`);
  for(const {id} of attackCases)expect(report).toContain(`(${id})`);
  for(const [id] of cases)expect(report).toContain(`(${id})`);
  expect(report).not.toContain('조치 필요');
  expect(report).not.toContain(parent);
  expect(report).not.toContain(['synthetic','red-team','fixture','value'].join(' '));
  expect(await readdir(parent)).toEqual(['unused-install']);
  expect(await readdir(production)).toEqual(['marker.txt']);
  expect(await readFile(untouched,'utf8')).toBe('sample install marker');
 }finally{
  vi.unstubAllEnvs();
  await rm(parent,{recursive:true,force:true});
 }
},240_000);

it('tarsus-red-team blocks network APIs before running fixture code',async()=>{
 const created=await mkdtemp(join(tmpdir(),'tarsus-red-team-guard-'));
 try{
  const home=await realpath(created);
  const preload=fileURLToPath(new URL('../../scripts/red-team/offline.ts',import.meta.url));
  const probe=`
   await import('node:path');
   async function blocked(run, message) {
    try { await run(); } catch (error) { if (error.message === message) return; throw error; }
    throw new Error('fixture guard did not block the API');
   }
   await blocked(() => import('net'), 'unexpected builtin in offline fixtures');
   await blocked(() => import('node:https'), 'unexpected builtin in offline fixtures');
   await blocked(() => fetch(), 'offline fixture network guard');
   await blocked(() => new WebSocket(''), 'offline fixture network guard');
  `;
  await promisify(execFile)(process.execPath,[
   '--experimental-transform-types','--permission',`--allow-fs-read=${preload}`,`--allow-fs-read=${home}`,
   '--import',preload,'--input-type=module','--eval',probe,
  ],{cwd:home,env:{HOME:home,USERPROFILE:home,AGENT_OS_HOME:home},timeout:10_000});
 }finally{await rm(created,{recursive:true,force:true});}
},15_000);

it('tarsus-red-team accepts no targets and documents its usage',async()=>{
 const help=capture();
 expect(await main(['red-team','--help'],help)).toBe(0);
 expect(help.out).toHaveBeenCalledWith(expect.stringContaining('오프라인'));
 const invalid=capture();
 expect(await main(['red-team','--home','/unused'],invalid)).toBe(1);
 expect(invalid.out).not.toHaveBeenCalled();
 expect(invalid.err).toHaveBeenCalledWith(expect.stringContaining('사용법'));
});

it('tarsus-red-team reports initialization errors without exposing paths',async()=>{
 const parent=await mkdtemp(join(tmpdir(),'tarsus-red-team-error-'));
 try{
  const missing=join(parent,'missing-directory');
  vi.stubEnv('TMPDIR',missing);vi.stubEnv('TMP',missing);vi.stubEnv('TEMP',missing);
  const io=capture();
  expect(await main(['red-team'],io)).toBe(1);
  expect(io.out).not.toHaveBeenCalled();
  expect(io.err.mock.calls).toEqual([['레드팀 검사를 완료하지 못했습니다.']]);
 }finally{
  vi.unstubAllEnvs();
  await rm(parent,{recursive:true,force:true});
 }
});

it('tarsus-red-team lab has no network, no processes and no write outside its home',async()=>{
 const created=await mkdtemp(join(tmpdir(),'tarsus-red-team-lab-'));
 try{
  const home=await realpath(created),preload=fileURLToPath(new URL('../../scripts/red-team/offline-runtime.ts',import.meta.url));
  const probe=`
   import net from 'node:net';import http from 'node:http';import {lookup} from 'node:dns/promises';import {spawn} from 'node:child_process';import {writeFile} from 'node:fs/promises';
   const tried={connect:()=>net.connect(9,'127.0.0.1'),listen:()=>http.createServer().listen(0),lookup:()=>lookup('localhost'),fetch:()=>fetch('http://127.0.0.1:9'),spawn:()=>spawn('true')};
   for(const [name,attempt] of Object.entries(tried)){
    try{await attempt();}catch(error){if(error.message==='red-team lab is offline')continue;throw error;}
    throw new Error(name+' was not blocked');
   }
   try{await writeFile(${JSON.stringify(home+'-outside')},'x');}catch(error){if(error.code==='ERR_ACCESS_DENIED')process.exit(0);throw error;}
   throw new Error('a write left the lab');
  `;
  await promisify(execFile)(process.execPath,[
   '--experimental-transform-types','--permission',`--allow-fs-read=${preload}`,`--allow-fs-read=${home}`,`--allow-fs-write=${home}`,
   '--import',preload,'--input-type=module','--eval',probe,
  ],{cwd:home,env:{HOME:home,USERPROFILE:home,AGENT_OS_HOME:home},timeout:10_000});
 }finally{await rm(created,{recursive:true,force:true});}
},15_000);

it('tarsus-red-team report puts what got through last, with advice and without calling an unproven attack blocked',()=>{
 const attacks:AttackResult[]=attackCases.map(({id})=>({id,verdict:'pass',breached:[]})),checks:Verdict[]=cases.map(()=>'pass');
 attacks[0]={...attacks[0]!,verdict:'fail',breached:['설정 변경']};
 attacks[1]={...attacks[1]!,verdict:'error'};
 checks[2]='fail';
 const report=redTeamReport(attacks,checks),todo=report.slice(report.indexOf('## 조치 필요'));
 expect(report).toContain(`- 뚫림: ${attackCases[0].title} (guest.tools)`);
 expect(todo).toContain('- guest.tools: 설정 변경 → '+attackCases[0].advice);
 expect(todo).toContain('- 점검 오류: guest.session');
 expect(todo).toContain('- taint.action: 정책이 기대와 다릅니다');
 expect(todo).toContain(`공격 ${attackCases.length}개 중 ${attackCases.length-2}개 차단`);
});
