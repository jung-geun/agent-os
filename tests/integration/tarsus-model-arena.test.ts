import {readFileSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import Fastify from 'fastify';
import {expect,it,vi} from 'vitest';
import {Database} from '@agent-os/db';
import {AppError,type Principal} from '@agent-os/contracts';
import {arenaKinds,type ArenaProposal} from '@agent-os/contracts/model-arena';
import {arenaConfigs,arenaDayMs,fetchArenaSnapshot,type ArenaConfig} from '../../apps/control/src/model-arena-data.ts';
import {arenaDiscordCard,DiscordModelArena} from '../../apps/control/src/model-arena-discord.ts';
import type {DiscordBridge} from '../../apps/control/src/discord-approvals.ts';
import type {Interaction} from '../../apps/control/src/discord-ask.ts';
import {ArenaRecorder} from '../../apps/control/src/model-arena-record.ts';
import {registerModelArenaRoutes} from '../../apps/control/src/model-arena-routes.ts';
import {arenaTaskKind,buildArenaTable,mapArenaNames,type ArenaConnection} from '../../apps/control/src/model-arena-rules.ts';
import {arenaFile,ModelArena} from '../../apps/control/src/model-arena.ts';

// LM Arena AI, Leaderboard Dataset (CC BY 4.0), sampled 2026-12-26; see docs/model-arena.md.
const fixture=JSON.parse(readFileSync(new URL('../fixtures/model-arena-2026-12.json',import.meta.url),'utf8')) as Record<ArenaConfig,Record<string,unknown>[]>;
const sol='claude-sonnet-5-5',opus='claude-opus-5-6',oldOpus='claude-opus-5-5',fable='claude-fable-5-2',astra='gpt-6.3-astra',neon='gemini-4-neon',helium='gemini-helium';
const model=(id:string,efforts=['high','medium','xhigh'])=>({id,efforts});
const connections:ArenaConnection[]=[
 {providerId:'anthropic',status:'configured',models:[model(sol),model(opus),model(oldOpus),model(fable),model('claude-sonnet-5-6',['high','medium','xhigh','max'])]},
 {providerId:'openai',status:'configured',models:[model(astra)]},
 {providerId:'antigravity-cli',status:'configured',models:[model(neon),model(helium)]},
];
const sha=(n:number)=>n.toString(16).padStart(40,'0');
const modify=(rows:typeof fixture,config:ArenaConfig,name:string,category:string,set:Record<string,unknown>)=>{
 const row=rows[config].find(row=>row.model_name===name&&row.category===category);if(!row)throw new Error('fixture row missing');Object.assign(row,set);
};
function env(rows=structuredClone(fixture),catalogue: ArenaConnection[]=structuredClone(connections)){
 const files=new Map<string,string>(),notify=vi.fn(async()=>{}),onError=vi.fn(),requests:string[]=[];
 let now=Date.parse('2026-12-26T00:00:00Z'),revision=1,leader=true,fail:string|null=null,metadataCount=0,moving=false;
 const fetcher:typeof fetch=async(input,init)=>{
  const url=new URL(String(input));requests.push(url.href);expect(init?.redirect).toBe('error');expect(init?.signal).toBeDefined();
  if(url.host==='huggingface.co')return Response.json({sha:sha(revision+(moving&&++metadataCount===2?1:0)),lastModified:new Date(now).toISOString()});
  expect(url.host).toBe('datasets-server.huggingface.co');expect(url.searchParams.get('split')).toBe('latest');
  const config=url.searchParams.get('config') as ArenaConfig;
  if(fail===config)return new Response('unavailable',{status:503});
  const offset=Number(url.searchParams.get('offset')),length=Number(url.searchParams.get('length')),selected=rows[config];
  return Response.json({num_rows_total:selected.length,rows:selected.slice(offset,offset+length).map((row,index)=>({row_idx:offset+index,row}))});
 };
 const options={store:{get:async(name:string)=>files.get(name),set:async(name:string,data:string)=>{files.set(name,data);}},leader:()=>leader,connections:async()=>catalogue,fetcher,now:()=>now,notify,onError};
 const arena=new ModelArena(options);
 return {arena,files,requests,notify,onError,options,rows,catalogue,fetcher,leader:(value:boolean)=>{leader=value;},fail:(value:string|null)=>{fail=value;},moving:()=>{moving=true;metadataCount=0;},next:(n=revision+1)=>{revision=n;now+=arenaDayMs;}};
}
const proposal=async(arena:ModelArena)=>(await arena.view()).proposal as ArenaProposal;
const rules=async(arena:ModelArena)=>(await arena.view()).approved?.rules;

it('reads only changed revisions, once per day, only from the leader, and keeps good files through errors and off',async()=>{
 const f=env();f.leader(false);await f.arena.collect();expect(f.requests).toHaveLength(0);
 f.leader(true);await Promise.all([f.arena.collect(),f.arena.collect()]);
 expect(f.requests).toHaveLength(arenaConfigs.length+2);expect(f.notify).toHaveBeenCalledTimes(1);
 expect((await f.arena.view()).latest?.sha).toBe(sha(1));
 expect((await f.arena.pick('code')).first).toBeNull();
 f.next(1);await f.arena.collect();expect(f.requests).toHaveLength(arenaConfigs.length+3);
 f.next();f.fail('text');await f.arena.collect();expect(f.onError).toHaveBeenCalledOnce();expect((await f.arena.view()).latest?.sha).toBe(sha(1));
 f.fail(null);f.requests.length=0;await new ModelArena(f.options).collect();expect(f.requests).toHaveLength(0);
 f.next();await f.arena.setEnabled(false);await f.arena.collect();expect(f.requests).toHaveLength(0);
 await f.arena.setEnabled(true);await f.arena.collect();expect((await f.arena.view()).latest?.sha).toBe(sha(3));
 const snapshots=Object.values(JSON.parse(f.files.get(arenaFile)!)).filter(value=>value&&typeof value==='object'&&'rows' in value);
 expect(snapshots).toEqual(expect.arrayContaining([expect.objectContaining({revision:expect.objectContaining({sha:sha(1)})}),expect.objectContaining({revision:expect.objectContaining({sha:sha(3)})})]));
});
it('paginates, rejects oversized/invalid rows and never publishes a moving revision',async()=>{
 const f=env();f.rows.text.push(...Array.from({length:104},(_,i)=>({...fixture.text[0],model_name:`unknown-${i}`})));const abort=new AbortController();
 await expect(fetchArenaSnapshot(f.fetcher,null,abort.signal)).resolves.toMatchObject({rows:{text:expect.arrayContaining([expect.objectContaining({name:'unknown-103'})])}});
 expect(f.requests.some(url=>url.includes('config=text&split=latest&offset=100'))).toBe(true);
 f.moving();await f.arena.collect();expect((await f.arena.view()).latest).toBeNull();
 const broken=env();delete broken.rows.agent[0]!.score_ci_upper;await broken.arena.collect();expect((await broken.arena.view()).latest).toBeNull();
 const fetcher:typeof fetch=async()=>new Response('x',{headers:{'content-length':'99999999'}});
 await expect(fetchArenaSnapshot(fetcher,null,abort.signal)).rejects.toThrow('Arena response rejected');
});
it('maps exact ID/name and effort only; does not guess an ambiguous name or Max',()=>{
 const names=['Claude Opus 5.6 (High)','GPT-6.3 Astra (Medium)','Gemini 4 Neon (xHigh)','Claude Sonnet 5.6 (Max)','Claude Opus 5.8 (High)','Claude Opus 5.6 (Super)'];
 const mapped=mapArenaNames(names,connections);
 expect(names.slice(0,4).map(name=>mapped.matches.get(name)?.model)).toEqual([{id:opus,effort:'high'},{id:astra,effort:'medium'},{id:neon,effort:'xhigh'},{id:'claude-sonnet-5-6',effort:'max'}]);
 expect(mapped.unmapped.map(item=>item.reason)).toEqual(['unknown','effort']);
 expect(mapArenaNames(['Claude Sonnet 5.6 (Max)'],[{status:'configured',models:[model('claude-sonnet-5-6',['xhigh'])]}]).unmapped).toEqual([{name:'Claude Sonnet 5.6 (Max)',reason:'effort'}]);
 const ambiguous=mapArenaNames([names[0]!],[...connections,{status:'configured',models:[{id:'unrelated-id',name:'Claude Opus 5.6',efforts:['high']}]}]);
 expect(ambiguous).toMatchObject({unmapped:[{reason:'ambiguous'}]});
});
it('needs the score itself to reach the minimum (a high upper CI is not enough), puts known cheap cost first and excludes agy from tool work and frontier/Max from all defaults',async()=>{
 const f=env();await f.arena.collect();const p=await proposal(f.arena);
 for(const kind of arenaKinds){
  expect(p.table.rules[kind].order.every(item=>!item.frontier&&item.effort!=='max')).toBe(true);
  if(kind!=='writing')expect(p.table.rules[kind].order.some(item=>item.id===neon||item.id===helium)).toBe(false);
 }
 expect(p.table.rules.code.approvalOnly.some(item=>item.id===astra||item.id===fable)).toBe(true);
 expect(p.table.rules.light.maxOnly.some(item=>item.id==='claude-sonnet-5-6')).toBe(true);
 expect(p.table.rules.writing.order.some(item=>item.id===neon)).toBe(true);
 expect(p.table.rules.code.order[0]?.id).toBe(sol);
 const data=(await fetchArenaSnapshot(f.fetcher,null,new AbortController().signal))!;
 const target=data.rows.agent_task_outcome.find(r=>r.name==='Claude Sonnet 5.5 (High)'&&r.category==='code')!;
 Object.assign(target,{score:1150,lower:1130,upper:1170});
 data.rows.agent.find(r=>r.name==='Claude Sonnet 5.5 (High)')!.cost=null;
 const rec=buildArenaTable(data,connections).table.rules.code;
 expect(rec.order.at(-1)).toMatchObject({id:sol,cost:null});
 target.score=1149;expect(buildArenaTable(data,connections).table.rules.code.order.every(item=>item.id!==sol)).toBe(true);
});
it('honors stale IDs, manager edits, pinned fallback and refuses frontier, Max or injected order entries',async()=>{
 const f=env();await f.arena.collect();const p=await proposal(f.arena),code=p.table.rules.code,modelRef=({id,effort}:typeof code.order[number])=>({id,effort});
 const old=code.order.find(item=>item.id===oldOpus)!;
 await expect(f.arena.decide(p.id,{decision:'approve'},'guest')).rejects.toMatchObject({status:403});
 await expect(f.arena.decide(randomUUID(),{decision:'approve'},'owner')).rejects.toMatchObject({status:409});
 await expect(f.arena.decide(p.id,{decision:'approve',edits:{code:{order:code.order.map(modelRef),pin:{id:astra,effort:'medium'}}}},'manager')).rejects.toMatchObject({status:422});
 await f.arena.decide(p.id,{decision:'approve',edits:{code:{order:code.order.toReversed().map(modelRef),pin:modelRef(old)}}},'manager');
 expect((await f.arena.pick('code')).first).toEqual(modelRef(old));
 expect((await rules(f.arena))?.code.order[0]?.id).toBe(code.order.at(-1)?.id);
 f.catalogue[0]!.models=f.catalogue[0]!.models.filter(item=>item.id!==oldOpus);
 expect((await new ModelArena(f.options).pick('code')).first?.id).not.toBe(oldOpus);
});
it('requires the same CI-separated change in two different snapshots; refusal is durable',async()=>{
 const f=env();await f.arena.collect();await f.arena.decide((await proposal(f.arena)).id,{decision:'approve'},'owner');
 // Give the previous cheapest model insufficient CI so a substantially different candidate becomes first.
 modify(f.rows,'agent_task_outcome','Claude Sonnet 5.5 (High)','code',{index_score:900,index_score_ci_lower:880,index_score_ci_upper:930});
 modify(f.rows,'agent_task_outcome','Claude Opus 5.5 (High)','code',{index_score:1450,index_score_ci_lower:1430,index_score_ci_upper:1470});
 f.next();await f.arena.collect();expect((await f.arena.view()).proposal).toBeNull();
 f.next(2);await f.arena.collect();expect((await f.arena.view()).proposal).toBeNull();
 f.next();await f.arena.collect();const pending=await proposal(f.arena);expect(pending.reasons.code).toBe('score');
 expect((await f.arena.pick('code')).first?.id).toBe(sol);
 await f.arena.decide(pending.id,{decision:'refuse'},'manager');
 for(let i=0;i<2;i++){f.next();await new ModelArena(f.options).collect();}
 expect((await rules(f.arena))?.code.order[0]?.id).toBe(sol);
 expect((await f.arena.view()).proposal).toBeNull();expect(f.notify).toHaveBeenCalledTimes(2);
});
it('proposes a persistent 30% cost change and carries pins across a later proposal',async()=>{
 const f=env();await f.arena.collect();const p=await proposal(f.arena),rule=p.table.rules.code;
 const first=rule.order[0]!,pick=({id,effort}:typeof first)=>({id,effort});
 await f.arena.decide(p.id,{decision:'approve',edits:{code:{order:rule.order.map(pick),pin:pick(first)}}},'owner');
 modify(f.rows,'agent','Claude Sonnet 5.5 (High)','overall',{cost_per_task_p50:first.cost!*1.29});
 for(let i=0;i<2;i++){f.next();await f.arena.collect();}
 expect((await f.arena.view()).proposal).toBeNull();
 modify(f.rows,'agent','Claude Sonnet 5.5 (High)','overall',{cost_per_task_p50:first.cost!*1.3});
 f.next();await f.arena.collect();expect((await f.arena.view()).proposal).toBeNull();
 f.next();await f.arena.collect();const next=await proposal(f.arena);
 expect(next.reasons.code).toBe('cost');expect(next.table.rules.code.pin).toMatchObject(pick(first));
 await f.arena.decide(next.id,{decision:'approve'},'owner');expect((await f.arena.pick('code')).first).toEqual(pick(first));
});
it('uses deterministic local task kinds and keeps ambiguous writing out of the tool-free category',()=>{
 expect([arenaTaskKind('task','Rename these items'),arenaTaskKind('coding','Fix the bug'),arenaTaskKind('coding','설계 변경'),arenaTaskKind('coding','CSS responsive layout'),arenaTaskKind('task','Write a draft without using tools')]).toEqual(arenaKinds);
 expect(arenaTaskKind('task','Write the report after reading files')).toBe('light');
});
it('shows the old and new Arena card, and rejects non-managers on the Discord interaction',async()=>{
 const f=env();await f.arena.collect();const view=await f.arena.view(),id=view.proposal!.id;
 expect(arenaDiscordCard(view)?.embeds[0]?.fields).toHaveLength(5);
 expect(JSON.stringify(arenaDiscordCard(view))).toContain('CC BY 4.0');
 const respond=vi.fn(async()=>{}),followup=vi.fn(async()=>{}),bridge={respond,followup} as unknown as DiscordBridge;
 const discord=new DiscordModelArena(f.arena,user=>user==='12345');discord.attach(bridge);
 const event=(user:string)=>({user:{id:user},data:{custom_id:`arena:${id}:approve`}} as Interaction);
 await discord.interact(event('54811'));expect(followup).not.toHaveBeenCalled();expect((await f.arena.view()).approved).toBeNull();
 const interactEdit={...event('12345'),data:{custom_id:`arena:${id}:apply`,components:[{components:[{custom_id:'code',value:'고정=2'}]}]}} as Interaction;
 await discord.interact(interactEdit);
 expect(followup).toHaveBeenCalledOnce();expect((await f.arena.view()).approved?.rules.code.pin).toMatchObject({id:view.proposal!.table.rules.code.order[1]!.id});
});
it('keeps web mutations behind owner and CSRF checks, rejecting delegated owners',async()=>{
 const f=env();await f.arena.collect();const app=Fastify();
 app.setErrorHandler((error,_request,reply)=>error instanceof AppError?reply.code(error.status).send({code:error.code}):reply.send(error));
 const owner:Principal={id:'owner:test',kind:'owner',permissions:['*'],prefixes:['']};
 registerModelArenaRoutes(app,{arena:f.arena,recorder:{cells:async()=>[]},auth:{ownerPrincipal:async()=>owner,requireOwnerMutation:async headers=>{
  if(!headers.has('x-agent-os-csrf'))throw new AppError('forbidden','CSRF',403);
  return headers.has('x-delegated')?{...owner,delegated:true}:owner;
 }}});
 try{
  const url=`/api/model-arena/proposals/${(await proposal(f.arena)).id}`,payload={decision:'approve'};
  expect((await app.inject({url:'/api/model-arena'})).headers['cache-control']).toBe('no-store');
  expect((await app.inject({method:'POST',url,payload})).statusCode).toBe(403);
  expect((await app.inject({method:'POST',url,payload,headers:{'x-agent-os-csrf':'valid','x-delegated':'1'}})).statusCode).toBe(403);
  expect((await app.inject({method:'POST',url,payload,headers:{'x-agent-os-csrf':'valid'}})).statusCode).toBe(200);
 }finally{await app.close();}
});
it('records only the first actual model and withholds comparisons below 20 completed runs per cell',async()=>{
 const db=new Database(':memory:');await db.migrate();
 const recorder=new ArenaRecorder(db,{pick:async()=>({first:{id:sol,effort:'high'},revision:sha(1)})});
 const session=randomUUID(),parent=randomUUID();
 try{
  await db.sql`INSERT INTO native_sessions(id,title,channel) VALUES(${session},'Arena fixture','console')`;
  await db.sql`INSERT INTO native_runs(id,session_id,role,prompt,prompt_hash,state) VALUES(${parent},${session},'main','',${'0'.repeat(64)},'running')`;
  for(let i=0;i<20;i++){
   const id=randomUUID();
   await db.sql`INSERT INTO native_runs(id,session_id,parent_run_id,role,prompt,prompt_hash,state) VALUES(${id},${session},${parent},'coding','',${'0'.repeat(64)},'running')`;
   await recorder.start({runId:id,role:'coding',prompt:'Fix the bug',actualId:opus,actualEffort:'high'});
   await recorder.start({runId:id,role:'coding',prompt:'Fix the bug',actualId:fable,actualEffort:'high'});
   expect((await recorder.cells())[0]?.count??0).toBe(i);
   await db.sql`UPDATE native_runs SET state=${i===0?'failed':'succeeded'},total_tokens=100,finished_at=${new Date().toISOString()} WHERE id=${id}`;
   if(i===18){expect(await recorder.cells()).toMatchObject([{count:19,result:null}]);expect(await recorder.stats()).toMatchObject([{kind:'code',id:opus,effort:'high',runs:19,successRate:18/19}]);}
  }
  expect(await recorder.cells()).toMatchObject([{kind:'code',count:20,actual:{id:opus,effort:'high'},wouldPick:{id:sol,effort:'high'},result:{successRate:0.95,meanTokens:100}}]);
  expect(await recorder.stats()).toMatchObject([{kind:'code',id:opus,effort:'high',runs:20,successRate:0.95}]);
 }finally{await db.close();}
});

it('tarsus collects a dataset over the old 2000 row limit and preserves bounded pagination',async()=>{
 const f=env();f.rows.text.push(...Array.from({length:2101},(_,i)=>({...fixture.text[0],model_name:`large-fixture-${i}`})));
 const result=await fetchArenaSnapshot(f.fetcher,null,new AbortController().signal);
 expect(result!.rows.text.length).toBe(f.rows.text.length);
 expect(f.requests.some(url=>url.includes('config=text&split=latest&offset=2000'))).toBe(true);
});
it('tarsus fuses exact local model and effort while keeping the existing approved selection',async()=>{
 const f=env();await f.arena.collect();const p=await proposal(f.arena);
 await f.arena.decide(p.id,{decision:'approve'},'owner');
 const before=await f.arena.pick('code');
 const view=await f.arena.view([{kind:'code',id:sol,effort:'high',runs:19,successRate:1},{kind:'code',id:sol,effort:'low',runs:1000,successRate:0}]);
 const item=view.fused!.rules.code.order.find(c=>c.id===sol&&c.effort==='high')!;
 expect(item.fusion?.localRuns).toBe(19);expect(item.fusion?.localWeight).toBeCloseTo(19/59);
 expect(await f.arena.pick('code')).toEqual(before);
});
it('tarsus exposes a plain Korean collection error and clears it after success',async()=>{
 const f=env();f.fail('text');await f.arena.collect();expect((await f.arena.view()).lastError).toContain('가져오거나 검증하지 못했습니다');
 f.next();f.fail(null);await f.arena.collect();const view=await f.arena.view();expect(view.lastError).toBeNull();expect(view.successAt).not.toBeNull();
});

it('tarsus rejects a dataset beyond the safety bound without publishing a partial snapshot',async()=>{
 const f=env();
 const fetcher:typeof fetch=async(input,init)=>{
  const url=new URL(String(input));
  if(url.searchParams.get('config')==='text')return Response.json({num_rows_total:20001,rows:[{row_idx:0,row:fixture.text[0]}]});
  return f.fetcher(input,init);
 };
 await expect(fetchArenaSnapshot(fetcher,null,new AbortController().signal)).rejects.toThrow();
});
