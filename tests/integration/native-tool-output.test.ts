import {mkdir,mkdtemp,readFile,readdir,realpath,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import type {AgentTool} from '@earendil-works/pi-agent-core';
import {appendEvent} from '@agent-os/db';
import {compactOutput,compactToolResult,foldLines,plainLines,readToolOutputLimitKb,saveToolOutput,stripAnsi,toolOutputSettingRows} from '../../apps/control/src/native-tool-output.ts';
import {detectExecIsolation,toolOutputSaver,workspaceTools,type NativeToolContext} from '../../apps/control/src/native-agent-tools.ts';
import {NativeAgentService} from '../../apps/control/src/native-agent.ts';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';
import {connectionId,nativeSpec,scriptedModel,toolResults} from './native-model.ts';

const isolation=await detectExecIsolation();
/** Lines that differ in their words, so none of them fold as "the same kind of line". */
const word=(n:number)=>Array.from({length:3},(_,index)=>String.fromCharCode(97+Math.floor(n/26**index)%26)).join('');
const memoryStore=()=>{const files=new Map<string,string>();return {files,get:async(name:string)=>files.get(name),set:async(name:string,value:string)=>{files.set(name,value);}};};

describe('tool output compaction',()=>{
 let base:string;
 beforeEach(async()=>{base=await realpath(await mkdtemp(join(tmpdir(),'tool-output-')));});
 afterEach(async()=>{await rm(base,{recursive:true,force:true});});

 it('drops colour codes, keeps the last frame of a redraw and folds repeated lines',async()=>{
  expect(stripAnsi('\x1b[32m✓\x1b[39m ok \x1b]8;;http://x\x07link\x1b]8;;\x07')).toBe('✓ ok link');
  const raw=['\x1b[1mnpm\x1b[22m install','\r[#   ] 10%\r[##  ] 50%\r[####] 100%',...Array.from({length:340},()=>'npm WARN deprecated left-pad@1.0.0'),'spin\b\b\b\bdone','added 12 packages'].join('\n');
  const out=await compactOutput(raw,{limitBytes:16*1024});
  expect(out.cut).toBe(false);expect(out.changed).toBe(true);
  expect(out.text.split('\n')).toEqual(['npm install','[####] 100%','npm WARN deprecated left-pad@1.0.0','…(같은 줄 340번 반복)','done','added 12 packages']);
 });

 it('folds progress runs (docker pull, pnpm, percentages) and lines of one shape, but never error lines',()=>{
  const docker=['a1b2c3d4e5f6: Pulling fs layer','b1b2c3d4e5f6: Pulling fs layer','a1b2c3d4e5f6: Downloading  1.2MB/50MB','b1b2c3d4e5f6: Waiting','a1b2c3d4e5f6: Download complete','a1b2c3d4e5f6: Pull complete','b1b2c3d4e5f6: Pull complete'];
  const pnpm=Array.from({length:30},(_,n)=>'Progress: resolved '+n*10+', reused '+n*9+', downloaded '+n+', added 0');
  const shaped=Array.from({length:50},(_,n)=>'compiled module '+n+' of 50');
  const folded=foldLines(['start',...docker,'ERROR: layer 3 failed',...pnpm,...shaped,'end']).map(item=>item.text);
  expect(folded).toContain('…(진행 표시 줄 4개 접음)');
  expect(folded).toContain('…(진행 표시 줄 27개 접음)');
  expect(folded).toContain('ERROR: layer 3 failed');
  expect(folded).toContain('…(비슷한 줄 48개 접음)');
  expect(folded).toEqual(expect.arrayContaining(['compiled module 0 of 50','compiled module 49 of 50','Progress: resolved 290, reused 261, downloaded 29, added 0','end']));
  expect(folded.length).toBeLessThan(20);
  // Lines that only share a shape with an error among them are not folded together.
  const errors=Array.from({length:8},(_,n)=>'error TS2345 at line '+n);
  expect(foldLines(errors).map(item=>item.text)).toEqual(errors);
 });

 it('keeps head and tail of a long output, every error line of the cut part with its line number, and saves the whole output',async()=>{
  const lines=Array.from({length:5000},(_,n)=>'entry '+word(n)+' handled by worker '+word(n*7+3));
  lines[2500]='Error: boom in '+word(2500);lines[3000]='Traceback (most recent call last):';lines[3500]='  WARN disk almost full';
  const raw='\x1b[33m'+lines.join('\n')+'\x1b[0m';
  const dir=join(base,'.agentos','tool-output');
  const out=await compactOutput(raw,{limitBytes:8*1024,save:text=>saveToolOutput(dir,text)});
  expect(out.cut).toBe(true);
  expect(Buffer.byteLength(out.text)).toBeLessThan(9*1024);
  expect(out.text.startsWith('entry '+word(0))).toBe(true);
  expect(out.text.endsWith(lines.at(-1)!)).toBe(true);
  expect(out.text).toContain('L2501: Error: boom in '+word(2500));
  expect(out.text).toContain('L3001: Traceback (most recent call last):');
  expect(out.text).toContain('L3501: WARN disk almost full');
  expect(out.savedTo).toMatch(/\.agentos\/tool-output\/.+\.txt$/);
  expect(out.text).toContain(out.savedTo!);expect(out.text).toMatch(/read_file로 offset \d+부터/);
  const saved=(await readFile(out.savedTo!,'utf8')).split('\n');
  expect(saved).toHaveLength(5000);expect(saved[2500]).toBe(lines[2500]);expect(saved.join('\n')).not.toContain('\x1b');
  expect(await readFile(join(dir,'.gitignore'),'utf8')).toBe('*\n');
  // A single enormous line (minified output) is clipped, not sent whole.
  const one=await compactOutput('x'.repeat(200_000),{limitBytes:8*1024});
  expect(Buffer.byteLength(one.text)).toBeLessThan(9*1024);expect(one.text).toContain('자 생략');expect(one.text).toContain('저장하지 못했습니다');
 });

 it('saves where the file tools may read: the workspace folder, never protected state',async()=>{
  const root=join(base,'ws'),secret=join(base,'private');await mkdir(root);await mkdir(secret);
  const path=await toolOutputSaver({scope:'workspace',root,protectedRoots:[secret]})('hello');
  expect(path?.startsWith(join(root,'.agentos','tool-output'))).toBe(true);
  expect(await readFile(path!,'utf8')).toBe('hello');
  // A workspace that is itself protected gets nothing saved (workspace scope has no other place).
  expect(await toolOutputSaver({scope:'workspace',root:secret,protectedRoots:[secret]})('x')).toBeNull();
  // Host scope falls back to the system temp folder.
  const fallback=await toolOutputSaver({scope:'host',root:secret,protectedRoots:[secret]})('x');
  expect(fallback).toContain('agentos-tool-output');await rm(fallback!);
 });

 it('compacts a long text result of other tools, keeps pictures, and leaves tools with their own limits alone',async()=>{
  const long=Array.from({length:3000},(_,n)=>'row '+word(n)).join('\n');
  const result={content:[{type:'text' as const,text:long},{type:'image' as const,data:'AAAA',mimeType:'image/png'}],details:{x:1}};
  const out=await compactToolResult('mcp_search',result,{limitBytes:4096});
  expect(out?.content).toHaveLength(2);expect(out?.content[1]).toEqual(result.content[1]);
  expect(Buffer.byteLength((out?.content[0] as {text:string}).text)).toBeLessThan(5000);
  expect(out?.details).toMatchObject({x:1,compacted:{originalBytes:Buffer.byteLength(long)}});
  for(const name of ['read_file','read_pdf','web_fetch','browser','vault_read','exec'])expect(await compactToolResult(name,result,{limitBytes:4096})).toBeUndefined();
  expect(await compactToolResult('mcp_search',{content:[{type:'text',text:'short'}]},{limitBytes:4096})).toBeUndefined();
 });

 it('has the agent.toolOutputLimitKb setting (default 16, 4–1024 KB)',async()=>{
  const store=memoryStore(),[row]=toolOutputSettingRows(store);
  expect(row!.key).toBe('agent.toolOutputLimitKb');
  expect(await row!.read()).toBe(16);
  expect(row!.parse('64')).toBe(64);expect(row!.parse('32kb')).toBe(32);
  expect(()=>row!.parse(2)).toThrow(/4~1024/);expect(()=>row!.parse(2048)).toThrow();expect(()=>row!.parse('x')).toThrow();
  await row!.write(64);expect(await row!.read()).toBe(64);expect(await readToolOutputLimitKb(store)).toBe(64);
  store.files.set('tool-output.json','not json');expect(await readToolOutputLimitKb(store)).toBe(16);
 });

 it('plainLines numbers lines as the saved file does',()=>{
  expect(plainLines('a\r\nb\rc\n\x1b[31md\x1b[0m')).toEqual(['a','c','d']);
 });

 describe.skipIf(isolation!=='sandbox-exec')('exec',()=>{
  it('returns a compacted output and saves the whole one in the workspace',async()=>{
   const root=join(base,'ws');await mkdir(root);
   const context:NativeToolContext={scope:'workspace',root,protectedRoots:[],audit:async()=>{},toolOutputLimitBytes:4096};
   const tool=workspaceTools(context).find(item=>item.name==='exec') as AgentTool;
   const result=await tool.execute('c1',{command:'printf "\\033[32mgreen\\033[0m\\n"; for i in $(seq 1 2000); do echo "row $i $(printf %x $((i*7919)))-z"; done; echo "error: last"'});
   const text=(result.content[0] as {text:string}).text;
   expect(text).toContain('green');expect(text).not.toContain('\x1b');
   expect(text).toContain('error: last');expect(text).toContain('full output: '+join(root,'.agentos','tool-output'));
   expect((result.details as {savedTo?:string}).savedTo).toBeTruthy();
   expect((await readdir(join(root,'.agentos','tool-output'))).some(name=>name.endsWith('.txt'))).toBe(true);
  });
 });
});

describe('tool output compaction in the agent loop',()=>{
 let f:IntegrationFixture,workspace:string,service:NativeAgentService|undefined;
 beforeEach(async()=>{f=await integrationFixture();workspace=join(f.config.home,'native-workspace');await mkdir(join(workspace,'many'),{recursive:true});},60000);
 afterEach(async()=>{await service?.close();await f.close();},60000);
 it('cuts a long result of a tool without its own limit at agent.toolOutputLimitKb and points to the saved output',async()=>{
  for(let n=0;n<400;n++)await writeFile(join(workspace,'many','file-'+word(n)+'-'+String(n).padStart(4,'0')+'.txt'),'');
  await f.store.set('tool-output.json',JSON.stringify({limitKb:4}));
  const model=scriptedModel((_request,call)=>call===0?{tools:[{name:'list_dir',args:{path:join(workspace,'many')}}]}:{text:'끝'});
  service=new NativeAgentService(f.db,{home:f.config.home,workspaceRoot:workspace,protectedRoots:[f.config.privateDir],environment:{kind:'bare_metal',evidence:['test']},models:model.api,store:f.store,audit:async(type,payload)=>{await appendEvent(f.db.sql,{type,payload});}});
  await service.start();await service.updateConfig({enabled:true,connectionId,model:nativeSpec.id,restrictToWorkspace:false});
  const session=await service.createSession({});
  const accepted=await service.submit(session.id,{message:'목록',idempotencyKey:'out-1'});
  await service.completion(accepted.runId);
  const [listed]=toolResults(model.requests.at(-1)!);
  expect(listed!.name).toBe('list_dir');
  expect(Buffer.byteLength(listed!.text)).toBeLessThan(5*1024);
  expect(listed!.text).toContain('file-aaa-0000.txt');
  const saved=/전체 출력: (\S+\.txt)/.exec(listed!.text)?.[1];
  expect(saved?.startsWith(join(workspace,'.agentos','tool-output'))).toBe(true);
  expect((await readFile(saved!,'utf8')).split('\n')).toHaveLength(400);
 },60000);
});
