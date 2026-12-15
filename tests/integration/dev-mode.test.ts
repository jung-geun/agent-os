import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import {devMode,devSettingRows} from '../../apps/control/src/dev-mode.ts';
import {runDevCommand} from '../../scripts/agentos-cli/dev.ts';

let root:string;
beforeEach(async()=>{root=await mkdtemp(join(tmpdir(),'devmode-'));});
afterEach(()=>rm(root,{recursive:true,force:true}));
const mark=()=>writeFile(join(root,'.agentos-dev'),'');

describe('devMode',()=>{
 it('source + file marker',async()=>{await mark();const r=devMode({installRoot:root,env:{},installMethod:'source'});expect(r).toMatchObject({active:true,marker:'file'});});
 it('source + env marker',()=>{expect(devMode({installRoot:root,env:{AGENTOS_DEV:'1'},installMethod:'source'})).toMatchObject({active:true,marker:'env'});});
 it('source without marker',()=>{const r=devMode({installRoot:root,env:{},installMethod:'source'});expect(r.active).toBe(false);expect(r.marker).toBeNull();expect(r.reasons[0]).toContain('표식');});
 it('npm with marker is not dev',async()=>{await mark();const r=devMode({installRoot:root,env:{},installMethod:'npm'});expect(r.active).toBe(false);expect(r.reasons).toEqual(['npm 설치라 개발 기능이 꺼져 있습니다']);});
 it('container and os',async()=>{await mark();expect(devMode({installRoot:root,env:{},installMethod:'container'}).active).toBe(false);expect(devMode({installRoot:root,env:{},installMethod:'source',edition:'os'}).active).toBe(false);});
 it('dev.enabled=false turns it off, true keeps it',async()=>{await mark();expect(devMode({installRoot:root,env:{},installMethod:'source',settings:{enabled:false}}).active).toBe(false);expect(devMode({installRoot:root,env:{},installMethod:'source',settings:{enabled:true}}).active).toBe(true);});
 it('dev.enabled=true without marker stays off',()=>{expect(devMode({installRoot:root,env:{},installMethod:'source',settings:{enabled:true}}).active).toBe(false);});
});

describe('devSettingRows',()=>{
 it('defaults to the marker, writes, asks confirmation',async()=>{
  const data=new Map<string,string>(),store={get:async(k:string)=>data.get(k),set:async(k:string,v:string)=>{data.set(k,v);}};
  const [row]=devSettingRows(store,{installRoot:root,env:{}});
  expect(row!.key).toBe('dev.enabled');expect(row!.who).toBe('owner');
  expect(await row!.read()).toBe(false);await mark();expect(await row!.read()).toBe(true);
  expect(row!.risk(false,undefined,true)).toContain('끄면');
  await row!.write(row!.parse('off'));expect(await row!.read()).toBe(false);
 });
});

describe('CLI',()=>{
 const run=async(action:'status'|'enable'|'disable',installMethod:'source'|'npm'|'container',env:NodeJS.ProcessEnv={})=>{const lines:string[]=[];const code=await runDevCommand(action,{installRoot:root,env,installMethod,out:l=>lines.push(l)});return {code,text:lines.join('\n')};};
 it('enable/disable on source',async()=>{
  expect((await run('status','source')).text).toContain('꺼짐');
  expect((await run('enable','source')).code).toBe(0);expect(existsSync(join(root,'.agentos-dev'))).toBe(true);
  expect((await run('status','source')).text).toContain('켜짐');
  expect((await run('disable','source')).code).toBe(0);expect(existsSync(join(root,'.agentos-dev'))).toBe(false);
 });
 it('refuses on npm and container',async()=>{for(const m of ['npm','container'] as const){const r=await run('enable',m);expect(r.code).toBe(1);expect(existsSync(join(root,'.agentos-dev'))).toBe(false);}});
});
