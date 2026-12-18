import {z} from 'zod';
import {badgeLabels,checkSummary,connectionBadge,connectionFix,connectionKindOf,connectionKinds,fixPlaces,kindLabels,providerGuide,providerGuides,routingRules,type ConnectionCheckResult,type ConnectionKindId} from '@agent-os/contracts/model-connection-guide';
import type {CliIo} from '../agentos.ts';
import {pad,textWidth} from './text.ts';

/*
 * `agentos connect`: connecting a model account from the terminal, in the same steps and words as the web wizard
 * (packages/contracts/src/model-connection-guide.ts):
 *   agentos connect            ① 무엇을 연결할지(구독 · API 키 · 로컬, 비용·장단점) → ② 프로바이더 → ③ 그 프로바이더에서 할 일과 링크 →
 *                              API 키면 0600 키 파일로 바로 연결(agentos model add), 구독 로그인·로컬은 웹 화면 주소를 알려 줌 → ⑤ 자동 선택 규칙
 *   agentos connect --check    모든 연결 진단 표: 모델 목록 + 짧은 실제 호출 한 번, 상태 배지, 고치는 법 (--json, --no-inference)
 * Non-interactive (no terminal) without --check it prints the guide and the commands instead of asking.
 * It talks to the running Control through the owner CLI routes (/api/cli/model-connections, …/check); a key is only ever read from a file.
 */
export const connectUsage=`agentos connect — 모델 계정 연결 안내 (웹의 AI 프로바이더 화면과 같은 단계)

  agentos connect                     대화형 안내: 연결 방식 → 프로바이더 → 할 일·링크 → 연결
  agentos connect --provider ID       그 프로바이더의 안내부터 (예: openai, anthropic, google, ollama)
  agentos connect --check [--json] [--no-inference]
                                      모든 연결 진단: 모델 목록과 짧은 실제 호출 1회, 상태·고치는 법 (실패가 있으면 종료 코드 1)
  옵션: --home PATH`;

const Connection=z.object({id:z.string(),providerId:z.string(),label:z.string(),methodId:z.string(),methodKind:z.string().optional(),status:z.string(),verification:z.string().optional(),plan:z.unknown().optional(),
 account:z.object({state:z.string().optional(),usage:z.object({status:z.string().optional()}).loose().optional()}).loose().optional(),
 health:z.object({code:z.string(),reason:z.string().optional()}).loose().optional(),
 activity:z.object({lastOkAt:z.string().optional(),lastFailure:z.object({at:z.string(),code:z.string(),reason:z.string().optional()}).optional()}).optional(),
 models:z.array(z.object({id:z.string()}).loose()).default([])}).loose();
export type CliConnection=z.infer<typeof Connection>;
export const Connections=z.object({items:z.array(Connection)});
export const CheckResult=z.object({ok:z.boolean(),stage:z.enum(['models','inference','done']),models:z.number(),model:z.string().optional(),ms:z.number().optional(),code:z.string().optional(),message:z.string().optional(),
 quota:z.object({fiveHourLeft:z.number().optional(),sevenDayLeft:z.number().optional(),resetsAt:z.number().optional()}).optional(),checkedAt:z.string()});

export interface ConnectDeps {
 io:CliIo;
 /** Every connection of the running Control (with the catalog's method kind). */
 list:()=>Promise<CliConnection[]>;
 check:(id:string,inference:boolean)=>Promise<ConnectionCheckResult>;
 /** The web console's address of the AI provider screen. */
 webUrl:()=>Promise<string>;
 /** `agentos model add` with these arguments (the API key route). */
 addKey?:(argv:string[])=>Promise<number>;
}

export interface CheckRow {connection:CliConnection;kind:ConnectionKindId;result?:ConnectionCheckResult|undefined;error?:string|undefined}
const kindOf=(connection:CliConnection)=>connectionKindOf({methodId:connection.methodId,methodKind:connection.methodKind,plan:connection.plan});

/** The state of a row after its check: the check decides; without one, what Control knew already. */
export function rowBadge(row:CheckRow){
 if(row.error)return 'error' as const;
 if(row.result&&!row.result.ok)return connectionFix(row.result.code,{providerId:row.connection.providerId,kind:row.kind}).badge;
 if(row.result?.ok)return 'ok' as const;
 return connectionBadge({...row.connection,health:row.connection.health},row.kind);
}

/** The diagnosis table of `agentos connect --check`, then one "고치는 법" block per connection that failed. */
export function renderCheck(rows:readonly CheckRow[],width=100):string[]{
 if(!rows.length)return ['연결된 모델 계정이 없습니다.','처음이라면: agentos connect  (또는 웹 '+fixPlaces.web+')'];
 const head=['이름','종류','상태','결과'];
 const cells=rows.map(row=>[row.connection.label,kindLabels[row.kind]+' · '+row.connection.providerId,badgeLabels[rowBadge(row)],row.error?'확인 실패: '+row.error:row.result?checkSummary(row.result):row.connection.status==='configured'?'시험 안 함':'연결 해제됨']);
 const nameWidth=Math.min(28,Math.max(textWidth(head[0]!),...cells.map(cell=>textWidth(cell[0]!)))),kindWidth=Math.min(24,Math.max(textWidth(head[1]!),...cells.map(cell=>textWidth(cell[1]!)))),stateWidth=Math.max(textWidth(head[2]!),...cells.map(cell=>textWidth(cell[2]!)));
 const resultWidth=Math.max(20,width-nameWidth-kindWidth-stateWidth-6);
 const line=(cell:readonly string[])=>[pad(cell[0]!,nameWidth),pad(cell[1]!,kindWidth),pad(cell[2]!,stateWidth),textWidth(cell[3]!)>resultWidth?pad(cell[3]!,resultWidth):cell[3]!].join('  ').trimEnd();
 const out=[line(head),'-'.repeat(Math.min(width,nameWidth+kindWidth+stateWidth+resultWidth+6)),...cells.map(line)];
 const failed=rows.filter(row=>row.error||row.result&&!row.result.ok);
 for(const row of failed){
  const fix=connectionFix(row.result?.code??'provider_error',{providerId:row.connection.providerId,kind:row.kind});
  out.push('',`■ ${row.connection.label} — ${fix.title} (${fix.code})`,'  원인: '+fix.cause);
  if(row.result?.message)out.push('  공급자 응답: '+row.result.message);
  fix.steps.forEach((step,index)=>out.push(`  ${index+1}. ${step}`));
  for(const link of fix.links)out.push('  '+link.label+': '+link.url);
 }
 out.push('',failed.length?`문제 ${failed.length}개 · 고치는 곳: ${fixPlaces.web} (${fixPlaces.path})`:'모든 연결이 정상입니다.');
 return out;
}

/** The kinds as a numbered list with cost, strength and catch (step ①). */
export function renderKinds():string[]{
 return connectionKinds.flatMap((kind,index)=>[`${index+1}) ${kind.label}${kind.recommended?' [추천]':''} — ${kind.forWhom}`,'   비용: '+kind.cost,'   장점: '+kind.good,'   주의: '+kind.watch]);
}

/** Step ③ for one provider and kind: what to do outside AgentOS, the links, and how to finish here. */
export function renderProviderSteps(providerId:string,kind:Exclude<ConnectionKindId,'other'>,webUrl:string):string[]{
 const guide=providerGuide(providerId),out:string[]=[];
 const page=webUrl+'?provider='+encodeURIComponent(providerId)+'&mode='+(kind==='api'?'api':kind);
 if(kind==='subscription'){
  const sub=guide?.subscription;
  if(!sub)return [`${guide?.name??providerId}는 AgentOS에서 구독 로그인을 할 수 없습니다(공급자 약관 또는 미지원). API 키로 연결하세요: agentos connect --provider ${providerId}`];
  out.push(`${guide.name} 구독 로그인 (${sub.plans})`,...sub.steps.map((step,index)=>`  ${index+1}. ${step}`));
  out.push('','구독 로그인은 브라우저 승인이 필요해 웹 화면에서 합니다. 이 주소를 여세요:','  '+page);
  if(sub.usageUrl)out.push('구독 사용량: '+sub.usageUrl);
  return out;
 }
 if(kind==='api'){
  const key=guide?.apiKey;
  if(!key)return [`${providerId}의 API 키 안내가 없습니다. 공급자 콘솔에서 키를 만든 뒤: agentos model add --provider ${providerId} --key-file FILE --default`];
  out.push(`${guide.name} API 키 만들기`,...key.steps.map((step,index)=>`  ${index+1}. ${step}`),'  키 모양: '+key.shape,'  결제: '+key.billing,'  키 발급: '+key.keyUrl);
  if(key.billingUrl)out.push('  결제·크레딧: '+key.billingUrl);
  out.push('','키를 연결하는 두 가지 방법:','  · 웹: '+page,`  · 터미널: 키를 파일에 저장하고(chmod 600) agentos model add --provider ${providerId} --key-file /절대/경로 --default`,'    키를 명령줄 인수로 넘기지 않는 이유: ps와 셸 기록에 남기 때문입니다.');
  return out;
 }
 const local=guide?.local;
 if(!local)return [`${providerId}는 로컬 서버 안내가 없습니다. 웹에서 연결하세요: ${page}`];
 out.push(`${guide.name} (이 컴퓨터)`,...local.steps.map((step,index)=>`  ${index+1}. ${step}`),'  내려받기: '+local.downloadUrl,'  기본 주소: '+local.address,'','서버가 켜졌으면 웹에서 "로컬 서버 연결"을 누르세요: '+page);
 return out;
}

/** Providers offered for a kind, in the order the web lists them. */
export function providersForKind(kind:Exclude<ConnectionKindId,'other'>):{id:string;name:string}[]{
 return Object.values(providerGuides).filter(guide=>kind==='subscription'?guide.subscription:kind==='api'?guide.apiKey:guide.local).map(guide=>({id:guide.providerId,name:guide.name}));
}

async function runCheck(deps:ConnectDeps,json:boolean,inference:boolean):Promise<number>{
 const items=await deps.list();
 const rows:CheckRow[]=[];
 for(const connection of items){
  const row:CheckRow={connection,kind:kindOf(connection)};
  if(connection.status==='configured'){
   if(!json)deps.io.err('확인 중: '+connection.label+' …');
   try{row.result=await deps.check(connection.id,inference);}catch(error){row.error=(error instanceof Error?error.message:String(error)).slice(0,300);}
  }
  rows.push(row);
 }
 if(json)deps.io.out(JSON.stringify({items:rows.map(row=>({id:row.connection.id,label:row.connection.label,providerId:row.connection.providerId,kind:row.kind,badge:rowBadge(row),...row.result?{check:row.result}:{},...row.error?{error:row.error}:{},
  ...(row.error||row.result&&!row.result.ok)?{fix:connectionFix(row.result?.code??'provider_error',{providerId:row.connection.providerId,kind:row.kind})}:{}}))},null,2));
 else deps.io.out(renderCheck(rows,deps.io.width).join('\n'));
 return rows.some(row=>row.error||row.result&&!row.result.ok)?1:0;
}

async function choose(io:CliIo,question:string,count:number):Promise<number|null>{
 for(let attempt=0;attempt<3;attempt++){
  const answer=(await io.ask!(question)).trim();
  if(!answer||/^q(uit)?$/i.test(answer))return null;
  const value=Number(answer);
  if(Number.isInteger(value)&&value>=1&&value<=count)return value-1;
  io.err('1부터 '+count+' 사이 숫자를 입력하세요 (그만두려면 Enter).');
 }
 return null;
}

export async function connectCommand(argv:readonly string[],deps:ConnectDeps):Promise<number>{
 const args=argv.filter((arg,index)=>arg!=='--home'&&argv[index-1]!=='--home'&&!arg.startsWith('--home='));
 const {io}=deps;
 if(args.includes('--help')||args.includes('-h')){io.out(connectUsage);return 0;}
 const known=new Set(['--check','--json','--no-inference','--provider']);
 const providerIndex=args.indexOf('--provider'),providerArg=providerIndex>=0?args[providerIndex+1]:undefined;
 const unknown=args.filter((arg,index)=>!(providerIndex>=0&&index===providerIndex+1)&&!known.has(arg));
 if(unknown.length||providerIndex>=0&&(!providerArg||providerArg.startsWith('--'))){io.err('알 수 없는 인수: '+(unknown.join(' ')||'--provider 값 없음')+'\n\n'+connectUsage);return 2;}
 if(args.includes('--check'))return runCheck(deps,args.includes('--json'),!args.includes('--no-inference'));
 const web=await deps.webUrl();
 const existing=await deps.list().catch(()=>null);
 const out=(lines:string[])=>io.out(lines.join('\n'));
 out(['모델 계정 연결 안내',existing===null?'지금 연결 목록은 확인하지 못했습니다 (Control이 꺼져 있으면 agentos up). 안내는 그대로 볼 수 있습니다.':existing.length?`지금 연결 ${existing.filter(item=>item.status==='configured').length}개 · 전체 점검: agentos connect --check`:'아직 연결된 모델 계정이 없습니다. 아래 순서대로 하나 연결하세요.','']);
 // A provider named on the command line starts at its steps (step ③) with the kind it offers first.
 if(providerArg){
  const guide=providerGuide(providerArg);
  const kinds:Exclude<ConnectionKindId,'other'>[]=guide?[...guide.subscription?['subscription' as const]:[],...guide.apiKey?['api' as const]:[],...guide.local?['local' as const]:[]]:['api'];
  for(const kind of kinds)out(['['+kindLabels[kind]+']',...renderProviderSteps(providerArg,kind,web),'']);
  out(['자동 선택 규칙:',...routingRules.map(rule=>'  · '+rule)]);
  return 0;
 }
 if(!io.tty||!io.ask){
  out(['① 무엇을 연결할까요?',...renderKinds(),'','② 프로바이더별 안내: agentos connect --provider openai (anthropic, google, openrouter, ollama, lmstudio …)','③ 웹 화면: '+web,'④ 연결 후 점검: agentos connect --check']);
  return 0;
 }
 out(['① 무엇을 연결할까요?',...renderKinds(),'']);
 const kindIndex=await choose(io,'번호를 고르세요 [1-3, Enter=그만두기]: ',connectionKinds.length);
 if(kindIndex===null){io.out('그만뒀습니다. 웹에서도 같은 순서로 할 수 있습니다: '+web);return 0;}
 const kind=connectionKinds[kindIndex]!.id;
 const providers=providersForKind(kind);
 out(['','② 프로바이더 · '+kindLabels[kind],...providers.map((item,index)=>`${index+1}) ${item.name} (${item.id})`),`${providers.length+1}) 목록에 없음 (웹에서 전체 목록 보기)`,'']);
 const providerIndexChosen=await choose(io,'번호를 고르세요: ',providers.length+1);
 if(providerIndexChosen===null){io.out('그만뒀습니다.');return 0;}
 if(providerIndexChosen===providers.length){io.out('웹에서 전체 프로바이더 목록을 볼 수 있습니다: '+web+'?mode='+kind);return 0;}
 const provider=providers[providerIndexChosen]!;
 out(['','③ '+provider.name+'에서 할 일',...renderProviderSteps(provider.id,kind,web)]);
 if(kind==='api'&&deps.addKey){
  const path=(await io.ask('\n키를 저장한 파일의 절대 경로 (chmod 600, Enter=나중에): ')).trim();
  if(path){
   const code=await deps.addKey(['add','--provider',provider.id,'--key-file',path,'--default']);
   if(code!==0){io.err('연결하지 못했습니다. 위의 오류를 확인하고 다시 시도하세요. 키 파일 권한: chmod 600 '+path);return code;}
   out(['','④ 연결 시험:']);
   const after=(await deps.list()).filter(item=>item.providerId===provider.id&&item.status==='configured');
   const rows:CheckRow[]=[];
   for(const connection of after)rows.push({connection,kind:kindOf(connection),result:await deps.check(connection.id,true).catch(()=>undefined)});
   out(renderCheck(rows,io.width));
  }
 }
 out(['','⑤ 다음 할 일','  · 연결 상태 점검: agentos connect --check','  · 기본 모델 바꾸기: 웹 채팅의 에이전트 설정 또는 agentos settings agent.defaultModel','  · 자동 선택 규칙:',...routingRules.map(rule=>'    - '+rule)]);
 return 0;
}
