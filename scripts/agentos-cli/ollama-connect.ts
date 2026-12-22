import {parseArgs} from 'node:util';
import {z} from 'zod';
import {OLLAMA_CLOUD_URL,OLLAMA_LOCAL_URL,ollamaBillingWords,type OllamaProbeResult} from '@agent-os/contracts/ollama';
import {readKeyFile} from './model-connect.ts';

/*
 * `agentos model ollama …`: Ollama Cloud (API key) and local Ollama servers (address) from the terminal (docs/ollama.md). Talks to the
 * running Control's owner CLI routes (/api/cli/ollama*, loopback + CLI token). The key/token is read from an owner-owned 0600 file
 * (--key-file): never an argument (ps, shell history), never printed.
 */
export const ollamaUsage=`agentos model ollama — Ollama 연결 (Cloud API 키 / 로컬·LAN 서버)

  agentos model ollama list [--refresh] [--json]       연결된 Ollama와 서버의 모델 목록
  agentos model ollama probe --cloud --key-file FILE   연결하지 않고 시험 (모델 목록 읽기)
  agentos model ollama probe --local [--url 주소] [--key-file FILE]
  agentos model ollama connect --cloud --key-file FILE [--name 이름]
  agentos model ollama connect --local [--url 주소 (기본 ${OLLAMA_LOCAL_URL})] [--key-file FILE (프록시 Bearer 토큰, 선택)] [--name 이름]
  agentos model ollama refresh ID                      서버에서 모델 목록 다시 읽기
  옵션: --home PATH, --json
Cloud는 ${OLLAMA_CLOUD_URL} 고정입니다. FILE은 본인 소유 0600 일반 파일(절대 경로)이어야 합니다. Control이 실행 중이어야 합니다.`;

export interface OllamaCliIo {out:(text:string)=>void;err:(text:string)=>void}
export interface OllamaCliDeps {home:string;io:OllamaCliIo;call?:((method:'GET'|'POST',path:string,body?:unknown)=>Promise<unknown>)|undefined}
const Any=z.unknown();
async function defaultCall(home:string){
 const {ControlClient}=await import('./client.ts');
 const {endpoint}=await ControlClient.forHome(home);
 const client=new ControlClient(endpoint.port,endpoint.token,150_000,home);
 return (method:'GET'|'POST',path:string,body?:unknown)=>client.call(method,path,Any,body);
}
const clean=(text:string,secret?:string)=>(secret?text.split(secret).join('[가림]'):text).slice(0,600);

function probeLines(result:OllamaProbeResult):string{
 const head=(result.ok?'연결됨':result.reachable?'서버에는 닿았지만 쓸 수 없습니다':'연결 실패')+' · '+result.url+(result.version?' · Ollama '+result.version:'')+(result.reachable?' · 모델 '+result.modelCount+'개':'')+(result.ms!==undefined?' · '+result.ms+'ms':'');
 const lines=[head];
 if(result.failure)lines.push('  '+result.failure.message,'  → '+result.failure.hint);
 for(const model of result.models.slice(0,40))lines.push('  '+model.id+(model.embeddingOnly?' (임베딩 전용)':'')+' · 도구 '+(model.tools===true?'✓':model.tools===false?'✗':'?')+' · '+ollamaBillingWords[model.billing]+model.warnings.map(text=>'\n    ⚠ '+text).join(''));
 return lines.join('\n');
}

export async function ollamaCommand(argv:string[],deps:OllamaCliDeps):Promise<number>{
 const {io}=deps;
 let parsed;
 try{parsed=parseArgs({args:argv,allowPositionals:true,strict:true,options:{home:{type:'string'},cloud:{type:'boolean'},local:{type:'boolean'},url:{type:'string'},'key-file':{type:'string'},name:{type:'string'},refresh:{type:'boolean'},json:{type:'boolean'},help:{type:'boolean',short:'h'}}});}
 catch{io.err('지원하지 않는 옵션이거나 옵션 값이 빠졌습니다. 키를 인자로 입력하지 마세요.\n\n'+ollamaUsage);return 2;}
 const {values,positionals}=parsed,action=positionals[0];
 if(values.help||!action){io.out(ollamaUsage);return action||values.help?0:2;}
 let secret:string|undefined;
 try{
  if(!['list','probe','connect','refresh'].includes(action)){io.err('알 수 없는 명령입니다.\n\n'+ollamaUsage);return 2;}
  const call=deps.call??await defaultCall(deps.home);
  const json=(value:unknown)=>io.out(JSON.stringify(value,null,2));
  if(action==='list'){
   const answer=await call('GET','/api/cli/ollama'+(values.refresh?'?refresh=1':'')) as {items:{id:string;label:string;providerId:string;status?:OllamaProbeResult&{cached:boolean};error?:string}[]};
   if(values.json)json(answer);
   else io.out(answer.items.length?answer.items.map(item=>item.id+'  '+item.label+'  ('+item.providerId+')\n'+(item.status?probeLines(item.status).replace(/^/gm,'  '):'  '+(item.error??'상태 없음'))).join('\n'):'Ollama 연결이 없습니다. agentos model ollama connect --help');
   return 0;
  }
  if(action==='refresh'){
   if(!positionals[1])throw new Error('연결 id를 주세요: agentos model ollama refresh ID');
   const status=await call('POST','/api/cli/ollama/'+encodeURIComponent(positionals[1])+'/refresh',{}) as OllamaProbeResult;
   if(values.json)json(status);else io.out(probeLines(status));
   return status.ok?0:1;
  }
  if(positionals.length!==1)throw new Error('인자가 너무 많습니다');
  if(values.cloud===values.local)throw new Error('--cloud 또는 --local 중 하나를 고르세요');
  const kind=values.cloud?'cloud':'local';
  if(kind==='cloud'&&values.url)throw new Error('Ollama Cloud는 주소를 받지 않습니다 (고정: '+OLLAMA_CLOUD_URL+')');
  if(kind==='cloud'&&!values['key-file'])throw new Error('--key-file 을 주세요 (Ollama Cloud API 키가 든 0600 파일)');
  if(values['key-file'])secret=await readKeyFile(values['key-file']);
  const body={kind,...values.url?{url:values.url}:{},...secret?{token:secret}:{},...action==='connect'&&values.name?{name:values.name}:{}};
  if(action==='probe'){
   const result=await call('POST','/api/cli/ollama/probe',body) as OllamaProbeResult;
   if(values.json)json(result);else io.out(probeLines(result));
   return result.ok?0:1;
  }
  const result=await call('POST','/api/cli/ollama/connect',body) as {connection:{id:string;label:string;providerId:string};replaced:boolean;probe:OllamaProbeResult;models:number;warnings:string[]};
  if(values.json)json(result);
  else io.out('Ollama 연결을 '+(result.replaced?'갱신':'추가')+'했습니다: '+result.connection.label+' ('+result.connection.providerId+', '+result.connection.id+') · 모델 '+result.models+'개\n'+probeLines(result.probe)+result.warnings.map(text=>'\n주의: '+text).join(''));
  return 0;
 }catch(error){io.err('agentos model ollama: '+clean(error instanceof Error?error.message:String(error),secret));return 1;}
 finally{secret=undefined;}
}
