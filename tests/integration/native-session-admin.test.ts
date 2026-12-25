import {exportTrajectory,redactExportAccounts} from '../../apps/control/src/native-export.ts';
import {randomUUID} from 'node:crypto';
import {access,mkdir,readdir,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import {NativeAgentService} from '../../apps/control/src/native-agent.ts';
import {agentRoutePolicies} from '../../apps/control/src/agent-route-policy.ts';
import {classifyMigration} from '../../apps/control/src/migration-compat.ts';
import {redactText,sharedExport,shareSettingRows} from '../../apps/control/src/native-share.ts';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';
import {connectionId,nativeSpec,scriptedModel,type Turn} from './native-model.ts';

/*
 * Pin, archive, delete (native-session-admin.ts, migration 0054) and sharing (native-share.ts). Real NativeAgentService and SQLite with
 * a scripted model; files are real files in the fixture's home.
 */
const png=Buffer.concat([Buffer.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a]),Buffer.from('fake-image-bytes')]);
const exists=(path:string)=>access(path).then(()=>true,()=>false);
const fakeKey='sk-fake-AAAAAAAAAAAAAAAAAAAAAAAA';

describe('session pin, archive, delete and share',()=>{
 let f:IntegrationFixture,workspace:string,service:NativeAgentService;
 let release:()=>void=()=>{};
 beforeEach(async()=>{
  f=await integrationFixture();workspace=join(f.config.home,'native-workspace');await mkdir(workspace,{recursive:true});
  const gate=new Promise<void>(resolve=>{release=resolve;});
  const model=scriptedModel(request=>{
   const text=JSON.stringify((request.context as {messages:unknown[]}).messages.at(-1));
   if(text.includes('hold'))return {hold:gate,text:'held'} as Turn;
   if(text.includes('think'))return {thinking:'secret reasoning text',text:'answer with thinking'} as Turn;
   return {text:'answer: '+text.slice(0,20)};
  });
  service=new NativeAgentService(f.db,{home:f.config.home,workspaceRoot:workspace,protectedRoots:[f.config.privateDir],environment:{kind:'bare_metal',evidence:['test']},models:model.api,store:f.store,audit:async()=>{}});
  await service.start();
  await service.updateConfig({enabled:true,connectionId,model:nativeSpec.id,restrictToWorkspace:false});
 },60000);
 afterEach(async()=>{release();await service?.close();await f?.close();},60000);

 const say=async(sessionId:string,message:string)=>{
  const accepted=await service.submit(sessionId,{message,idempotencyKey:randomUUID()});
  expect((await service.completion(accepted.runId,AbortSignal.timeout(20_000))).state).toBe('succeeded');
  return accepted.runId;
 };
 const titles=async(archived?:'hide'|'only')=>(await service.listSessions(archived)).items.filter(item=>item.parentSessionId===null).map(item=>item.title);

 it('migration 0054 is a zero-downtime expand and every new route is classified',async()=>{
  const {readFile}=await import('node:fs/promises');
  const sql=await readFile(join(import.meta.dirname,'..','..','packages','db','migrations','0054_session_management.sql'),'utf8');
  expect(sql.split('\n')[0]).toBe('-- aos:compat expand');
  expect(classifyMigration('0054_session_management.sql',sql)).toMatchObject({compat:'expand',reasons:[]});
  const keys=agentRoutePolicies.map(([method,path])=>method+' '+path);
  for(const route of ['PUT /api/native-agent/sessions/:id/pin','PUT /api/native-agent/sessions/:id/archive','DELETE /api/native-agent/sessions/:id','POST /api/native-agent/import','GET /api/native-agent/shared/:token','POST /api/native-agent/sessions/:id/share','DELETE /api/cli/sessions/:id','POST /api/cli/sessions/import'])expect(keys).toContain(route);
 });

 it('pins a conversation to the top and archives it out of the list into the archive; /pin and /archive do the same from chat',async()=>{
  const a=await service.createSession({title:'첫째'}),b=await service.createSession({title:'둘째'}),c=await service.createSession({title:'셋째'});
  // Same-millisecond creation would make the order a coin toss: give each a distinct time.
  for(const [index,session] of [a,b,c].entries())await f.db.sql`UPDATE native_sessions SET updated_at=${'2026-01-01T00:00:0'+index+'.000Z'} WHERE id=${session.id}`;
  expect(await titles()).toEqual(['셋째','둘째','첫째']);
  await service.sessionAdmin.setPinned(a.id,{value:true});
  expect(await titles()).toEqual(['첫째','셋째','둘째']);
  expect((await service.getSession(a.id)).pinnedAt).toEqual(expect.any(String));
  await service.sessionAdmin.setArchived(b.id,{value:true});
  expect(await titles()).toEqual(['첫째','셋째']);
  expect(await titles('only')).toEqual(['둘째']);
  expect((await service.getSession(b.id)).archivedAt).toEqual(expect.any(String));
  // Archiving a pinned conversation unpins it; un-archiving brings it back.
  await service.sessionAdmin.setArchived(a.id,{value:true});
  expect((await service.getSession(a.id)).pinnedAt).toBeNull();
  await service.sessionAdmin.setArchived(b.id,{value:false});
  expect(await titles()).toEqual(['셋째','둘째']);
  const pinned=await service.submit(c.id,{message:'/pin',idempotencyKey:randomUUID()});
  expect((await service.completion(pinned.runId,AbortSignal.timeout(20_000))).finalText).toContain('고정했습니다');
  expect((await service.getSession(c.id)).pinnedAt).toEqual(expect.any(String));
  const archive=await service.submit(c.id,{message:'/archive',idempotencyKey:randomUUID()});
  expect((await service.completion(archive.runId,AbortSignal.timeout(20_000))).finalText).toContain('보관함');
  expect(await titles('only')).toEqual(expect.arrayContaining(['셋째']));
  await expect(service.sessionAdmin.setPinned(randomUUID(),{value:true})).rejects.toMatchObject({status:404});
  await expect(service.sessionAdmin.setPinned(a.id,{value:'yes'})).rejects.toBeDefined();
 });

 it('deletes a conversation with its sub-session, runs, journal, transcript and attachments; a fork keeps what it shares',async()=>{
  const session=await service.createSession({title:'지울 대화'}),run=await say(session.id,'alpha');
  await say(session.id,'bravo');
  const [item]=await service.attachments.save([{name:'a.png',mimeType:'image/png',data:png}]);
  await service.attachments.bindRun(run,[item!]);
  const transcript=join(f.config.home,'native-agent','sessions',session.id+'.json');
  expect(await exists(transcript)).toBe(true);
  // A sub-session with a run and an event, and a snapshot of a rewound branch beside the transcript.
  const child=randomUUID(),childRun=randomUUID();
  await f.db.sql`INSERT INTO native_sessions(id,title,channel,parent_session_id) VALUES(${child},'하위','console',${session.id})`;
  await f.db.sql`INSERT INTO native_runs(id,session_id,parent_run_id,role,prompt,prompt_hash,state) VALUES(${childRun},${child},${run},'task','x',${'0'.repeat(64)},'succeeded')`;
  await f.db.sql`INSERT INTO native_events(session_id,run_id,type,payload) VALUES(${child},${childRun},'message.final',${JSON.stringify({text:'child'})})`;
  await f.db.sql`INSERT INTO native_share_links(id,session_id,token_hash,expires_at) VALUES(${randomUUID()},${session.id},${'a'.repeat(64)},'2099-01-01T00:00:00.000Z')`;
  const snapshot=join(f.config.home,'native-agent','sessions',session.id+'.rewind-'+randomUUID()+'.json');await writeFile(snapshot,'[]');
  // A fork copies the run's attachment list, so the picture outlives the original.
  const forked=await service.forkSession(session.id,{});
  const bystander=await service.createSession({title:'남는 대화'});
  await say(bystander.id,'charlie');

  await expect(service.sessionAdmin.delete(session.id,{})).rejects.toMatchObject({status:422});
  const done=await service.sessionAdmin.delete(session.id,{confirm:true});
  expect(done).toMatchObject({sessions:2,runs:3});
  await expect(service.getSession(session.id)).rejects.toMatchObject({status:404});
  await expect(service.getSession(child)).rejects.toMatchObject({status:404});
  expect(await exists(transcript)).toBe(false);
  expect(await exists(snapshot)).toBe(false);
  expect((await f.db.sql`SELECT count(*) AS n FROM native_events WHERE session_id IN (${session.id},${child})`)[0]!.n).toBe(0);
  expect((await f.db.sql`SELECT count(*) AS n FROM native_share_links WHERE session_id=${session.id}`)[0]!.n).toBe(0);
  // The fork stays whole, no longer pointing at the deleted original; its copy of the picture is still readable.
  const copy=await service.detail(forked.sessionId);
  expect(copy.runs.map(r=>r.prompt)).toEqual(['alpha','bravo']);
  expect(copy.session.forkedFrom??null).toBeNull();
  expect(copy.runs[0]!.attachments.map(x=>x.id)).toEqual([item!.id]);
  expect((await service.attachments.read(item!.id)).data.equals(png)).toBe(true);
  expect((await service.detail(bystander.id)).runs).toHaveLength(1);
  // Once the fork goes too, the picture is removed with it.
  await service.sessionAdmin.delete(forked.sessionId,{confirm:true});
  await expect(service.attachments.read(item!.id)).rejects.toMatchObject({status:404});
  expect(await readdir(join(f.config.home,'native-agent','sessions'))).not.toContain(forked.sessionId+'.json');
 });

 it('refuses to delete while a run works, and a sub-session on its own',async()=>{
  const session=await service.createSession({title:'바쁨'});
  const accepted=await service.submit(session.id,{message:'hold please',idempotencyKey:randomUUID()});
  await expect(service.sessionAdmin.delete(session.id,{confirm:true})).rejects.toMatchObject({code:'native_run_active',status:409});
  expect(await service.getSession(session.id)).toBeDefined();
  release();
  await service.completion(accepted.runId,AbortSignal.timeout(20_000));
  const child=randomUUID();
  await f.db.sql`INSERT INTO native_sessions(id,title,channel,parent_session_id) VALUES(${child},'하위','console',${session.id})`;
  await expect(service.sessionAdmin.delete(child,{confirm:true})).rejects.toMatchObject({code:'subsession_read_only'});
  await expect(service.sessionAdmin.setArchived(child,{value:true})).rejects.toMatchObject({code:'subsession_read_only'});
  await service.sessionAdmin.delete(session.id,{confirm:true});
  await expect(service.getSession(child)).rejects.toMatchObject({status:404});
 });

 it('exports a redacted Markdown/HTML copy: secrets, known values, the home folder and the reasoning are left out',async()=>{
  const session=await service.createSession({title:'공유할 대화'});
  await say(session.id,'키는 '+fakeKey+' 이고 Authorization: Bearer fake.token.value123456 입니다. think');
  const input=await service.transcript(session.id);
  // The journal also holds reasoning; it never reaches a shared copy.
  const email='attribution-owner@example.invalid';
  const reply={...input.events[0]!,type:'run.usage' as const,payload:{reply:{provider:'claude',model:'opus',name:'Opus',connectionLabel:'Claude Max ('+email+')',turn:1}}};
  const remote={...input.events[0]!,type:'tool.result' as const,payload:{toolCallId:'reply-from-reviewer',name:'a2a_send',externalName:'reviewer',isError:false,durationMs:321,summary:'<img src=x onerror=alert(1)>',reportedReply:{model:'Remote ('+email+')',effort:'medium',tokens:{input:1,output:2}}}};
  const withThinking={...input,events:[...input.events,reply,remote,{...input.events[0]!,type:'message.thinking' as const,payload:{text:'secret reasoning text',final:true}}]};
  for(const format of ['md','html'] as const){
   const shared=sharedExport(withThinking,format,['exactly-known-secret-value']);
   expect(shared.body).toContain('키는');
   expect(shared.body).toContain('Claude Max ([계정 주소 숨김])');
   expect(shared.body).not.toContain(email);
   expect(shared.body).toContain('외부 A2A 에이전트 · reviewer · 완료 · Remote ([계정 주소 숨김])');
   expect(shared.body).toContain('&lt;img src=x onerror=alert(1)&gt;');
   expect(shared.body).not.toContain('<img src=x');
   expect(shared.body).not.toContain(fakeKey);
   expect(shared.body).not.toContain('fake.token.value123456');
   expect(shared.body).not.toContain('secret reasoning text');
   expect(shared.filename).toMatch(new RegExp('\\.'+format+'$'));
  }
  expect(reply.payload.reply.connectionLabel).toContain(email);
  const trajectory=exportTrajectory(redactExportAccounts(withThinking));
  expect(trajectory).toContain('Remote ([계정 주소 숨김])');
  expect(trajectory).not.toContain(email);
  expect((await service.sharedExport(session.id,'md')).body).not.toContain(fakeKey);
  expect(redactText('값 exactly-known-secret-value 그리고 /Users/someone/work',['exactly-known-secret-value'],'/Users/someone')).toBe('값 [가림] 그리고 ~/work');
 });

 it('share links are off by default; when on they are read only, expire and can be revoked, and the page is redacted',async()=>{
  const session=await service.createSession({title:'링크 대화'});
  await say(session.id,'비밀은 '+fakeKey);
  await expect(service.shares.create(session.id,{})).rejects.toMatchObject({status:403});
  const [row]=shareSettingRows(f.store);
  expect(await row!.read()).toBe(false);
  await row!.write(row!.parse('true'));
  const link=await service.shares.create(session.id,{hours:2});
  expect(link.path).toBe('/api/native-agent/shared/'+link.token);
  const page=await service.shares.read(link.token,'127.0.0.1');
  expect(page.contentType).toContain('text/html');
  expect(page.body).toContain('비밀은');
  expect(page.body).not.toContain(fakeKey);
  // Only a hash of the token is stored.
  expect(JSON.stringify(await f.db.sql`SELECT * FROM native_share_links`)).not.toContain(link.token);
  const status=await service.shares.status(session.id);
  expect(status.links).toMatchObject([{id:link.id,active:true,revokedAt:null}]);
  // Wrong, malformed and expired tokens are all the same 404.
  await expect(service.shares.read('x'.repeat(43),'127.0.0.1')).rejects.toMatchObject({status:404});
  await expect(service.shares.read('short','127.0.0.1')).rejects.toMatchObject({status:404});
  await f.db.sql`UPDATE native_share_links SET expires_at='2000-01-01T00:00:00.000Z' WHERE id=${link.id}`;
  await expect(service.shares.read(link.token,'127.0.0.1')).rejects.toMatchObject({status:404});
  expect((await service.shares.status(session.id)).links[0]!.active).toBe(false);
  // Revoke; turning sharing off also closes live links.
  const second=await service.shares.create(session.id,{});
  await service.shares.revoke(session.id,second.id);
  await expect(service.shares.read(second.token,'127.0.0.1')).rejects.toMatchObject({status:404});
  await expect(service.shares.revoke(session.id,second.id)).rejects.toMatchObject({status:404});
  const third=await service.shares.create(session.id,{});
  await row!.write(false);
  await expect(service.shares.read(third.token,'127.0.0.1')).rejects.toMatchObject({status:404});
  await expect(service.shares.create(session.id,{hours:0})).rejects.toBeDefined();
 });

 it('a client that keeps guessing tokens is slowed down',async()=>{
  const session=await service.createSession({title:'x'});
  void session;
  const [row]=shareSettingRows(f.store);await row!.write(true);
  for(let index=0;index<10;index++)await expect(service.shares.read('y'.repeat(43),'203.0.113.7')).rejects.toMatchObject({status:404});
  await expect(service.shares.read('y'.repeat(43),'203.0.113.7')).rejects.toMatchObject({status:429});
  await expect(service.shares.read('y'.repeat(43),'203.0.113.8')).rejects.toMatchObject({status:404});
 });
});
