import {randomUUID} from 'node:crypto';
import {mkdir} from 'node:fs/promises';
import {join} from 'node:path';
import {afterAll,beforeAll,describe,expect,it,vi} from 'vitest';
import type {ModelStreamRequest} from '@agent-os/contracts';
import {nativeCallLimits,type NativeQuestion} from '@agent-os/contracts/native-agent';
import {studioDeliveryCardTool,studioFrameIsolation,studioSharingLockedMessage} from '@agent-os/contracts/studio-share';
import {contentDestinations} from '../../apps/control/src/content-destinations.ts';
import {NativeAgentService} from '../../apps/control/src/native-agent.ts';
import {AsyncQuestions,mayAnswer} from '../../apps/control/src/native-async.ts';
import {confirmQuestion} from '../../apps/control/src/native-safety.ts';
import type {NativeRunContext} from '../../apps/control/src/native-requester.ts';
import {toolRulesFor} from '../../apps/control/src/native-tools-openclaw/policy.ts';
import {openClawRunTools,type OpenClawRunDeps} from '../../apps/control/src/native-tools-openclaw/run-tools.ts';
import {installStudio} from '../../apps/control/src/studio-tools.ts';
import {deliveryCard,deliveryTitle} from '../../apps/control/src/studio-delivery-card.ts';
import {connectionId,nativeSpec,scriptedModel,toolResults,type Turn} from './native-model.ts';
import {shareHarness,type ShareHarness} from './studio-share-harness.ts';

const sessionId=randomUUID(),target='slack:C0FAKE01/1234.5678',neighbor='slack:C0FAKE01',origin='https://console.example';
const viewerLogin='reader@example.com',otherLogin='other@example.com';
const day=86_400_000,approve=true;
let h:ShareHarness,viewerId:string;
beforeAll(async()=>{
 h=await shareHarness({origin:()=>origin});
 await h.f.db.sql`INSERT INTO native_sessions(id,title,channel) VALUES(${sessionId},'Fake chat','console')`;
 viewerId=await h.account(viewerLogin);await h.account(otherLogin);
},60_000);
afterAll(async()=>{await h?.close();});

async function setup({foreign=false,title='Share fixture'}:{foreign?:boolean;title?:string}={}){
 const {artifact:{id:artifactId}}=await h.studio.create({kind:'code',title,entry:'hello.txt',content:'first version'},{author:'owner',...foreign?{}:{sessionId}});
 let grants=[target],channel='console',transfer=false,tainted=false,label='Slack #fake-channel',publicOrigin:string|null=origin,deliver:()=>Promise<void>=async()=>{};
 const ask=vi.fn<NonNullable<NativeRunContext['approveArtifactDelivery']>>().mockResolvedValue(approve);
 const getSession=vi.fn(async(id:string)=>({id,channel,title:'Fake chat',parentSessionId:null}));
 const getArtifact=vi.fn((id:string,version?:number)=>h.studio.read(id,version));
 const create=vi.fn(h.shares.createDeliveryShare.bind(h.shares)),viewer=vi.fn(h.shares.deliveryViewer.bind(h.shares));
 const sendConnector=vi.fn(async(_target:string,_message:string,authorize:()=>Promise<void>)=>{await deliver();await authorize();}),append=vi.fn(async()=>{});
 const checkConnector=vi.fn(async()=>({label}));
 const store={get:async()=>JSON.stringify({targets:grants,confirm:false}),set:vi.fn(async()=>{})};
 const claims=new Set<string>();
 const destinations=contentDestinations({sessions:{list:async()=>[],get:getSession,append},connectorTargets:async()=>grants,checkConnector,sendConnector,claim:async key=>!claims.has(key)&&!!claims.add(key)});
 const sessions={get:getSession,list:async()=>[],turns:async()=>[],create:async()=>({id:sessionId}),submit:async()=>({runId:randomUUID()}),completion:async()=>({state:'succeeded',finalText:null,errorMessage:null})};
 const deps:OpenClawRunDeps={store,workspaceRoot:'.',rules:toolRulesFor(store),destinations,sessions,artifactDelivery:{store:{read:getArtifact},publicOrigin:()=>publicOrigin,shares:{get open(){return h.shares.open;},share:h.shares.share.bind(h.shares),deliveryViewer:viewer,createDeliveryShare:create,checkDeliveryShare:h.shares.checkDeliveryShare.bind(h.shares),revokeDeliveryShare:h.shares.revokeDeliveryShare.bind(h.shares)}}};
 const run:NativeRunContext={runId:randomUUID(),sessionId,role:'main',authority:()=>({requester:{kind:'owner'},taintedBy:undefined}),afterRun:()=>{},runRole:()=>'owner',transferBlocked:()=>tainted,wasSessionTransfer:async()=>transfer,approveArtifactDelivery:ask};
 const execute=(patch:Record<string,unknown>={},signal?:AbortSignal)=>openClawRunTools(deps,run).find(tool=>tool.name==='message')!.execute('this-call',{action:'artifact_share',artifactId,target,viewerLogin,...patch},signal);
 return {artifactId,execute,ask,getArtifact,getSession,checkConnector,sendConnector,append,create,viewer,run,grants:(next:string[])=>{grants=next;},place:(next:string)=>{channel=next;},transfer:()=>{transfer=true;},taint:()=>{tainted=true;},rename:(next:string)=>{label=next;},origin:(next:string|null)=>{publicOrigin=next;},beforeSend:(fn:()=>Promise<void>)=>{deliver=fn;},path:'/api/studio/artifacts/'+artifactId+'/share'};
}
const item=(id:string)=>'/shared/api/items/'+id;

describe('tarsus owner-approved artifact delivery (fake connectors)',()=>{
 it('reserves a separate approval for this tool call and lets only the owner answer it',()=>{
  const questions=new AsyncQuestions(),toolCallId='delivery-call',runId=randomUUID();
  const card=confirmQuestion('Read-only artifact link',toolCallId,null,{tool:studioDeliveryCardTool,input:''});
  const old=questions.add({runId,sessionId,toolCallId:'ordinary-call',requester:{kind:'owner'},question:{question:card.question,kind:'text'}})!.ask;
  const approval=questions.add({runId,sessionId,toolCallId,requester:{kind:'owner'},question:card})!.ask;
  expect(approval).not.toBe(old);
  expect(questions.add({runId,sessionId,toolCallId,requester:{kind:'owner'},question:card})!.ask).toBe(approval);
  expect(mayAnswer(approval,{kind:'owner'})).toBe(true);
  expect(mayAnswer(approval,{kind:'slack',userId:'UFAKE',manager:true})).toBe(false);
  expect(mayAnswer(approval,null)).toBe(false);
 });
 it('approves the exact version and destination, sends only a viewer URL, and pins one account for seven days',async()=>{
  const t=await setup();
  t.ask.mockImplementationOnce(async()=>{
   expect(t.create).not.toHaveBeenCalled();expect(t.sendConnector).not.toHaveBeenCalled();
   // Changed while the card waits: what goes out is what the card showed.
   await h.studio.update(t.artifactId,{baseVersion:1,content:'second version'},{author:'owner'});
   await h.studio.patch(t.artifactId,{title:'Renamed while asking'});
   return approve;
  });
  const result=await t.execute();
  expect(t.ask).toHaveBeenCalledExactlyOnceWith(expect.anything(),expect.objectContaining({toolCallId:'this-call'}));
  const {summary,details}=t.ask.mock.calls[0]![0];
  for(const part of [target,viewerLogin,'버전 1','7일'])expect(summary).toContain(part);
  const lines=details.split('\n');
  expect(lines.slice(0,7)).toEqual(['제목: Share fixture','종류: 코드','버전: 1 (지금 최신) · 이 버전만 보입니다','열람자: '+viewerLogin+' (로그인해야 열립니다)','보낼 곳: Slack #fake-channel ('+target+')',expect.stringMatching(/^만료: .+ UTC \(승인 요청 기준 7일\)$/),'아티팩트: '+t.artifactId]);
  expect(lines.slice(7)).toEqual(['내용 미리보기 (hello.txt, 22 B):','│ first version']);
  const share=(await h.shares.share(t.artifactId))!;
  expect(share).toMatchObject({viewerIds:[viewerId],version:1,messenger:true});
  expect(share.expiresAt).toBe(t.create.mock.calls[0]![0].expiresAt);
  expect(lines[5]).toContain(share.expiresAt!.replace('T',' ').replace('.000Z',' UTC'));
  expect(t.sendConnector).toHaveBeenCalledExactlyOnceWith(target,expect.stringContaining(origin+'/shared/'+share.id),expect.any(Function));
  expect(t.sendConnector.mock.calls[0]![1]).not.toMatch(/\/studio\/|\/api\/|invite/);
  expect(JSON.stringify(result)).not.toMatch(/https?:|\/shared\/|\/studio\/|viewerIds/);
  expect(result.details).toEqual({sent:true,artifactId:t.artifactId,version:1,target,expiresAt:share.expiresAt});
  expect(t.append).not.toHaveBeenCalled();
  expect(h.audits).toContainEqual(['studio.shared',expect.objectContaining({artifactId:t.artifactId,shareId:share.id,version:1,messenger:true})]);
  expect((await h.viewer('GET',item(share.id))).statusCode).toBe(401);
  expect((await h.viewer('GET',item(share.id),{cookie:await h.signIn(otherLogin)})).statusCode).toBe(404);
  const cookie=await h.signIn(viewerLogin);
  await h.studio.patch(t.artifactId,{title:'Private new title'});
  const opened=await h.viewer('GET',item(share.id),{cookie});
  expect(opened.statusCode).toBe(200);expect(opened.json()).toMatchObject({title:'Share fixture',files:{'hello.txt':'first version'}});
  expect((await h.owner('PUT',t.path,{viewerIds:[viewerId],version:null,expiresAt:null})).statusCode).toBe(409);
  expect((await h.owner('DELETE',t.path)).json()).toEqual({revoked:true});
  expect((await h.viewer('GET',item(share.id),{cookie})).statusCode).toBe(404);
 });
 it('expires at the approved time even for a newly signed-in viewer',async()=>{
  const t=await setup();await t.execute({expiresInDays:1});
  const share=(await h.shares.share(t.artifactId))!;
  expect(Date.parse(share.expiresAt!)-Date.parse(share.createdAt)).toBeGreaterThan(day-5000);
  expect(Date.parse(share.expiresAt!)-Date.parse(share.createdAt)).toBeLessThanOrEqual(day);
  try{h.clock.ahead=day+1000;expect((await h.viewer('GET',item(share.id),{cookie:await h.signIn(viewerLogin)})).statusCode).toBe(404);}
  finally{h.clock.ahead=0;}
 });
 it('does not create or send on decline, a replaced grant, a changed origin, or an aborted approval',async()=>{
  const declined=await setup();declined.ask.mockResolvedValueOnce(false);
  expect((await declined.execute()).details).toEqual({sent:false});
  expect(declined.create).not.toHaveBeenCalled();expect(declined.sendConnector).not.toHaveBeenCalled();
  for(const [change,status] of [[(t:Awaited<ReturnType<typeof setup>>)=>t.grants([neighbor]),403],[(t:Awaited<ReturnType<typeof setup>>)=>t.origin('https://changed.example'),422],[(t:Awaited<ReturnType<typeof setup>>)=>t.transfer(),403],[(t:Awaited<ReturnType<typeof setup>>)=>t.taint(),403],[(t:Awaited<ReturnType<typeof setup>>)=>t.rename('Slack #other'),403]] as const){
   const t=await setup();t.ask.mockImplementationOnce(async()=>{change(t);return approve;});
   await expect(t.execute()).rejects.toMatchObject({status});
   expect(t.create).not.toHaveBeenCalled();expect(t.sendConnector).not.toHaveBeenCalled();
  }
  const aborted=await setup(),abort=new AbortController();
  aborted.ask.mockImplementationOnce(async()=>{abort.abort();return approve;});
  await expect(aborted.execute({},abort.signal)).rejects.toMatchObject({name:'AbortError'});
  expect(aborted.create).not.toHaveBeenCalled();expect(aborted.sendConnector).not.toHaveBeenCalled();
 });
 it('stays blocked behind the gate as the source has it, also for a card approved before it closed',async()=>{
  const options=(h.shares as unknown as {options:{isolation:unknown}}).options,injected=options.isolation;
  const locked=await setup(),between=await setup(),sent=await setup();
  await sent.execute();
  try{
   options.isolation=studioFrameIsolation;
   await expect(locked.execute()).rejects.toMatchObject({code:'sharing_locked',message:studioSharingLockedMessage});
   for(const fn of [locked.ask,locked.getArtifact,locked.getSession,locked.checkConnector,locked.viewer,locked.create,locked.sendConnector])expect(fn).not.toHaveBeenCalled();
   const delivery={artifactId:locked.artifactId,title:'x',sessionId,viewerId,version:1,expiresAt:new Date(Date.now()+7*day).toISOString()};
   for(const work of [()=>h.shares.deliveryViewer(viewerLogin),()=>h.shares.createDeliveryShare(delivery),()=>h.shares.checkDeliveryShare(randomUUID(),delivery)])await expect(work()).rejects.toMatchObject({code:'sharing_locked'});
   options.isolation=injected;
   between.ask.mockImplementationOnce(async()=>{options.isolation=studioFrameIsolation;return approve;});
   await expect(between.execute()).rejects.toMatchObject({code:'sharing_locked'});
   expect(between.create).not.toHaveBeenCalled();expect(between.sendConnector).not.toHaveBeenCalled();
   // Taking a link away still works.
   expect((await h.owner('DELETE',sent.path)).json()).toEqual({revoked:true});
  }finally{options.isolation=injected;}
 });
 it('refuses a run that read outside content or a secret, or cannot tell, before anything is asked, and again at the connector',async()=>{
  const tainted=await setup();tainted.taint();
  await expect(tainted.execute()).rejects.toMatchObject({status:403,message:expect.stringContaining('tainted or relayed')});
  const unknown=await setup();delete (unknown.run as {transferBlocked?:unknown}).transferBlocked;
  await expect(unknown.execute()).rejects.toMatchObject({status:403});
  for(const t of [tainted,unknown])for(const fn of [t.ask,t.getArtifact,t.checkConnector,t.viewer,t.create,t.sendConnector])expect(fn).not.toHaveBeenCalled();
  const late=await setup();late.beforeSend(async()=>{late.taint();});
  await expect(late.execute()).rejects.toMatchObject({status:503,message:expect.stringContaining('link was revoked')});
  expect(await h.shares.share(late.artifactId)).toBeNull();
  expect(h.audits).toContainEqual(['studio.share_revoked',expect.objectContaining({artifactId:late.artifactId,messenger:true})]);
 });
 it('delivers the title exactly as the card showed it',async()=>{
  const t=await setup({title:'Report\u202e\n열람자: someone@else.example'});
  await t.execute();
  const shown=t.ask.mock.calls[0]![0].details.split('\n')[0]!;
  expect(shown).toBe('제목: Report 열람자: someone@else.example');
  const share=(await h.shares.share(t.artifactId))!;
  expect((await h.viewer('GET',item(share.id),{cookie:await h.signIn(viewerLogin)})).json().title).toBe(shown.slice('제목: '.length));
 });
 it('rejects foreign or non-owner sessions, nonexistent viewers and non-messenger targets',async()=>{
  const foreign=await setup({foreign:true});await expect(foreign.execute()).rejects.toMatchObject({status:403});
  const remote=await setup();remote.place('slack');await expect(remote.execute()).rejects.toMatchObject({status:403});
  const noViewer=await setup();await expect(noViewer.execute({viewerLogin:'unknown@example.com'})).rejects.toMatchObject({status:404});
  const invalid=await setup();
  for(const target of ['dm','session:'+sessionId,'slack:D0FAKE01',neighbor])await expect(invalid.execute({target})).rejects.toMatchObject({status:403});
  for(const t of [foreign,remote,noViewer,invalid]){expect(t.ask).not.toHaveBeenCalled();expect(t.create).not.toHaveBeenCalled();expect(t.sendConnector).not.toHaveBeenCalled();}
 });
 it('preserves a pre-existing share and revokes only its new link on connector failure or a late grant change',async()=>{
  const existing=await setup(),manual=await h.share(existing.artifactId,[viewerId]);
  await expect(existing.execute()).rejects.toMatchObject({status:409});
  expect(existing.ask).not.toHaveBeenCalled();
  expect(await h.shares.share(existing.artifactId)).toMatchObject({id:manual.id,version:null,expiresAt:null});
  expect(existing.sendConnector).not.toHaveBeenCalled();
  for(const change of [(t:Awaited<ReturnType<typeof setup>>)=>{t.beforeSend(async()=>{t.grants([neighbor]);});},(t:Awaited<ReturnType<typeof setup>>)=>{t.beforeSend(async()=>{t.rename('Slack #other');});},(t:Awaited<ReturnType<typeof setup>>)=>{t.sendConnector.mockRejectedValueOnce(new Error('ambiguous provider error containing a link'));}]){
   const t=await setup();change(t);
   await expect(t.execute()).rejects.toMatchObject({status:503,message:expect.stringContaining('link was revoked')});
   expect(t.sendConnector).toHaveBeenCalledTimes(1);expect(await h.shares.share(t.artifactId)).toBeNull();
   t.grants([target]);
   await expect(t.execute()).rejects.toMatchObject({status:503}); // same run/call cannot send again
   expect(t.sendConnector).toHaveBeenCalledTimes(1);expect(await h.shares.share(t.artifactId)).toBeNull();
  }
 });
});

describe('tarsus artifact delivery through a real run (fake model and connector)',()=>{
 let agent:NativeAgentService,script:(request:ModelStreamRequest)=>Turn=()=>({text:'ok'});
 const sendConnector=vi.fn(async(_target:string,_message:string,authorize:()=>Promise<void>)=>{await authorize();});
 beforeAll(async()=>{
  const workspace=join(h.f.config.home,'native-workspace');await mkdir(workspace,{recursive:true});
  agent=new NativeAgentService(h.f.db,{home:h.f.config.home,workspaceRoot:workspace,protectedRoots:[h.f.config.privateDir],environment:{kind:'bare_metal',evidence:['test']},models:scriptedModel(request=>script(request)).api,store:h.f.store,audit:async()=>{},failover:{retries:0},taintConfirmMs:20_000});
  installStudio(agent,{store:h.studio,origin,knownSecrets:()=>[]});
  const store={get:async()=>JSON.stringify({targets:[target],confirm:false}),set:async()=>{}};
  const sessions={get:async(id:string)=>{const item=await agent.getSession(id);return {...item,parentSessionId:item.parentSessionId??null};},list:async()=>[],turns:async()=>[],create:async()=>({id:sessionId}),submit:async()=>({runId:randomUUID()}),completion:async()=>({state:'succeeded',finalText:null,errorMessage:null})};
  const destinations=contentDestinations({sessions:{list:async()=>[],get:sessions.get,append:async()=>{}},connectorTargets:async()=>[target],checkConnector:async()=>({label:'Slack #fake-channel'}),sendConnector});
  const deps:OpenClawRunDeps={store,workspaceRoot:workspace,rules:toolRulesFor(store),destinations,sessions,artifactDelivery:{store:h.studio,shares:h.shares,publicOrigin:()=>origin}};
  // As when the owner has allowed the tool (policy.ts).
  const hidden=agent.toolHidden;agent.toolHidden=(name,main)=>name!=='message'&&hidden(name,main);
  const before=agent.runTools;agent.runTools=run=>[...before(run),...openClawRunTools(deps,run).filter(tool=>tool.name==='message')];
  await agent.start();await agent.updateConfig({enabled:true,connectionId,model:nativeSpec.id,restrictToWorkspace:false});
 },60_000);
 afterAll(async()=>{await agent?.close();});
 const cards=async(id:string)=>(await h.f.db.sql`SELECT payload FROM native_events WHERE session_id=${id} AND type='run.question' ORDER BY seq`).map(row=>(typeof row.payload==='string'?JSON.parse(row.payload):row.payload) as {state:string;ask?:NativeQuestion});
 const start=async(read=false,mode:'auto'|'full'='auto')=>{
  sendConnector.mockClear();
  const session=await agent.createSession({title:'deliver'});await agent.setSessionPermissionMode(session.id,{mode});
  const {artifact}=await h.studio.create({kind:'document',title:'Quarterly',content:JSON.stringify({blocks:[{type:'markdown',text:'# Numbers'}]})},{author:'owner',sessionId:session.id});
  const share:Turn={tools:[{name:'message',args:{action:'artifact_share',artifactId:artifact.id,target,viewerLogin}}]};
  script=request=>{const done=toolResults(request).length;return read&&done===0?{tools:[{name:'artifact_read',args:{id:artifact.id}}]}:done===(read?1:0)?share:{text:'end'};};
  const run=await agent.submit(session.id,{/* An optional tool starts loaded when the request names it. */message:'Use the message tool'+(read?' after artifact_read':''),idempotencyKey:'deliver-'+artifact.id});
  return {session,artifact,run,finish:async()=>agent.completion(run.runId,AbortSignal.timeout(30_000))};
 };
 const waitForCard=async(id:string)=>{for(let turn=0;turn<500;turn++){const found=(await cards(id)).find(event=>event.state==='asked');if(found)return found.ask!;await new Promise(done=>setTimeout(done,20));}throw new Error('no card');};

 it('waits for the owner in person, whatever the mode is switched to, then sends once',async()=>{
  const t=await start(),card=await waitForCard(t.session.id);
  expect(card.call).toMatchObject({tool:studioDeliveryCardTool,input:expect.stringMatching(/^제목: Quarterly\n종류: 문서\n버전: 1 /)});
  expect(card.call!.input).toContain('│ # Numbers');expect(card.call!.input).toContain('보낼 곳: Slack #fake-channel ('+target+')');
  expect(card.options?.map(option=>option.label)).toEqual(['한 번 허용','거절']);
  const answer='질문: '+card.question+'\n답변: 한 번 허용';
  await agent.setSessionPermissionMode(t.session.id,{mode:'manual'});await agent.setSessionPermissionMode(t.session.id,{mode:'auto'});
  await expect(agent.submit(t.session.id,{message:answer,idempotencyKey:'manager-'+t.artifact.id},{kind:'slack',userId:'UFAKE',manager:true} as never)).rejects.toMatchObject({status:403});
  await new Promise(done=>setTimeout(done,300));
  expect(sendConnector).not.toHaveBeenCalled();expect(await h.shares.share(t.artifact.id)).toBeNull();
  await agent.submit(t.session.id,{message:answer,idempotencyKey:'owner-'+t.artifact.id});
  expect((await t.finish()).state).toBe('succeeded');
  const share=(await h.shares.share(t.artifact.id))!;
  expect(share).toMatchObject({viewerIds:[viewerId],version:1,messenger:true});
  expect(sendConnector).toHaveBeenCalledExactlyOnceWith(target,expect.stringContaining('/shared/'+share.id),expect.any(Function));
 },90_000);
 it('full permissions never open the card: the delivery is refused and nothing is shared or sent',async()=>{
  const t=await start(false,'full');
  expect((await t.finish()).state).toBe('succeeded');
  expect(await cards(t.session.id)).toEqual([]);
  expect(sendConnector).not.toHaveBeenCalled();expect(await h.shares.share(t.artifact.id)).toBeNull();
  const results=await h.f.db.sql`SELECT payload FROM native_events WHERE session_id=${t.session.id} AND type='tool.result'`;
  expect(JSON.stringify(results)).toContain('Blocked by full mode');
 },90_000);
 it('a run that read the artifact first is refused without a delivery card',async()=>{
  const t=await start(true);
  // The provenance rule may ask about the call itself; allowing that does not lift the refusal.
  const asked=await Promise.race([waitForCard(t.session.id).catch(()=>null),t.finish().then(()=>null)]);
  if(asked){expect(asked.call?.tool).toBe('message');await agent.submit(t.session.id,{message:'질문: '+asked.question+'\n답변: 한 번 허용',idempotencyKey:'allow-'+t.artifact.id});}
  expect((await t.finish()).state).toBe('succeeded');
  expect((await cards(t.session.id)).filter(event=>event.ask?.call?.tool===studioDeliveryCardTool)).toEqual([]);
  expect(sendConnector).not.toHaveBeenCalled();expect(await h.shares.share(t.artifact.id)).toBeNull();
  const results=await h.f.db.sql`SELECT payload FROM native_events WHERE session_id=${t.session.id} ORDER BY seq`;
  expect(JSON.stringify(results)).toContain('tainted or relayed run cannot share');
 },90_000);
});

describe('the approval card',()=>{
 const card=(kind:Parameters<typeof deliveryCard>[0]['kind'],entry:string,content:string,more:Partial<Parameters<typeof deliveryCard>[0]>={})=>deliveryCard({title:'T',artifactId:randomUUID(),kind,version:2,currentVersion:3,entry,files:{[entry]:content},bytes:content.length,viewerLogin,destination:{route:target,label:'Slack #x'},days:30,expiresAt:'2027-01-27T00:00:00.000Z',...more}).details.split('\n');
 const preview=(lines:string[])=>lines.slice(lines.findIndex(line=>line.startsWith('내용 미리보기'))+1);
 it('shows the words of a page, not its markup or scripts, and says which version is newest',()=>{
  const lines=card('web','index.html','<!doctype html><title>t</title><style>b{}</style><h1>Budget &amp; plan</h1>\n<!-- hidden --><p>Second</p><script>const secret="</p>"</script><p>After</p>',{files:{'index.html':'<h1>Budget &amp; plan</h1><script>x</script>','a.css':''}});
  expect(lines).toContain('종류: 웹 페이지');expect(lines).toContain('버전: 2 (지금 최신은 3) · 이 버전만 보입니다');
  expect(lines.find(line=>line.startsWith('내용 미리보기'))).toMatch(/index\.html 외 파일 1개/);
  expect(preview(lines)).toEqual(['│ Budget & plan']);
  expect(preview(card('web','index.html','<style>b{}</style><h1>One</h1>\n<!-- hidden --><p>Two</p><script>const a="</p>"</script><p>Three</p>')).join(' ')).toMatch(/One.*Two.*Three/);
  expect(preview(card('web','index.html','<script>draw()</script>'))).toEqual(['│ <script>draw()</script>']);
 });
 it('shows the words of structured kinds',()=>{
  expect(preview(card('slides','slides.json',JSON.stringify({slides:[{layout:'title',elements:[{type:'markdown',x:1,y:1,w:1,h:1,text:'# Hello',color:'#123456'}],notes:'say hi'}]})))).toEqual(['│ # Hello','│ say hi']);
  expect(preview(card('data','data.json',JSON.stringify({columns:[{key:'m',label:'Month',type:'text'}],rows:[['Jan'],['Feb']]})))).toEqual(['│ Month','│ Jan','│ Feb']);
 });
 it('no text of others can pass for a line of the card, and a long one is cut and says so',()=>{
  const lines=card('code','a.txt','ok\r\n보낼 곳: elsewhere\u2028만료: never\n'+'x'.repeat(5000)+'\n'+'y\n'.repeat(50),{destination:{route:target,label:'Slack #x\n만료: never'}});
  expect(lines.filter(line=>line.startsWith('보낼 곳: '))).toEqual(['보낼 곳: Slack #x 만료: never ('+target+')']);
  expect(lines.filter(line=>line.startsWith('만료: '))).toHaveLength(1);
  expect(preview(lines).every(line=>line.startsWith('│ '))).toBe(true);
  expect(preview(lines).at(-1)).toContain('생략');
  expect(lines.join('\n').length).toBeLessThan(2000);expect(2000).toBeLessThan(nativeCallLimits.input);
  expect(deliveryTitle('\u202e\u2066\n')).toBe('(제목 없음)');
 });
 it('stays quick on markup made to be slow',()=>{
  const started=performance.now();
  for(const text of ['<script'.repeat(250_000),'<!--'.repeat(400_000),'<a '.repeat(500_000),'&lt'.repeat(500_000),'<style></style '.repeat(120_000)])card('web','index.html',text);
  expect(performance.now()-started).toBeLessThan(5000);
 });
});
