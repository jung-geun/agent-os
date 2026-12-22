// The 모델 등급 settings screen (apps/web/src/model-tier-settings.tsx) against the real setting rows and the real view
// (apps/control/src/model-tier-view.ts) over an in-memory store: what GET /api/agentos-settings and PUT /api/agentos-settings/<key>
// answer, for model-tier-settings-browser.test.ts and the UI audit. Fake connection ids and labels, no real accounts.
import {AppError} from '@agent-os/contracts';
import {modelTierSettingRows,useAutoSlots} from '../../apps/control/src/model-allowlist.ts';
import {modelTierView} from '../../apps/control/src/model-tier-view.ts';
import {modelEscalationSettingRows,readModelEscalation,startEffortSettingRows,useStartEfforts} from '../../apps/control/src/native-model-escalation.ts';
import {readSubagentModels,subagentModelSettingRows} from '../../apps/control/src/native-subagent-models.ts';
import {backgroundModelSettingRows,readBackgroundModelMode} from '../../apps/control/src/background-model.ts';
import type {RouterConnection} from '../../apps/control/src/native-model-router.ts';

export const tierIds={claude:'11111111-1111-4111-8111-11111111aaaa',codex:'22222222-2222-4222-8222-22222222bbbb',openaiKey:'44444444-4444-4444-8444-44444444dddd',gemini:'33333333-3333-4333-8333-33333333cccc'} as const;
const connection=(id:string,label:string,providerId:string,methodId:string,models:string[]):RouterConnection=>({id,label,providerId,status:'configured',methodId,models:models.map(model=>({id:model}))});
/** A Claude and a ChatGPT subscription, an OpenAI API key (the only one with GPT-6.3 Astra) and a Gemini API key, with older and off-list models. */
export const tierConnections=({gemini=true}:{gemini?:boolean}={}):RouterConnection[]=>[
 connection(tierIds.claude,'Claude Max (fake)','anthropic','oauth',['claude-haiku-5-5','claude-haiku-4-5','claude-sonnet-5-5','claude-sonnet-4-6','claude-opus-5-5','claude-opus-4-8','claude-fable-5-2','claude-mythos-5-2']),
 connection(tierIds.codex,'ChatGPT Pro (fake)','openai-codex','oauth',['gpt-6.2-astra','gpt-6.2-sol','gpt-6.1-terra','gpt-6-luna','gpt-5.5-pro','gpt-5.5']),
 connection(tierIds.openaiKey,'OpenAI API 키 (fake)','openai','api-key',['gpt-6.3-astra','gpt-6.2-sol']),
 ...gemini?[connection(tierIds.gemini,'Gemini API 키 (fake)','google','api-key',['gemini-4-carbon','gemini-4-hydrogen','gemini-3.5-flash-lite','gemini-3.1-pro-preview'])]:[],
];
type Reply={status:number;body:unknown};
const item=(key:string,value:unknown,values:string,description:string,extra:Record<string,unknown>={})=>({key,group:'에이전트',description,values,value,readable:true,canChange:true,reason:null,needsConfirm:false,appliesAt:null,...extra});

/** The settings API of the 모델 등급 screen, kept in memory: `view` is the GET answer, `put` applies one change through the row's own parse and write. */
export function tierSettingsBackend(options:{gemini?:boolean;connections?:RouterConnection[]}={}){
 const files=new Map<string,string>(),store={get:async(name:string)=>files.get(name),set:async(name:string,value:string)=>{files.set(name,value);}};
 const rows=[...modelTierSettingRows(store),...startEffortSettingRows(store),...modelEscalationSettingRows(store),...backgroundModelSettingRows(store),...subagentModelSettingRows(store)];
 const connections=options.connections??tierConnections(options);
 let config={connectionId:tierIds.claude as string,model:'claude-opus-5-5'},effort='auto';
 /** Set to refuse the next change with this message (a 422, like a value the row's schema rejects). */
 let refuseNext:string|null=null;
 const view=async()=>{
  const items=[];
  for(const row of rows){
   const value=await row.read();
   // The rows' reads put the slots and start efforts of this store in force (model-allowlist, native-model-escalation), as on the server.
   const detail=row.key==='agent.modelTiers'?modelTierView({connections,escalation:await readModelEscalation(store),subagents:await readSubagentModels(store),background:await readBackgroundModelMode(store),config}):undefined;
   items.push(item(row.key,value,row.values,row.description,detail?{detail}:{}));
  }
  items.push(item('agent.defaultModel',config,'{"connectionId","model"}','대화가 따로 고르지 않았을 때 쓰는 기본 모델과 모델 연결.'),item('agent.effort',effort,'auto | off | minimal | low | medium | high | xhigh','추론 강도 (모든 대화 공통).'));
  return {groups:[{group:'에이전트',items}],secrets:[{key:'owner.password',state:'표시하지 않음'}]};
 };
 const put=async(key:string,value:unknown):Promise<Reply>=>{
  if(refuseNext!==null){const message=refuseNext;refuseNext=null;return {status:422,body:{error:{code:'invalid_input',message}}};}
  const row=rows.find(entry=>entry.key===key);
  try{
   if(row){const old=await row.read();await row.write(await row.parse(value));return {status:200,body:{key,old,new:await row.read(),changed:true,message:'변경했습니다.'}};}
   if(key==='agent.defaultModel'){const old=config;config=value as typeof config;return {status:200,body:{key,old,new:config,changed:true,message:'변경했습니다.'}};}
   if(key==='agent.effort'){const old=effort;effort=String(value);return {status:200,body:{key,old,new:effort,changed:true,message:'변경했습니다.'}};}
   return {status:404,body:{error:{code:'not_found',message:'"'+key+'" 설정은 없습니다.'}}};
  }catch(error){
   if(error instanceof AppError)return {status:error.status,body:{error:{code:error.code,message:error.message}}};
   throw error;
  }
 };
 return {view,put,files,refuse:(message:string)=>{refuseNext=message;},reset:()=>{useAutoSlots();useStartEfforts();}};
}

/** GET /api/agentos-settings for the UI audit: the default state (Gemini connected but left out), and one with pinned, off-list and added cells. */
export const tierSettingsDefault=await (async()=>{const backend=tierSettingsBackend();const view=await backend.view();backend.reset();return view;})();
export const tierSettingsCustom=await (async()=>{
 const backend=tierSettingsBackend();
 await backend.put('agent.modelTiers',{anthropic:{frontier:['fable'],heavy:['opus'],standard:['claude-opus-5-5']},openai:{frontier:['astra'],heavy:['gpt-5.5-pro'],standard:['sol','terra'],light:['luna']},google:{heavy:['carbon','neon'],standard:['hydrogen'],light:['flash-lite']}});
 await backend.put('agent.modelTierEfforts',{light:'medium',heavy:'high'});
 await backend.put('agent.modelEscalation',{mode:'progressive',maxAttempts:4,learn:false});
 await backend.put('agent.subagentModels',{mode:'ordered',api:'mix',light:['claude:haiku','openai:luna']});
 const view=await backend.view();backend.reset();return view;
})();
