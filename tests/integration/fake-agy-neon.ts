import {chmod,mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {neonModelId} from '@agent-os/contracts/antigravity-gemini';
import type {NeonPlan} from '@agent-os/contracts/neon-plan';
import {AntigravityModelConnectionService} from '../../apps/control/src/antigravity-model-connections.ts';

/*
 * A FAKE `agy` for the Neon plans (the real CLI is never run). Its n-th run prints the file reply-<n>, else reply, and leaves its
 * arguments, environment and folder beside itself; `help` is what `--help` prints; `signed-out`, `quota`, `hang` are marker files.
 */
const script=`#!/bin/sh
d="\${0%/*}"
echo "$1" >> "$d/calls.txt"
case "$1" in
 --version) echo "1.6.2"; exit 0;;
 --help) /bin/cat "$d/help"; exit 0;;
 login) if [ -f "$d/signed-out" ]; then echo "Error: not signed in" >&2; exit 1; fi; exit 0;;
 models) /bin/cat "$d/models"; exit 0;;
esac
if [ -f "$d/signed-out" ]; then echo "Error: not signed in" >&2; exit 1; fi
echo run >> "$d/runs.txt"
n=$(/usr/bin/wc -l < "$d/runs.txt" | /usr/bin/tr -d ' ')
printf '%s\\n' "$@" > "$d/args-$n.txt"; /usr/bin/env > "$d/env.txt"; pwd > "$d/cwd.txt"; /bin/ls -A > "$d/ls.txt"
if [ -f "$d/hang" ]; then exec /bin/sleep 30; fi
if [ -f "$d/quota" ]; then echo '{"status":"ERROR","response":"","error":"RESOURCE_EXHAUSTED: quota exceeded"}'; exit 1; fi
if [ -f "$d/reply-$n" ]; then /bin/cat "$d/reply-$n"; else /bin/cat "$d/reply"; fi
`;
export const fullHelp=`Usage: agy [flags]
  --json-schema string   JSON schema of the answer
  --mode string          Mode of the run
                         (accept-edits, auto, plan)
  --model string         Model
  --sandbox              Run in a sandbox
`;
export const examplePlan:NeonPlan={nodes:[
 {id:'survey',title:'현재 구조 조사',task:'인증 모듈의 파일과 호출 관계를 정리한다.',role:'task',dependsOn:[],check:'정리한 표에 모든 진입점이 있다.'},
 {id:'api',title:'API 바꾸기',task:'세션 API를 새 형식으로 바꾼다.',role:'coding',dependsOn:['survey'],check:'단위 테스트가 통과한다.'},
 {id:'web',title:'화면 바꾸기',task:'로그인 화면을 새 API에 맞춘다.',role:'coding',dependsOn:['survey'],check:'브라우저 테스트가 통과한다.'},
 {id:'verify',title:'통합 확인',task:'전체 테스트를 실행한다.',role:'coding',dependsOn:['api','web'],check:'전체 테스트 실패가 0개다.'},
],assumptions:['기존 세션은 유지한다.'],risks:['다른 클라이언트가 옛 API를 쓸 수 있다.']};
/** What `--output-format json` prints: one envelope, over several lines. */
export const envelope=(response:string,usage:unknown={total_tokens:321})=>JSON.stringify({conversation_id:'c',status:'SUCCESS',response,...usage?{usage}:{}},null,1);

export async function fakeNeonCli(options:{models?:string;runTimeoutMs?:number}={}){
 const dir=await mkdtemp(join(tmpdir(),'agy-neon-')),root=await mkdtemp(join(tmpdir(),'agy-neon-root-'));
 const put=(name:string,text='')=>writeFile(join(dir,name),text),read=(name:string)=>readFile(join(dir,name),'utf8').catch(()=>'');
 await put('agy',script);await chmod(join(dir,'agy'),0o755);
 await put('help',fullHelp);await put('models',options.models??'gemini-3.5-pro\n'+neonModelId+'\n');await put('reply',envelope(JSON.stringify(examplePlan)));
 const service=new AntigravityModelConnectionService(join(root,'model-providers'),{antigravity:{binaryPath:join(dir,'agy'),home:root,pathEnv:dir,...options.runTimeoutMs?{runTimeoutMs:options.runTimeoutMs}:{}}});
 return {
  service,put,read,remove:(name:string)=>rm(join(dir,name),{force:true}),
  connect:()=>service.connectAntigravity({name:'내 Antigravity'}),
  runs:async()=>(await read('runs.txt')).split('\n').filter(Boolean).length,
  calls:async()=>(await read('calls.txt')).split('\n').filter(Boolean),
  close:async()=>{await service.close();await rm(dir,{recursive:true,force:true});await rm(root,{recursive:true,force:true});},
 };
}
