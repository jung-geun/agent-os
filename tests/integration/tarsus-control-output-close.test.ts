import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {describe,expect,it} from 'vitest';
import {SecretVault} from '../../apps/control/src/llm-redaction.ts';
import {foldLines,plainLines} from '../../apps/control/src/output-plan.ts';
import {replaceValues} from '../../apps/control/src/secret-patterns.ts';
import {slowStepMs,timedStep} from '../../apps/control/src/slow-step.ts';

// Built from parts: a literal placeholder here would be rewritten by the tool this file was written with.
const mark=(kind:string,n:number)=>'\u27e6'+['secret',kind,n].join(':')+'\u27e7';
const WORD=['sec','ret'].join(''),PASS=['pass','word'].join('');
const run=promisify(execFile);
/** In a process of its own: a synchronous stall or a full heap must fail the test, not the runner. */
const child=(args:string[],heap:number)=>run(process.execPath,['--max-old-space-size='+heap,'--import','tsx',...args],{timeout:15_000,killSignal:'SIGKILL',maxBuffer:64*1024});

describe('output of a finished command is masked and folded in bounded time and memory',()=>{
 it('masking again does not make the text longer, whatever the vault holds',async()=>{
  const {stdout}=await child(['tests/perf/mask-growth.ts','8'],256);
  const passes=stdout.trim().split('\n').slice(1).map(line=>(JSON.parse(line) as {chars:number}).chars);
  expect(passes).toHaveLength(8);
  expect(new Set(passes).size).toBe(1);
  expect(passes[0]).toBeLessThan(40_000);
 },20_000);

 it('a value that is a part of the placeholder syntax is masked outside placeholders only',()=>{
  const vault=new SecretVault();
  const word=vault.placeholderOf(WORD,'secret'),pass=vault.placeholderOf(PASS,'password');
  const text='a '+WORD+' b '+mark('password',77)+' c '+PASS+' d '+pass;
  const once=vault.remask(text);
  expect(once).toBe('a '+word+' b '+mark('password',77)+' c '+pass+' d '+pass);
  expect(vault.remask(once)).toBe(once);
  expect(vault.text(once)).toBe(once);
  expect(vault.restore(once).text).toBe('a '+WORD+' b '+mark('password',77)+' c '+PASS+' d '+PASS);
 });

 it('the longer value wins, text that only looks like a placeholder is still masked, and a label is used as it is',()=>{
  expect(replaceValues('xx-abcdefgh abcd',[['abcdefgh','$&'],['abcd','B']])).toBe('xx-$& B');
  const fake='\u27e6'+[WORD,'hunter-two',1].join(':')+'\u27e7';
  expect(replaceValues(fake,[['hunter-two','[x]']])).toBe(fake.replace('hunter-two','[x]'));
  expect(replaceValues('',[['','x']])).toBe('');
 });

 it.each([
  ['carriage returns',"'\\r'.repeat(120*1024)"],
  ['one run of digits',"'9'.repeat(120*1024)"],
  ['backspaces',"'a'.repeat(60*1024)+'\\b'.repeat(60*1024)"],
 ])('folds %s below the worker threshold at once',async(_name,source)=>{
  await child(['--input-type=module','-e',"const {planOutput}=await import('./apps/control/src/output-plan.ts');const t=performance.now();planOutput("+source+",16384,true);if(performance.now()-t>1500)process.exit(3);"],256);
 },20_000);

 it('draws lines as before',()=>{
  expect(plainLines('10%\r20%\r\r\nab\b\bcd\b\b\be\r\n\r\rlast\r')).toEqual(['20%','e','last']);
  const sizes=Array.from({length:6},(_,i)=>'x'+i+' 12.5 MB / 90 MB');
  expect(foldLines(sizes)).toHaveLength(4);
 });

 it('names a slow step without its content',async()=>{
  const seen:Error[]=[],listen=(warning:Error)=>{seen.push(warning);};
  process.on('warning',listen);
  const now=performance.now;let clock=0;
  try{
   performance.now=()=>clock;
   expect(timedStep('fast',()=>1)).toBe(1);
   expect(timedStep('test.step',()=>{clock+=slowStepMs;return 'private output';})).toBe('private output');
  }finally{performance.now=now;}
  await new Promise(resolve=>setImmediate(resolve));process.off('warning',listen);
  expect(seen.map(item=>item.message)).toEqual(['Slow synchronous output step: test.step (3000 ms)']);
 });
});
