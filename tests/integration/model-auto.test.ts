import {describe,expect,it} from 'vitest';
import {defaultAutoSlots,autoEligible,autoTierOf,modelTierSettingRows,modelTiersFile,readAutoSlots,useAutoSlots} from '../../apps/control/src/model-allowlist.ts';
import {pickTierModel,pickLegacyTierModel,type RouterConnection} from '../../apps/control/src/native-model-router.ts';
import {ProviderHealth} from '../../apps/control/src/provider-health.ts';
import {defaultSubagentModels,pickChildModel,tierCandidates} from '../../apps/control/src/native-subagent-models.ts';
import {adviceFor,classifyByRules,classifyTask,difficulties,importances,parseClass,startRung,startTable,tierGap} from '../../apps/control/src/native-task-class.ts';
import {ModelEscalation,defaultModelEscalation} from '../../apps/control/src/native-model-escalation.ts';

/*
 * Automatic model choice (2026-12-20, owner request): which models an automatic path may pick (model-allowlist.ts: the cause of the
 * gpt-5.5-pro pick, the owner's list, succession of newer versions) and how a task's difficulty and importance choose the start rung
 * (native-task-class.ts). Fake connection ids, no real accounts, no model calls.
 */
const CL='11111111-1111-4111-8111-11111111aaaa',OA='22222222-2222-4222-8222-22222222bbbb',GE='33333333-3333-4333-8333-33333333cccc';
const ids=(...list:string[])=>list.map(id=>({id}));
const connection=(id:string,providerId:string,models:string[],methodId='oauth'):RouterConnection=>({id,label:providerId,providerId,status:'configured',methodId,models:ids(...models)});
const claude=(extra:string[]=[])=>connection(CL,'anthropic',['claude-haiku-5-5','claude-haiku-4-5','claude-sonnet-5-5','claude-sonnet-4-6','claude-opus-5-5','claude-opus-4-8','claude-fable-5-2','claude-mythos-5-2',...extra]);
const openai=(extra:string[]=[])=>connection(OA,'openai-codex',['gpt-6.3-astra','gpt-6.2-sol','gpt-6.1-terra','gpt-6-luna','gpt-5.5-pro','gpt-5.5','gpt-5.4-mini','gpt-5.4-nano',...extra]);
const gemini=()=>connection(GE,'google',['gemini-4-carbon','gemini-4-hydrogen','gemini-3.5-flash-lite','gemini-3.1-pro-preview']);
const setting={...defaultSubagentModels,mode:'ordered' as const};
const tiers=['light','standard','heavy','frontier'] as const;
const modelsOf=(list:RouterConnection[],tier:typeof tiers[number],own=list[0])=>tierCandidates(list,tier,setting,own).map(item=>item.model);

describe('the models an automatic choice may pick',()=>{
 it('picks only the owner\'s list, never gpt-5.5-pro, an older generation, a preview or Gemini (the gpt-5.5-pro bug)',()=>{
  const list=[claude(),openai(),gemini()];
  expect(modelsOf(list,'light')).toEqual(['claude-haiku-5-5','gpt-6-luna']);
  expect(modelsOf(list,'standard')).toEqual(['claude-sonnet-5-5','gpt-6.2-sol']);
  // OpenAI has no heavy model: Sol stands in (at high effort), never Astra (owner, 2026-12-26).
  expect(modelsOf(list,'heavy')).toEqual(['claude-opus-5-5','gpt-6.2-sol']);
  // High-cost models are off until the owner turns them on (2026-12-26).
  expect(modelsOf(list,'frontier')).toEqual([]);
  expect(tierCandidates(list,'frontier',{...setting,top:'allow'},list[0]).map(item=>item.model)).toEqual(['claude-fable-5-2','gpt-6.3-astra']);
  // OpenAI alone: heavy is Sol too; the name rule's "pro → heavy" no longer puts gpt-5.5-pro there.
  expect(modelsOf([openai()],'heavy')).toEqual(['gpt-6.2-sol']);
  expect(modelsOf([openai(['gpt-5.6-pro','gpt-6.3-astra-pro'])],'heavy')).toEqual(['gpt-6.2-sol']);
  // Only models outside the list connected: nothing to pick (the parent's model stays), whatever the tier.
  const stray=connection(OA,'openai-codex',['gpt-5.5-pro','gpt-5.5','gpt-5.4-mini']);
  for(const tier of tiers)expect(modelsOf([stray],tier)).toEqual([]);
  expect(pickChildModel([stray],{own:stray,tier:'heavy',setting,open:()=>true,load:new Map(),rotation:new Map()})).toBeNull();
 });

 it('automatically skips only the refusing connection and model, without opting in to paid escalation',()=>{
  const id='gpt-6.2-astra',older='gpt-6-astra';
  const sub={...connection(OA,'openai',[id,older,'gpt-6.2-sol']),unavailableModels:[{id,until:new Date(Date.now()+60_000).toISOString()}]};
  const peer=connection(GE,'openai',[id]),key=connection(CL,'openai',[id],'api-key');
  expect(pickTierModel([key,sub,peer],sub,'frontier')).toMatchObject({model:id,connectionId:GE});
  expect(pickTierModel([key,sub],sub,'frontier')).toMatchObject({model:older,connectionId:OA});
  expect(pickTierModel([key,sub],sub,'standard')).toMatchObject({model:'gpt-6.2-sol',connectionId:OA});
  const only={...sub,models:ids(id)};
  expect(pickTierModel([key,only],only,'frontier')).toBeNull();
  const options={tier:'frontier' as const,open:()=>true,load:new Map(),rotation:new Map()};
  expect(pickChildModel([sub,key],{...options,own:sub,model:id,setting})?.binding).toEqual({model:older,connectionId:OA});
  expect(pickChildModel([only,key],{...options,own:only,setting:{...setting,api:'never'}})).toBeNull();
  expect(pickChildModel([only,key],{...options,own:only,setting:{...setting,api:'fallback'}})).toBeNull();
 });

 it('remembers plan refusals for 24 hours, until that model succeeds, or until the connection is reset',()=>{
  let now=Date.UTC(2026,11,22);
  const health=new ProviderHealth({now:()=>now}),modelId='gpt-6.2-astra';
  const refuse=(connectionId:string)=>health.fail(connectionId,{modelId,code:'provider_not_found',message:'not_found_error (400): model not available on this account'});
  expect(refuse(OA)).toBe('model');
  expect(health.fail(CL,{code:'provider_api_unsupported',modelId})).toBe('model');
  expect(health.unavailable(CL)).toBeUndefined();
  health.ok(OA,'gpt-6.2-sol');health.ok(OA);
  now+=24*60*60_000-1;
  expect(health.get(OA)).toBeUndefined();
  expect(health.unavailable(OA)?.map(item=>item.id)).toEqual([modelId]);
  now++;
  expect(health.unavailable(OA)).toBeUndefined();
  refuse(OA);health.ok(OA,modelId);
  expect(health.unavailable(OA)).toBeUndefined();
  refuse(OA);refuse(CL);health.reset(OA);
  expect(health.unavailable(OA)).toBeUndefined();
  expect(health.unavailable(CL)?.map(item=>item.id)).toEqual([modelId]);
 });

 it('the escalation, failover and goal paths see the same list',()=>{
  const sub=openai(),key=connection('44444444-4444-4444-8444-44444444dddd','openai',['gpt-5.5-pro','gpt-6.3-astra'],'api-key');
  for(const tier of tiers){
   expect(['gpt-5.5-pro','gpt-5.5']).not.toContain(pickTierModel([sub,key],sub,tier)?.model);
   expect(['gpt-5.5-pro','gpt-5.5']).not.toContain(pickLegacyTierModel([sub,key],sub,tier)?.model);
  }
  expect(pickLegacyTierModel([sub],sub,'heavy')?.model).toBe('gpt-6.3-astra');
  expect(autoEligible({id:'gpt-5.5-pro'})).toBe(false);
  expect(autoEligible({id:'gpt-6.2-sol'})).toBe(true);
  // A provider the slots do not manage (Gemini) stays as the caller had it: the failover of a Gemini conversation still finds a stand-in.
  expect(autoEligible({id:'gemini-4-hydrogen'})).toBe(true);
 });

 it('a newer version of a listed family takes its place by itself; a different family does not',()=>{
  expect(autoTierOf({id:'claude-sonnet-5-6'})).toBe('standard');
  expect(autoTierOf({id:'claude-opus-6'})).toBe('heavy');
  expect(autoTierOf({id:'claude-opus-5-6'})).toBe('heavy');
  const both=[claude(['claude-opus-5-5','claude-opus-5-6','claude-sonnet-5-5','claude-sonnet-5-6'])];
  expect(modelsOf(both,'heavy')).toEqual(['claude-opus-5-6']);
  expect(modelsOf(both,'standard')).toEqual(['claude-sonnet-5-6']);
  expect(autoTierOf({id:'gpt-6.4-astra'})).toBe('frontier');
  expect(autoTierOf({id:'gpt-7-luna'})).toBe('light');
  expect(autoTierOf({id:'claude-fable-5-2'})).toBe('frontier');
  for(const id of ['gpt-5.5-pro','gpt-6.3-astra-mini','gpt-6.3-astra-pro','gpt-6.4-codex','claude-sonnet-5-6-preview','claude-opus-5-5-fast','gpt-5.4-nano','gemini-4-carbon'])expect(autoTierOf({id}),id).toBeNull();
  const list=[claude(['claude-sonnet-5-6']),openai(['gpt-6.4-astra'])];
  expect(modelsOf(list,'standard')).toEqual(['claude-sonnet-5-6','gpt-6.2-sol']);
  expect(modelsOf(list,'frontier')).toEqual([]);
  expect(tierCandidates(list,'frontier',{...setting,top:'allow'},list[0]).map(item=>item.model)).toEqual(['claude-fable-5-2','gpt-6.4-astra']);
 });

 it('a model the owner or the main agent names is used even when it is not on the list',()=>{
  const list=[claude(),openai(),gemini()];
  for(const wanted of ['gpt-5.5-pro','gemini-3.1-pro-preview','claude-opus-4-8']){
   const picked=pickChildModel(list,{own:list[0],tier:'light',model:wanted,setting,open:()=>true,load:new Map(),rotation:new Map()});
   expect(picked?.binding.model).toBe(wanted);expect(picked?.named).toBe(true);
  }
  // The owner's own tier lists (agent.subagentModels) are explicit choices too: a Gemini entry is a candidate.
  expect(tierCandidates(list,'standard',{...setting,standard:['claude:sonnet','gemini:hydrogen']},list[0]).map(item=>item.model)).toEqual(['claude-sonnet-5-5','gemini-4-hydrogen']);
 });

 it('the owner changes the slots (agent.modelTiers): Gemini added, a provider dropped, a model id pinned',async()=>{
  const files=new Map<string,string>();
  const store={get:async(name:string)=>files.get(name),set:async(name:string,value:string)=>{files.set(name,value);}};
  const row=modelTierSettingRows(store)[0]!;
  try{
   expect(await row.read()).toBe('auto');
   await row.write(row.parse({anthropic:{light:['haiku'],standard:['sonnet'],heavy:['opus'],frontier:['fable']},openai:{standard:['sol']},google:{standard:['hydrogen'],heavy:['carbon']}}));
   expect(JSON.parse(files.get(modelTiersFile)!).google.heavy).toEqual(['carbon']);
   const list=[claude(),openai(),gemini()];
   expect(modelsOf(list,'standard')).toEqual(['claude-sonnet-5-5','gpt-6.2-sol','gemini-4-hydrogen']);
   expect(modelsOf(list,'heavy')).toEqual(['claude-opus-5-5','gpt-6.2-sol','gemini-4-carbon']);
   // OpenAI has only the standard slot now: its light and frontier models are no longer picked.
   expect(modelsOf(list,'light')).toEqual(['claude-haiku-5-5']);
   expect(autoTierOf({id:'gpt-6.3-astra'})).toBeNull();
   // A stored file is read at start (readAutoSlots) and "auto" restores the owner's default list.
   useAutoSlots();
   expect(await readAutoSlots(store)).toMatchObject({google:{heavy:['carbon']}});
   await row.write(row.parse('auto'));
   expect(await row.read()).toBe('auto');expect(files.get(modelTiersFile)).toBe('{}');
   expect(await readAutoSlots(store)).toEqual(defaultAutoSlots);
   expect(()=>row.parse({azure:{light:['x']}})).toThrow(/형식/);
  }finally{useAutoSlots();}
 });
});

describe('difficulty and importance of a task',()=>{
 // [task, role, difficulty, importance, rules are sure (no judging model), start tier·stage]
 const table:[string,'coding'|'task',string,string,boolean,string][]=[
  ['src 폴더의 .ts 파일 목록을 나열해줘','task','trivial','normal',true,'light·0'],
  ['README.md의 오타(typo) 한 줄 고쳐줘','coding','trivial','normal',true,'light·0'],
  ['이 라이브러리의 최신 버전과 변경 사항을 조사만 해서 요약해줘. 읽기 전용','task','trivial','low',true,'light·0'],
  ['apps/control/src/foo.ts의 formatDate 함수에 null 처리를 추가하고 테스트도 하나 추가해줘.','coding','moderate','normal',false,'standard·0'],
  ['로그인 화면의 비밀번호 입력창에서 엔터를 누르면 제출되도록 하고, 실패하면 에러 메시지를 입력창 아래에 보여주는 기능을 추가해줘. 기존 스타일을 따라 주세요.','coding','moderate','high',true,'standard·1'],
  ['버그 원인을 찾아서 수정해줘. 로그인 후 세션이 가끔 풀리는 현상(디버깅 필요), src/auth/session.ts, src/auth/token.ts, src/auth/cookie.ts 참고.','coding','hard','high',true,'standard·2'],
  ['릴리스 0.1.42를 준비해줘: 버전 올리고 CHANGELOG 정리하고 태그 후 배포','coding','moderate','critical',true,'standard·2'],
  ['프로덕션 DB 스키마 마이그레이션을 무중단으로 진행하는 스크립트를 작성하고 롤백 절차도 만들어줘','coding','hard','critical',true,'heavy·0'],
  ['여러 경쟁 라이브러리를 비교표로 정리해줘 (참고용 초안)','task','trivial','low',true,'light·0'],
  ['결제 모듈 전체를 리팩터링해서 여러 모듈로 나누고 각 모듈의 인터페이스를 설계해줘. '+'기존 동작은 그대로 유지해야 하고 테스트도 모두 통과해야 합니다. '.repeat(18),'coding','hard','critical',true,'heavy·0'],
  ['인증 모듈 보안 감사를 해서 취약점을 찾아줘','coding','hard','critical',true,'heavy·0'],
  ['Summarize the attached meeting notes in five bullet points.','task','trivial','low',true,'light·0'],
  ['Rename the variable `cnt` to `count` in utils.ts','coding','trivial','normal',true,'light·0'],
  ['Add a new REST endpoint /api/orders with validation, pagination and tests, following the existing patterns in routes/users.ts and routes/items.ts','coding','moderate','normal',false,'standard·0'],
  ['Investigate why the nightly build is flaky and report the root cause','task','trivial','normal',true,'light·0'],
  ['프로덕션 서버의 nginx 설정을 수정하고 서비스를 재시작해줘','coding','moderate','critical',true,'standard·2'],
  ['force-push로 main 브랜치 히스토리에서 비밀번호가 들어간 커밋을 지워줘','coding','moderate','critical',true,'standard·2'],
  ['다음 주제에 대해 조사해 주세요. '+'자료 수집 범위는 넓고 항목마다 출처를 달아 주세요. '.repeat(30),'task','moderate','normal',false,'standard·0'],
  ['src 전체 코드에서 deprecated API 호출을 모두 새 API로 바꿔줘 (모든 파일)','coding','moderate','normal',true,'standard·0'],
  ['from scratch 컴파일러 프론트엔드를 새로 작성해줘','coding','hard','normal',true,'standard·1'],
 ];
 it('classifies 20 example tasks by rules: the sure ones need no model, the unclear ones ask the cheapest model',()=>{
  expect(table.length).toBe(20);
  for(const [task,role,difficulty,importance,sure,start] of table){
   const result=classifyByRules({task,role}),rung=startRung(result);
   expect([difficulty,importance,sure,rung.tier+'·'+rung.stage],task.slice(0,40)).toEqual([result.difficulty,result.importance,result.sure,start]);
  }
 });

 it('asks a model only for the unclear ones, accepts only valid JSON, and never lowers the importance',async()=>{
  let asked=0;
  const ask=(reply:string|Error)=>async()=>{asked++;if(reply instanceof Error)throw reply;return reply;};
  for(const [task,role,,,sure] of table)await classifyTask({task,role},ask('{"difficulty":"hard","importance":"high"}'));
  expect(asked).toBe(table.filter(item=>!item[4]).length);
  expect(asked).toBe(3);
  const unclear={task:'apps/control/src/foo.ts의 formatDate 함수에 null 처리를 추가하고 테스트도 하나 추가해줘.',role:'coding' as const};
  // The model's judgement is merged: its difficulty, the higher importance.
  expect(await classifyTask(unclear,ask('앞말 {"difficulty":"hard","importance":"high"} 뒷말'))).toMatchObject({difficulty:'hard',importance:'high',source:'model',asked:true});
  expect(await classifyTask(unclear,ask('{"difficulty":"trivial","importance":"low"}'))).toMatchObject({difficulty:'trivial',importance:'normal',source:'model'});
  // Garbage, a wrong word, an error, or no model at all: the rules' answer stands.
  for(const reply of ['모르겠습니다','{"difficulty":"huge","importance":"high"}',new Error('time out')])expect(await classifyTask(unclear,ask(reply))).toMatchObject({difficulty:'moderate',importance:'normal',source:'rules'});
  expect(await classifyTask(unclear)).toMatchObject({difficulty:'moderate',source:'rules',asked:false});
  expect(parseClass('{"difficulty":"expert","importance":"critical"}')).toEqual({difficulty:'expert',importance:'critical'});
  expect(parseClass('no json')).toBeNull();
 });

 it('the start table never goes down when the task gets harder or more important',()=>{
  const rank=(difficulty:typeof difficulties[number],importance:typeof importances[number])=>{const rung=startRung({difficulty,importance});return tiers.indexOf(rung.tier)*3+rung.stage;};
  for(const [d,difficulty] of difficulties.entries())for(const [i,importance] of importances.entries()){
   if(d>0)expect(rank(difficulty,importance)).toBeGreaterThanOrEqual(rank(difficulties[d-1]!,importance));
   if(i>0)expect(rank(difficulty,importance)).toBeGreaterThanOrEqual(rank(difficulty,importances[i-1]!));
  }
  expect(Object.keys(startTable)).toEqual([...difficulties]);
  // Nothing starts on frontier (owner, 2026-12-21: start low, climb one step on failure); heavy only for hard-and-important or expert work;
  // an ordinary development task (moderate/normal) starts on standard, and a trivial one never leaves light.
  for(const difficulty of difficulties)for(const importance of importances)expect(startRung({difficulty,importance}).tier,difficulty+'/'+importance).not.toBe('frontier');
  expect(startRung({difficulty:'moderate',importance:'normal'})).toEqual({tier:'standard',stage:0});
  expect(startRung({difficulty:'hard',importance:'normal'})).toEqual({tier:'standard',stage:1});
  expect(startRung({difficulty:'hard',importance:'critical'}).tier).toBe('heavy');
  expect(importances.every(importance=>startRung({difficulty:'trivial',importance}).tier==='light')).toBe(true);
 });

 it('advises when a named tier is two or more steps above what the task needs, and respects the setting',()=>{
  const simple={difficulty:'simple' as const,importance:'normal' as const};
  expect(adviceFor(simple,'heavy','haiku',true)).toBe('이 작업은 simple/normal로 판정됨 — haiku부터 시작을 권장(지정 유지)');
  expect(adviceFor(simple,'frontier','haiku',false)).toBe('이 작업은 simple/normal로 판정됨 — haiku부터 시작을 권장(판정 사용)');
  // One step above (standard for a light task) or the right tier: no advice.
  expect(adviceFor(simple,'standard','haiku',true)).toBe('');
  expect(adviceFor(simple,'light','haiku',true)).toBe('');
  expect(adviceFor({difficulty:'hard',importance:'high'},'heavy','opus',true)).toBe('');
  expect(tierGap('frontier','light')).toBe(3);
  expect(defaultModelEscalation.respectExplicit).toBe(true);
  expect(ModelEscalation.parse({respectExplicit:false}).respectExplicit).toBe(false);
 });
});
