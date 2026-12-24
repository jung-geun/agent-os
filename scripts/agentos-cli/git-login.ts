import {setTimeout as sleep} from 'node:timers/promises';
import {createInterface} from 'node:readline';
import {normalizeGitOrigin,gitSourceKindInfo} from '@agent-os/contracts/git-sources';
import {gitHostKeyAdvice,GitHostKeyCheck,gitOAuthAppRefused,gitLoginCli,gitLoginKeyTitle,gitLoginKindLabels,gitLoginKinds,GitLoginOptions,gitLoginRunning,gitLoginScopes,gitLoginStepLabels,gitLoginStepStates,GitLoginView,gitOAuthAppSetup,
 type GitLoginKind,type GitLoginMethod,type GitLoginProtocol} from '@agent-os/contracts/git-login';
import type {CliIo} from '../agentos.ts';
import {ControlError,type ControlClient} from './client.ts';
import type {Modals} from './tui-app.ts';

/*
 * Signing in to GitHub or GitLab from a terminal, the way `gh auth login` asks (docs/git-sources.md "로그인"): one flow over the dialogs of
 * the TUI (`/git`) and over numbered questions for `agentos git login`. Control does the work (apps/control/src/git-sources-login.ts); this
 * side shows the one-time code and what came of each step. A typed token is drawn as dots or not at all, and never printed.
 */
const base='/api/cli/git-logins';
export type LoginUi=Pick<Modals,'choose'|'prompt'|'confirm'|'wait'>;
/** Answers already given (command line options, the source chosen in the TUI); whatever is missing is asked. */
export interface LoginAnswers {
 source?:{id:string;kind:GitLoginKind;host:string;ssh:boolean};
 kind?:GitLoginKind;host?:string;method?:GitLoginMethod;token?:string;clientId?:string;protocol?:GitLoginProtocol;
 /** 'new', 'skip' or the path of an existing private key (its .pub is what is read). */
 key?:string;keyTitle?:string;
 /** Fields of the new source passed on as they are: name, scopes, protectedBranches, allowDevHosts, caBundle, … */
 more?:Record<string,unknown>;
}

/** Asks what is missing, runs the login and returns how it ended; null when the owner left before it started. */
export async function gitLoginFlow(ui:LoginUi,client:ControlClient,given:LoginAnswers={},pause:(ms:number)=>Promise<unknown>=ms=>sleep(ms)):Promise<GitLoginView|null>{
 const {source}=given;
 const pick=async<T>(title:string,items:{label:string;detail?:string;value:T}[],body?:string[]):Promise<T|null>=>{const index=await ui.choose({title,...body?{body}:{},items:items.map(({label,detail})=>({label,...detail?{detail}:{}}))});return index===null?null:items[index]!.value;};
 const kind=source?.kind??given.kind??await pick('어느 서비스에 로그인할까요?',gitLoginKinds.map(value=>({label:gitLoginKindLabels[value],value})));if(!kind)return null;
 const info=gitSourceKindInfo[kind];
 let host=source?.host??info.host??given.host??null;
 if(!host){host=(await ui.prompt({title:'호스트 주소',body:['예: https://'+(gitLoginCli(kind)==='gh'?'github':'gitlab')+'.example.com']}))?.trim()||null;if(!host)return null;}
 const origin=normalizeGitOrigin(host);if(!origin)throw new Error('호스트 주소는 https://호스트[:포트] 형태여야 합니다: '+host);
 const skipped=given.key==='skip'&&given.protocol==='ssh';
 const method=skipped?null:given.method??await pick<GitLoginMethod>('어떻게 로그인할까요?',[
  {label:'웹 브라우저로 로그인',detail:'일회용 코드를 브라우저에 입력',value:'device'},{label:'토큰 붙여넣기',value:'token'},{label:gitLoginCli(kind)+' CLI의 로그인 가져오기',detail:'저장된 토큰을 한 번 읽습니다',value:'import'}]);
 if(!method&&!skipped)return null;
 // The CLI's own sign-in is read only after the owner agreed to that by name (`--import` says so itself).
 if(method==='import'&&!given.method&&!await ui.confirm({title:gitLoginCli(kind)+' CLI의 로그인 가져오기',body:['이 컴퓨터의 '+gitLoginCli(kind)+'가 '+origin+'에 쓰는 토큰을 한 번 읽습니다. '+gitLoginCli(kind)+'의 로그인은 그대로 둡니다.','SSH는 공개 키를 올린 뒤 토큰을 버리고, HTTPS는 AgentOS의 비공개 폴더에 저장합니다.'],action:'가져오기'}))return null;
 const protocol:GitLoginProtocol|null=source?source.ssh?'ssh':'https':given.protocol??await pick<GitLoginProtocol>('Git 작업에 쓸 프로토콜은?',[{label:'SSH',detail:'공개 키를 계정에 등록, 로그인 토큰은 저장 안 함',value:'ssh'},{label:'HTTPS',detail:'로그인 토큰을 비공개 폴더에 저장',value:'https'}]);
 if(!protocol)return null;
 const options=await client.call('GET',base,GitLoginOptions);
 let key:string|null=null,keyTitle=given.keyTitle;
 if(!source&&protocol==='ssh'){
  key=given.key??await pick('어떤 SSH 공개 키를 계정에 올릴까요?',[{label:'AgentOS 키를 새로 만들기 (권장)',value:'new'},
   ...options.sshKeys.filter(item=>item.usable).map(item=>({label:'~/.ssh/'+item.name,detail:[item.type,item.comment].filter(Boolean).join(' '),value:item.keyPath})),
   {label:'건너뛰기',detail:'새 키만 만들고 직접 등록',value:'skip'}],['암호가 걸린 키는 쓸 수 없습니다.']);
  if(!key)return null;
  if(key!=='skip'&&!keyTitle){const typed=await ui.prompt({title:'계정에 표시할 키 제목',body:[],initial:gitLoginKeyTitle});if(typed===null)return null;keyTitle=typed.trim()||gitLoginKeyTitle;}
 }
 const signsIn=key!=='skip';let token:string|undefined;
 /** Stores the client ID of the owner's OAuth app; false when none was given. */
 const setApp=async(known?:string,why='브라우저 로그인에는 본인 계정에 등록한 OAuth 앱이 처음 한 번 필요합니다.'):Promise<boolean>=>{
  const setup=gitOAuthAppSetup(kind,origin);
  const clientId=known??(await ui.prompt({title:'OAuth 앱 클라이언트 ID',body:[why,...setup.steps.map((step,index)=>(index+1)+'. '+step)]}))?.trim();
  if(!clientId)return false;
  await client.call('PUT',base+'/app',GitLoginOptions,{kind,...info.host?{}:{host:origin},...origin.startsWith('http:')?{allowInsecureHttp:true}:{},clientId});
  return true;
 };
 if(signsIn&&method==='device'&&(given.clientId||!options.apps.some(app=>app.host===origin))&&!await setApp(given.clientId))return null;
 if(signsIn&&method==='token'){token=given.token??(await ui.prompt({title:'토큰',body:[info.tokenHelp,'필요한 권한: '+gitLoginScopes(kind,protocol).join(', ')],secret:true}))?.trim();if(!token)return null;}
 const signIn=signsIn?{method,...token?{token}:{}}:{};
 const body=source?{source:source.id,...signIn,...source.ssh?{upload:true}:{}}:{kind,protocol,...info.host?{}:{host:origin},...signIn,
  ...protocol==='ssh'?{upload:signsIn,...keyTitle?{keyTitle}:{},...key==='new'||key==='skip'?{key:'generated'}:{key:'path',keyPath:key}}:{},...given.more};
 const start=(value:unknown)=>client.call('POST',base,GitLoginView,value);
 let view:GitLoginView;
 try{
  // An ID the host does not know is asked for again (a mistyped one would otherwise stay stored); where nothing can be asked, the refusal stands.
  view=await start(body).catch(async error=>{
   if(!(error instanceof ControlError)||error.code!==gitOAuthAppRefused||!await setApp(undefined,error.message).catch(()=>false))throw error;
   return start(body);
  });
 }
 catch(error){
  // The host is registered already: sign in to that source instead of adding a second one, when the owner agrees.
  const twin=error instanceof ControlError&&error.code==='conflict'&&error.details&&typeof error.details==='object'&&'source' in error.details?String(error.details.source):null;
  if(!twin||!signsIn||!await ui.confirm({title:'이미 등록한 소스',body:[error instanceof Error?error.message:'',twin+'에 이어서 로그인할까요? 새 소스는 만들지 않습니다.'],action:'이어서 로그인'}))throw error;
  view=await start({source:twin,...signIn,...protocol==='ssh'?{upload:true}:{}});
 }
 const at=base+'/'+encodeURIComponent(view.id);
 let left=false;
 const follow=async(during:(current:GitLoginView)=>boolean)=>{while(!left&&during(view)){await pause(1500);if(!left)view=await client.call('GET',at,GitLoginView);}};
 const waitFor=async(title:string,text:string[],during:(current:GitLoginView)=>boolean)=>{
  if(!during(view))return;
  const work=follow(during);
  if(!await ui.wait({title,body:text},work)){left=true;await work.catch(()=>undefined);view=await client.call('DELETE',at,GitLoginView);left=false;}
  else await work;
 };
 if(view.device)await waitFor('브라우저에서 코드를 입력하세요',['일회용 코드: '+view.device.userCode,'열 주소: '+view.device.verificationUri,'','로그인을 마치면 자동으로 이어집니다. 직접 시작한 로그인일 때만 코드를 입력하세요.'],current=>current.state==='waiting');
 await waitFor('설정하는 중…',[gitLoginKindLabels[kind]+' · '+origin],gitLoginRunning);
 if(gitLoginRunning(view)){view=await client.call('GET',at,GitLoginView);}
 if(view.source&&view.hostKeys&&!view.hostKeys.pinned&&view.hostKeys.official!=='mismatch'){
  const check=await confirmHostKey(ui,client,view.source.id,view.hostKeys);
  if(check?.pinned)view={...view,source:check.source,hostKeys:null,steps:view.steps.map(step=>step.id==='host-key'?{...step,state:'done' as const,note:'확인한 지문을 고정했습니다.'}:step.id==='test'?{...step,state:check.source.status?.ok?'done' as const:'failed' as const,note:check.source.status?.ok?check.source.status.login??null:check.source.status?.error??null}:step)};
 }
 return view;
}

/** Shows the fingerprints that could not be verified and pins the one the owner says is right; null when none was chosen. */
export async function confirmHostKey(ui:Pick<LoginUi,'choose'>,client:ControlClient,id:string,check:GitHostKeyCheck):Promise<GitHostKeyCheck|null>{
 const chosen=await ui.choose({title:'호스트 키 확인: '+check.hostname+':'+check.port,body:[gitHostKeyAdvice(check)],items:[...check.keys.map(key=>({label:key.fingerprint,detail:key.type})),{label:'고정하지 않기'}]});
 const key=chosen===null?undefined:check.keys[chosen];
 return key?client.call('POST',hostKeyPath(id),GitHostKeyCheck,{confirm:key.fingerprint}):null;
}
export const hostKeyPath=(id:string)=>'/api/cli/git-sources/'+encodeURIComponent(id)+'/host-key';

/** How a login ended, line by line. */
export function loginLines(view:GitLoginView):string[]{
 const head=view.state==='done'?view.steps.some(step=>step.state==='failed'||step.state==='action')?'저장했습니다. 확인할 것이 남았습니다.':'연결했습니다.':view.state==='cancelled'?'취소했습니다. 저장한 것은 없습니다.':'로그인하지 못했습니다: '+(view.error??'알 수 없는 오류');
 const {source}=view,uploaded=view.steps.find(step=>step.id==='upload');
 return [head,gitLoginKindLabels[view.kind]+' · '+view.host+' · '+(view.protocol==='ssh'?'SSH':'HTTPS')+(view.account?' · '+view.account:''),
  ...view.state==='done'?view.steps.map(step=>'  '+gitLoginStepLabels[step.id]+': '+gitLoginStepStates[step.state]+(step.note?' · '+step.note:'')):[],
  ...view.state==='done'&&source?.ssh?.publicKey&&uploaded&&(uploaded.state==='skipped'||uploaded.state==='failed')?['공개 키 (계정에 직접 등록하세요):',source.ssh.publicKey]:[],
  ...view.hostKeys&&!view.hostKeys.pinned&&source?[gitHostKeyAdvice(view.hostKeys),...view.hostKeys.keys.map(key=>'  '+key.type+'  '+key.fingerprint),...view.hostKeys.official==='mismatch'?[]:['맞는 지문을 고정: agentos git pin '+source.id+' SHA256:…']]:[]];
}

/** The same questions in a plain terminal: numbered choices, one line each. Without a terminal nothing is asked and `need` is thrown. */
export function terminalUi(io:CliIo,secret:()=>Promise<string>,need:string,input:NodeJS.ReadStream=process.stdin):LoginUi{
 const line=async(question:string):Promise<string|null>=>{
  if(!input.isTTY)throw new Error(need);
  const reader=createInterface({input,output:process.stderr,terminal:true});
  return new Promise(resolve=>{reader.once('close',()=>resolve(null));reader.once('SIGINT',()=>reader.close());reader.question(question,answer=>{resolve(answer);reader.close();});});
 };
 const show=(title:string,body:readonly string[]=[])=>{io.err('');io.err(title);for(const text of body)io.err('  '+text);};
 return {
  choose:async({title,body,items})=>{
   if(!input.isTTY)throw new Error(need);
   show(title,body);items.forEach((item,index)=>io.err('  '+(index+1)+') '+item.label+(item.detail?' — '+item.detail:'')));
   for(;;){
    const answer=(await line('번호 (1-'+items.length+', 취소는 q): '))?.trim();
    if(answer===undefined||/^q$/i.test(answer))return null;
    const index=Number(answer)-1;if(Number.isInteger(index)&&index>=0&&index<items.length)return index;
   }
  },
  prompt:async({title,body,initial,secret:hidden})=>{
   if(!input.isTTY)throw new Error(need);
   show(title,body);
   if(hidden)return secret();
   const answer=await line('› '+(initial?'['+initial+'] ':''));return answer===null?null:answer.trim()||initial||'';
  },
  confirm:async({title,body,action})=>{show(title,body);return /^(y|yes|예|네)$/i.test((await line((action??'계속')+'? (y/N): '))?.trim()??'');},
  wait:async({title,body},until)=>{
   show(title,body);
   const stop=Promise.withResolvers<false>(),stopNow=()=>stop.resolve(false);process.once('SIGINT',stopNow);
   try{return await Promise.race([until.then(()=>true as const),stop.promise]);}finally{process.off('SIGINT',stopNow);}
  },
 };
}
