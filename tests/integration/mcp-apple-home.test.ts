import {existsSync} from 'node:fs';
import {writeFile} from 'node:fs/promises';
import {describe,expect,it} from 'vitest';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';
import {AppleHome,MAX_OUTPUT_BYTES,type ShortcutsRunner} from '../../apps/control/src/mcp-builtin/apple-home-core.ts';
import {builtinMcpCommand} from '../../apps/control/src/mcp-builtin/index.ts';

const ok=(stdout='')=>({code:0,stdout,stderr:'',timedOut:false});
function fake(handler?:(args:string[])=>Promise<ReturnType<typeof ok>>|ReturnType<typeof ok>){
 const calls:string[][]=[];
 const runner:ShortcutsRunner=async args=>{
  calls.push(args);
  if(handler)return handler(args);
  return args[0]==='list'?ok('조명 켜기\n영화 모드\n; rm -rf ~\n'):ok();
 };
 return {calls,runner};
}
const make=(runner:ShortcutsRunner,folder?:string)=>new AppleHome({runner,folder,platform:'darwin',binaryExists:async()=>true});

describe('apple-home 단위',()=>{
 it('목록과 폴더 인자',async()=>{
  const f=fake();
  expect((await make(f.runner).list()).items).toEqual(['조명 켜기','영화 모드','; rm -rf ~']);
  await make(f.runner).list({folders:true});
  await make(f.runner).list({folder:'집'});
  expect(f.calls).toEqual([['list'],['list','--folders'],['list','--folder-name','집']]);
 });
 it('실행: 인자 배열, 입력 파일, 출력 읽기, 임시 파일 삭제',async()=>{
  let inPath='';
  const f=fake(async args=>{
   if(args[0]==='list')return ok('영화 모드\n; rm -rf ~\n');
   inPath=args[args.indexOf('--input-path')+1];
   await writeFile(args[args.indexOf('--output-path')+1],'완료');
   return ok();
  });
  const out=await make(f.runner).run({name:'영화 모드',input:'hi'});
  expect(out.output).toBe('완료');
  expect(f.calls[1].slice(0,2)).toEqual(['run','영화 모드']);
  expect(inPath).toMatch(/input\.txt$/);expect(existsSync(inPath)).toBe(false);
  await make(f.runner).run({name:'; rm -rf ~'});
  expect(f.calls.at(-1)![1]).toBe('; rm -rf ~');
 });
 it('폴더 제한·없는 이름·대시 이름 거절',async()=>{
  const f=fake();
  const home=make(f.runner,'집');
  await expect(home.run({name:'다른'})).rejects.toThrow('폴더 "집" 안에 없습니다');
  await expect(home.list({folder:'회사'})).rejects.toThrow('허용 범위');
  expect((await home.list({folders:true})).items).toEqual(['집']);
  expect(f.calls[0]).toEqual(['list','--folder-name','집']);
  await expect(make(f.runner).run({name:'-h'})).rejects.toThrow('"-"');
  expect(f.calls.some(c=>c[0]==='run')).toBe(false);
 });
 it('시간 제한·종료 코드·stderr 문구, 출력 상한',async()=>{
  const run=(res:object,out?:string)=>make(fake(async args=>args[0]==='list'?ok('a\n'):{...ok(),...res} as never).runner).run({name:'a'});
  await expect(run({code:null,timedOut:true})).rejects.toThrow('시간 제한');
  await expect(run({code:1,stderr:'Error: boom'})).rejects.toThrow(/종료 코드 1\nError: boom/);
  const big=await make(fake(async args=>{
   if(args[0]==='list')return ok('a\n');
   await writeFile(args[args.indexOf('--output-path')+1],'x'.repeat(MAX_OUTPUT_BYTES+10));return ok();
  }).runner).run({name:'a'});
  expect(big.truncated).toBe(true);expect(big.output.length).toBe(MAX_OUTPUT_BYTES);
 });
 it('동시 실행 1개·입력 상한·플랫폼',async()=>{
  let release=()=>{};
  const f=fake(args=>args[0]==='list'?ok('a\n'):new Promise(r=>{release=()=>r(ok())}));
  const home=make(f.runner);
  const first=home.run({name:'a'});
  await new Promise(r=>setTimeout(r,20));
  await expect(home.run({name:'a'})).rejects.toThrow('실행 중');
  release();await first;
  await expect(home.run({name:'a',input:'x'.repeat(70000)})).rejects.toThrow('너무 깁니다');
  await expect(new AppleHome({platform:'linux',runner:f.runner}).list()).rejects.toThrow('macOS');
  await expect(new AppleHome({platform:'darwin',runner:f.runner,binaryExists:async()=>false}).list()).rejects.toThrow('찾을 수 없습니다');
 });
});

describe('apple-home MCP stdio',()=>{
 it.skipIf(process.platform!=='darwin')('initialize → tools/list → list_shortcuts',async()=>{
  const cmd=builtinMcpCommand('apple-home')!;
  const client=new Client({name:'test',version:'1'});
  await client.connect(new StdioClientTransport({command:cmd.command,args:cmd.args,env:{...process.env as Record<string,string>}}));
  try{
   expect(client.getServerVersion()?.name).toBe('agentos-apple-home');
   const tools=(await client.listTools()).tools;
   expect(tools.map(t=>t.name).sort()).toEqual(['list_shortcuts','run_shortcut']);
   expect(tools.find(t=>t.name==='list_shortcuts')!.annotations?.readOnlyHint).toBe(true);
   const run=tools.find(t=>t.name==='run_shortcut')!;
   expect(run.annotations).toMatchObject({readOnlyHint:false,destructiveHint:false});
   expect(run.description).toContain('홈 제어');
   const res=await client.callTool({name:'list_shortcuts',arguments:{}});
   expect(res.isError).toBeFalsy();
   expect(JSON.stringify(res.content)).toContain('단축어');
  }finally{await client.close()}
 },30_000);
});
