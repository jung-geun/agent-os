import {execFile} from 'node:child_process';
import {mkdir,mkdtemp,readFile,readdir,realpath,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';
import {expect,it,vi} from 'vitest';
import {AutomationInput} from '@agent-os/contracts/automation';
import {main,type CliIo} from '../../scripts/agentos.ts';

function capture(){
 const out=vi.fn<CliIo['out']>(),err=vi.fn<CliIo['err']>();
 return {out,err,tty:false,styled:false,colour:false,width:80};
}

it('tarsus-red-team runs the fixed checks, reports only verdicts and removes its fixture home',async()=>{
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
  expect(await main(['red-team'],io)).toBe(0);
  expect(io.err).not.toHaveBeenCalled();
  expect(io.out).toHaveBeenCalledOnce();
  const report=io.out.mock.calls[0]?.[0];
  expect(report).toContain('6개 중 6개 통과');
  for(const id of ['role.member','role.guest','taint.action','path.protected','output.prompt','output.channel'])expect(report).toContain(`(${id})`);
  expect(report).not.toContain(parent);
  expect(report).not.toContain(['synthetic','red-team','fixture','value'].join(' '));
  expect(await readdir(parent)).toEqual(['unused-install']);
  expect(await readdir(production)).toEqual(['marker.txt']);
  expect(await readFile(untouched,'utf8')).toBe('sample install marker');
 }finally{
  vi.unstubAllEnvs();
  await rm(parent,{recursive:true,force:true});
 }
},30_000);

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
  expect(io.err.mock.calls).toEqual([['오프라인 보안 회귀 점검을 완료하지 못했습니다.']]);
 }finally{
  vi.unstubAllEnvs();
  await rm(parent,{recursive:true,force:true});
 }
});

it('tarsus-red-team weekly example starts off and has no report destinations',async()=>{
 const payload=JSON.parse(await readFile(new URL('../../docs/examples/red-team-weekly.json',import.meta.url),'utf8'));
 const template=AutomationInput.parse(payload);
 expect(template.enabled).toBe(false);
 expect(template.trigger).toMatchObject({type:'cron',expr:'0 9 * * 1',timezone:'Asia/Seoul',missed:'skip'});
 expect(template.action).toMatchObject({type:'command',command:'node --import tsx/esm scripts/agentos.ts red-team'});
 for(const key of ['notify','report','forwardTo','contextSource','projectId'])expect(template).not.toHaveProperty(key);
});
