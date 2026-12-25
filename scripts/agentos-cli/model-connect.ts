import {gatedModel,modelAccessAction,modelAccessQuotaNotice,openAIAstra} from '@agent-os/contracts/openai-model-access';
import {constants} from 'node:fs';
import {lstat,open} from 'node:fs/promises';
import {isAbsolute,join} from 'node:path';
import {parseArgs} from 'node:util';

/*
 * `agentos model add|list`: a model connection of this AgentOS home from the terminal, without the web console. Used by the owner's other
 * AgentOS to give a remote AgentOS one API key (apps/control/src/remote-agents-models.ts: the key arrives over SSH stdin into a 0600 file,
 * this command reads that file and the remote script deletes it).
 *
 *  add: the key is read from an owner-owned 0600 regular file (--key-file, absolute path; never an argument: it would be visible in `ps`
 *       and the shell history). It is stored the way the web console's credential import stores an API key (ProviderCatalogRuntime
 *       .importCredential, method import-api_key) under <home>/private/model-providers; the provider worker checks it and lists the
 *       models. A connection with the same provider and label is replaced in place (same id, so settings pointing at it keep working).
 *       --default then sets agent.defaultModel through the running Control's owner CLI route (agentos settings), which checks the model
 *       against the connection. Works while Control runs: Control reads the connection folder on every listing.
 *  list: id, provider, label and method of every connection; never a secret.
 * Nothing prints the key; provider errors are the provider worker's fixed-word messages.
 */

export const modelUsage=`agentos model — 이 AgentOS의 모델 연결 (터미널)

  agentos model add --provider ID --key-file FILE [--label 이름] [--model 모델ID] [--default] [--json]
        API 키 연결을 추가합니다 (같은 공급자·라벨이 있으면 키만 교체). FILE은 본인 소유 0600 일반 파일(절대 경로)이어야 합니다.
        --default: 이 연결의 모델(--model, 없으면 첫 모델)을 에이전트 기본 모델로 지정합니다 (Control이 실행 중이어야 함).
  agentos model list [--json]      모델 연결 목록 (비밀값 없음)
  agentos model check CONNECTION_ID [--model 모델ID]    ${modelAccessAction} (${openAIAstra})
        ${modelAccessQuotaNotice}
  옵션: --home PATH`;

export interface ModelIo {out:(text:string)=>void;err:(text:string)=>void}
interface RuntimeLike {
 connections():Promise<{id:string;providerId:string;label:string;methodId:string;status:string}[]>;
 importCredential(input:unknown,authority:{signal?:AbortSignal;assertCurrent:()=>Promise<void>}):Promise<{id:string;providerId:string;label:string;methodId:string}>;
 models(id:string):Promise<{id:string}[]>;
 close():Promise<void>;
}
export interface ModelDeps {
 home:string;io:ModelIo;
 runtime?:(privateRoot:string)=>Promise<RuntimeLike>;
 setDefault?:(home:string,value:{connectionId:string;model:string})=>Promise<string>;
}

const ProviderId=/^[a-z0-9][a-z0-9._-]{0,127}$/;
const ModelId=/^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,199}$/;
class ModelCliError extends Error{}

/** An owner-owned 0600 regular file, opened without following links, at most 64 KB; trailing newlines removed. */
export async function readKeyFile(path:string):Promise<string>{
 if(!isAbsolute(path))throw new ModelCliError('--key-file은 절대 경로여야 합니다');
 let info;try{info=await lstat(path);}catch{throw new ModelCliError('키 파일을 찾지 못했습니다');}
 if(info.isSymbolicLink()||!info.isFile())throw new ModelCliError('키 파일은 일반 파일이어야 합니다 (심볼릭 링크 불가)');
 if(process.getuid&&info.uid!==process.getuid())throw new ModelCliError('키 파일의 소유자가 이 사용자가 아닙니다');
 if((info.mode&0o077)!==0)throw new ModelCliError('키 파일 권한은 600이어야 합니다 (그룹·다른 사용자 권한 없음)');
 const file=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW);
 try{
  const opened=await file.stat();
  if(opened.ino!==info.ino||opened.dev!==info.dev)throw new ModelCliError('키 파일이 읽는 중에 바뀌었습니다');
  if(opened.size>65536)throw new ModelCliError('키 파일이 너무 큽니다');
  const key=(await file.readFile('utf8')).replace(/[\r\n]+$/,'').trim();
  if(!key)throw new ModelCliError('키 파일이 비어 있습니다');
  if(/[\s\u0000-\u001f\u007f]/.test(key))throw new ModelCliError('키에 공백이나 제어 문자가 있습니다');
  return key;
 }finally{await file.close();}
}

async function defaultRuntime(privateRoot:string):Promise<RuntimeLike>{
 const {ProviderCatalogRuntime}=await import('@agent-os/providers');
 const {resolveSecret}=await import('../../apps/control/src/secret-ref.ts');
 return new ProviderCatalogRuntime({privateRoot,resolveSecret}) as unknown as RuntimeLike;
}
async function defaultSetDefault(home:string,value:{connectionId:string;model:string}):Promise<string>{
 const {ControlClient}=await import('./client.ts');
 const {client}=await ControlClient.forHome(home);
 const set=(await client.setSetting('agent.defaultModel',value,{reason:'agentos model add --default (원격 모델 연결)'})).message;
 // A fresh install starts with the agent switched off ("에이전트가 꺼져 있습니다", OpenStack 2026-12-14): connecting its first model
 // switches it on, as choosing a model in the web setup does. Switching on needs no confirmation (switching off does).
 const enabled=await client.setSetting('agent.enabled',true,{reason:'agentos model add --default: 첫 모델 연결 후 에이전트 켜기'}).then(result=>result.message,(error:unknown)=>'에이전트를 켜지 못했습니다: '+failure(error));
 return set+' · '+enabled;
}
/**
 * The TUI setup wizard's API key (tui-setup.ts): stored exactly as `add` stores one (same provider and label → same connection, key
 * replaced), then its models listed. The key comes from the owner's keyboard instead of a file and is never printed.
 */
export async function connectKey(home:string,provider:string,key:string,runtime?:RuntimeLike):Promise<{connectionId:string;label:string;models:string[]}>{
 if(!ProviderId.test(provider))throw new ModelCliError('공급자 id가 올바르지 않습니다');
 if(!key||/[\s\u0000-\u001f\u007f]/.test(key))throw new ModelCliError('키에 공백이나 제어 문자가 있습니다');
 const store=runtime??await defaultRuntime(join(home,'private','model-providers'));
 try{
  const label=provider;
  const existing=(await store.connections()).find(item=>item.providerId===provider&&item.label===label&&item.methodId==='import-api_key');
  const connection=await store.importCredential({format:'openclaw-auth-profiles',providerId:provider,profileId:provider+':agentos-tui',label,record:{type:'api_key',provider,key},...existing?{connectionId:existing.id}:{}},{assertCurrent:async()=>{}});
  return {connectionId:connection.id,label:connection.label,models:(await store.models(connection.id)).map(item=>item.id)};
 }catch(error){throw new ModelCliError(failure(error,key));}
 finally{if(!runtime)await store.close().catch(()=>{});}
}
/** Fixed words of an error; a provider error is already sanitized by the worker. The key is never part of any of them. */
const failure=(error:unknown,key?:string)=>{let text=error instanceof Error?error.message:String(error);if(key)text=text.split(key).join('[가림]');return text.slice(0,600);};

export async function modelCommand(argv:string[],deps:ModelDeps):Promise<number>{
 const {io}=deps;
 let parsed;
 try{parsed=parseArgs({args:argv,allowPositionals:true,strict:true,options:{home:{type:'string'},provider:{type:'string'},'key-file':{type:'string'},label:{type:'string'},model:{type:'string'},default:{type:'boolean'},json:{type:'boolean'},help:{type:'boolean',short:'h'}}});}
 catch(error){io.err(failure(error)+'\n\n'+modelUsage);return 2;}
 const {values,positionals}=parsed,action=positionals[0];
 if(values.help||!action){io.out(modelUsage);return action||values.help?0:2;}
 if(action==='check'){
  const id=positionals[1],gated=gatedModel(values.model??openAIAstra);
  if(positionals.length!==2||!id||!gated){io.err(modelUsage);return 2;}
  io.err(modelAccessQuotaNotice);
  const {ControlClient}=await import('./client.ts');
  const {endpoint}=await ControlClient.forHome(deps.home);
  const result=await new ControlClient(endpoint.port,endpoint.token,150_000,deps.home).checkModelAccess(id,gated.id);
  io.out(result.message);
  return result.state==='confirmed'?0:1;
 }
 if(positionals.length!==1||!['add','list'].includes(action)){io.err('알 수 없는 명령입니다: '+positionals.join(' ')+'\n\n'+modelUsage);return 2;}
 const privateRoot=join(deps.home,'private','model-providers');
 const runtime=await(deps.runtime??defaultRuntime)(privateRoot);
 let key:string|undefined;
 try{
  if(action==='list'){
   const items=(await runtime.connections()).map(item=>({id:item.id,providerId:item.providerId,label:item.label,methodId:item.methodId,status:item.status}));
   io.out(values.json?JSON.stringify({items},null,2):items.length?items.map(item=>item.id+'  '+item.providerId+'  '+item.label+'  ('+item.methodId+', '+item.status+')').join('\n'):'모델 연결이 없습니다.');
   return 0;
  }
  const provider=values.provider??'',label=(values.label??provider).trim().slice(0,200);
  if(!ProviderId.test(provider))throw new ModelCliError('--provider 공급자 id를 주세요 (예: openai, anthropic, google)');
  if(!values['key-file'])throw new ModelCliError('--key-file 을 주세요 (본인 소유 0600 파일)');
  if(values.model!==undefined&&!ModelId.test(values.model))throw new ModelCliError('--model 형식이 올바르지 않습니다');
  if(!label||/[\u0000-\u001f\u007f]/.test(label))throw new ModelCliError('--label 이 올바르지 않습니다');
  key=await readKeyFile(values['key-file']);
  const existing=(await runtime.connections()).find(item=>item.providerId===provider&&item.label===label&&item.methodId==='import-api_key');
  const connection=await runtime.importCredential({format:'openclaw-auth-profiles',providerId:provider,profileId:provider+':agentos-remote',label,record:{type:'api_key',provider,key},...existing?{connectionId:existing.id}:{}},{assertCurrent:async()=>{}});
  key=undefined;
  const models=(await runtime.models(connection.id)).map(item=>item.id);
  // A model the remote catalog does not offer would be refused as the default (422, 2026-12-14 "chat-latest"): the connection's
  // first model is used instead, and said so.
  const offered=values.model!==undefined&&models.includes(values.model);
  const model=offered?values.model!:models[0]??values.model??null;
  if(values.model&&!offered)io.err('주의: 이 연결의 모델 목록에 '+values.model+'이(가) 없어 '+(models[0]?models[0]+'을(를) 기본 모델로 씁니다':'기본 모델을 정하지 못합니다')+' (목록 '+models.length+'개).');
  let defaultMessage:string|null=null;
  if(values.default){
   if(!model)throw new ModelCliError('연결은 저장했지만 모델 목록이 비어 있어 기본 모델을 정하지 못했습니다');
   try{defaultMessage=await(deps.setDefault??defaultSetDefault)(deps.home,{connectionId:connection.id,model});}
   catch(error){io.err('연결은 저장했지만 기본 모델을 지정하지 못했습니다: '+failure(error)+' (Control이 실행 중인지 확인한 뒤 agentos settings agent.defaultModel 로 지정하세요)');if(values.json)io.out(JSON.stringify({connectionId:connection.id,providerId:connection.providerId,label:connection.label,replaced:Boolean(existing),models:models.length,model,defaultSet:false},null,2));return 1;}
  }
  io.out(values.json?JSON.stringify({connectionId:connection.id,providerId:connection.providerId,label:connection.label,replaced:Boolean(existing),models:models.length,model,defaultSet:Boolean(defaultMessage)},null,2)
   :(existing?'모델 연결의 키를 교체했습니다: ':'모델 연결을 추가했습니다: ')+connection.label+' ('+connection.providerId+', '+connection.id+') · 모델 '+models.length+'개'+(defaultMessage?'\n기본 모델: '+model+' — '+defaultMessage:''));
  return 0;
 }catch(error){io.err('agentos model: '+failure(error,key));return 1;}
 finally{key=undefined;await runtime.close().catch(()=>{});}
}
