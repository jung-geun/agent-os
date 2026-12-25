import {RemoteVmService} from '../../apps/control/src/remote-vm.ts';
import {mkdir,mkdtemp,readdir,rm,copyFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {appendEvent} from '@agent-os/db';
import {parseCli} from '../../scripts/agentos-cli/args.ts';
import {parseNativeCommand,isSideCommand} from '@agent-os/contracts/native-agent';
import {exportResources,importResources} from '../../apps/control/src/cloud-resource-transfer.ts';
import {cloudBytes,cloudChildName} from '../../apps/control/src/remote-vm-common.ts';
import {test,expect} from 'vitest';
import {readFileSync} from 'node:fs';
import {Database} from '@agent-os/db';
import {AppError} from '@agent-os/contracts';
import {CloudLedger,testName,type ResourcePlan} from '../../apps/control/src/cloud-resources.ts';
import {inspectInstances,digest,resourceView} from '../../apps/control/src/cloud-resource-monitor.ts';
import {cloudResourceTool} from '../../apps/control/src/cloud-resource-tool.ts';
import {cloudCommand,cloudTool,oneCloudReminder} from '../../apps/control/src/cloud-resource-reminder.ts';
import type {CloudVm} from '../../apps/control/src/remote-vm-common.ts';
const migration=readFileSync(new URL('../../packages/db/migrations/0071_cloud_resources.sql',import.meta.url),'utf8');
const fixture=()=>{const db=new Database(':memory:');db.raw.exec(migration);return new CloudLedger(db);};
const p:ResourcePlan={provider:'aws',account:'tarsus-fake',requester:'owner',purpose:'for testing',kind:'instance',environment:'test',name:'tarsus-test'};
const scope={id:p.account,provider:p.provider,settings:{}};
const vm=(id:string,ledger:string):CloudVm=>({id,name:'tarsus-test',state:'running',rawState:'running',publicIp:null,privateIp:null,size:'fake',location:'test',image:'fake',launchedAt:null,tags:{agentos:'managed',ledger,environment:'test'}});
test('plan survives interruption before create and is resolved only by a scoped ledger marker',async()=>{
 const l=fixture();try{const ticket=await l.plan(p),disk=await l.plan({...p,kind:'volume',name:'tarsus-root',parent:ticket.id});await disk.created('vol-fake');expect((await l.list()).find(r=>r.id===ticket.id)?.state).toBe('planned');
 await inspectInstances(l,scope,async()=>({list:async()=>[vm('i-a',ticket.id)],inspectChild:async()=>({id:'vol-fake',unattached:true}),get:async()=>{throw Error('unused');}}));const rows=await l.list();expect(rows).toHaveLength(2);expect(rows.find(r=>r.kind==='instance')).toMatchObject({id:ticket.id,provider_id:'i-a',state:'active'});expect(rows.find(r=>r.kind==='volume')).toMatchObject({parent_id:ticket.id,provider_id:'vol-fake',unattached:1});
 }finally{await l.db.close();}
});
test('unreachable, gone, and provider-confirmed deletion are distinct; orphan imported once',async()=>{
 const l=fixture();try{const ticket=await l.plan(p);await ticket.created('i-known');const state=async()=>(await l.list()).find(r=>r.id===ticket.id)?.state;
 await inspectInstances(l,scope,async()=>{throw Error('offline');});expect(await state()).toBe('unknown');
 const connect=async()=>({list:async()=>[vm('i-orphan','no-local-plan')],get:async()=>{throw new AppError('not_found','gone',404);}});
 await inspectInstances(l,scope,connect);expect(await state()).toBe('missing');await l.db.sql`UPDATE cloud_resources SET delete_requested=1 WHERE id=${ticket.id}`;
 await inspectInstances(l,scope,connect);expect(await state()).toBe('deleted');expect(await l.list()).toHaveLength(2);
 }finally{await l.db.close();}
});
test('digest sends once per change, unknown costs remain unknown',async()=>{
 const l=fixture();try{const t=await l.plan(p),out:string[]=[];const send=async(s:string)=>{out.push(s);};await digest(l,send);await digest(l,send);expect(out).toHaveLength(1);expect(out[0]).toContain('알 수 없음');await l.db.sql`UPDATE cloud_resources SET hourly_usd=0.5,price_source='owner estimate' WHERE id=${t.id}`;await digest(l,send);expect(out).toHaveLength(2);expect(out[1]).toContain('$12.00');expect(resourceView((await l.list())[0]!).flags).toContain('테스트 제거 일정 없음');}finally{await l.db.close();}
});
test('older generation continues to read and write shared data after 0071',async()=>{
 const root=await mkdtemp(join(tmpdir(),'tarsus-ledger-generation-')),oldDir=join(root,'prior'),file=join(root,'state.db'),dir=fileURLToPath(new URL('../../packages/db/migrations/',import.meta.url));
 const old=new Database(file),next=new Database(file);try{await mkdir(oldDir);for(const name of await readdir(dir))if(name.endsWith('.sql')&&name<'0071')await copyFile(join(dir,name),join(oldDir,name));
  await old.migrate(oldDir);const first=await appendEvent(old.sql,{type:'tarsus.test',payload:{purpose:'for testing'}});expect(old.raw.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name='cloud_resources'").get()?.n).toBe(0);
  await next.migrate();await new CloudLedger(next).plan(p);const second=await appendEvent(old.sql,{type:'tarsus.test',payload:{purpose:'for testing'}});expect(BigInt(second)).toBeGreaterThan(BigInt(first));expect((await new CloudLedger(next).list())[0]?.state).toBe('planned');await old.migrate(oldDir);
 }finally{await old.close();await next.close();await rm(root,{recursive:true,force:true});}
});
test('name bounds, advisory matching, guests cannot list',async()=>{expect(testName('a'.repeat(63))).toHaveLength(63);expect(testName('tarsus-one')).toBe('tarsus-one');const remind=oneCloudReminder();expect(remind(cloudCommand('aws ec2 describe-instances'))).toBe('');expect(remind(cloudCommand('terraform apply'))).toContain('tarsus-');expect(remind(cloudTool('instance_delete'))).toBe('');const tool=cloudResourceTool({} as never,{role:'main',authority:()=>({requester:{kind:'guest'},taintedBy:null})} as never);await expect(tool.execute('test',{action:'list'},undefined)).rejects.toMatchObject({status:403});});

test('JSON round trip is idempotent and cannot assert deletion, overwrite a scope, import secrets or leave half an import',async()=>{
 const a=fixture(),b=fixture();try{const parent=await a.plan(p),child=await a.plan({...p,kind:'volume',parent:parent.id});await parent.created('i-transfer');await child.created('vol-transfer');
  const bundle=await exportResources(a);expect(await importResources(b,bundle)).toEqual({inserted:2,skipped:0});expect(await importResources(b,bundle)).toEqual({inserted:0,skipped:2});const rows=await b.list();expect(rows.every(r=>r.state==='unknown')).toBe(true);expect(rows.find(r=>r.kind==='volume')?.parent_id).toBe(parent.id);
  const bad={...bundle.resources[0]!,provider:'different-cloud'};await expect(importResources(b,{version:1,resources:[bad]})).rejects.toMatchObject({status:409});await expect(importResources(b,{version:1,resources:[{...bad,password:crypto.randomUUID()}]})).rejects.toBeDefined();expect(await b.list()).toHaveLength(2);
 }finally{await a.db.close();await b.db.close();}
});
test('provider description is byte-bounded with non-ASCII purpose and never cuts a code point',async()=>{const l=fixture();try{const t=await l.plan({...p,purpose:'테스트'.repeat(75)});expect(Buffer.byteLength(t.description)).toBeLessThanOrEqual(255);expect(t.description).toContain(t.id);expect(t.description).toContain('for testing');expect(cloudBytes('A🌍',4)).toBe('A');const child=cloudChildName(testName('a'.repeat(63)),'-ip-12345678');expect(child).toMatch(/^tarsus-.*-ip-12345678$/);expect(child).toHaveLength(63);}finally{await l.db.close();}});
test('unknown steering participant prevents owner-run inventory reads',async()=>{const tool=cloudResourceTool({} as never,{role:'main',authority:()=>({requester:{kind:'owner'},taintedBy:null})} as never);await expect(tool.execute('test',{action:'list'},undefined)).rejects.toMatchObject({status:403});});

test('partial inventories cannot resolve old unbound plans; a complete negative observation is missing, not deleted',async()=>{
 const l=fixture();try{await l.plan(p);await l.db.sql`UPDATE cloud_resources SET created_at='2020-01-01T00:00:00.000Z'`;let complete=false;const connect=async()=>({list:async()=>[],inventory:async()=>({vms:[],complete}),get:async()=>{throw Error('unexpected');}});
 await inspectInstances(l,scope,connect);expect((await l.list())[0]?.state).toBe('unknown');complete=true;await inspectInstances(l,scope,connect);expect((await l.list())[0]?.state).toBe('missing');}finally{await l.db.close();}
});
test('CLI resources parser and private side command have no cloud side effects',()=>{expect(parseCli(['resources','--json']).command).toEqual({kind:'resources',json:true});expect(()=>parseCli(['resources','unexpected'])).toThrow();expect(isSideCommand(parseNativeCommand('/resources')!)).toBe(true);});
test('idle flag requires evidence and a real rate requires provenance',async()=>{const l=fixture();try{const t=await l.plan(p);await t.created('i-test');const [row]=await l.list();expect(resourceView(row!).flags.join(' ')).not.toContain('7일');expect(resourceView({...row,last_used_at:'2020-01-01T00:00:00Z',usage_source:'test telemetry'}).flags.join(' ')).toContain('7일');await expect(l.db.sql`UPDATE cloud_resources SET hourly_usd=5`).rejects.toThrow();}finally{await l.db.close();}});

test('provider ID binding cannot duplicate a live scoped asset or reset observed state',async()=>{const l=fixture();try{const a=await l.plan(p),b=await l.plan(p);await a.created('same-id');await expect(b.created('same-id')).rejects.toMatchObject({status:409});await l.db.sql`UPDATE cloud_resources SET state='stopped' WHERE id=${a.id}`;await a.created('same-id');expect((await l.list()).find(r=>r.id===a.id)?.state).toBe('stopped');const c=await l.plan({...p,project:'second'});await c.created('same-id');}finally{await l.db.close();}});

test('owner tool round trip for an external CLI plan: name, scope, attachment, rate and unreachable deletion',async()=>{
 const l=fixture();try{const service=new RemoteVmService({db:l.db,store:{get:async()=>undefined,set:async()=>{}},ssh:{} as never,fetch:async()=>{throw Error('no network in this fixture');}});
 const tool=cloudResourceTool(service,{role:'main',sessionId:'tarsus-session',runId:'tarsus-run',authority:()=>({requester:{kind:'owner'},taintedBy:undefined}),runRole:()=>'owner',afterRun:()=>{}});
 const call=async(args:Record<string,unknown>)=>{const out=await tool.execute('tarsus-tool-test',args,undefined);const first=out.content[0];if(first?.type!=='text')throw Error('missing receipt');return JSON.parse(first.text);};
 const resource={provider:'external',account:'tarsus-machine',kind:'bucket',name:'cache',environment:'test',purpose:'for testing'};const t=await call({action:'register',resource});expect(t.name).toBe('tarsus-cache');expect(t.tags.classification).toBe('for testing');
 await call({action:'update',id:t.id,providerId:'tarsus-cache',price:{hourlyUsd:0.25,source:'for testing rate'}});expect(await call({action:'register',resource:{...resource,name:'tarsus-cache'},providerId:'tarsus-cache'})).toMatchObject({id:t.id,alreadyRegistered:true});
 const [row]=await call({action:'check'});expect(row).toMatchObject({id:t.id,dailyUsd:6,session_id:'tarsus-session',run_id:'tarsus-run',state:'unknown'});expect(await call({action:'mark_deleted',id:t.id})).toMatchObject({state:'unknown'});
 }finally{await l.db.close();}
});

test('independent scoped asset reads survive VM inventory denial; mismatched IDs and domain stay unknown',async()=>{
 const l=fixture();try{const disk=await l.plan({...p,domain:'tarsus-domain',kind:'volume'});await disk.created('vol-a');let id='vol-b',domain='tarsus-domain',reads=0;
 const connect=async()=>({resourceScope:async()=>({source:'tarsus-provider',domain}),list:async()=>{throw Error('denied');},get:async()=>{throw Error('unused');},inspectChild:async()=>{reads++;return {id};}});
 await inspectInstances(l,scope,connect);expect((await l.list())[0]).toMatchObject({state:'unknown',provider_id:'vol-a'});id='vol-a';await inspectInstances(l,scope,connect);expect((await l.list())[0]?.state).toBe('active');domain='elsewhere';await inspectInstances(l,scope,connect);expect(reads).toBe(2);expect((await l.list())[0]?.state).toBe('unknown');
 }finally{await l.db.close();}
});

test('external service discovery binds an interrupted plan once; ambiguous markers are not proof',async()=>{
 const l=fixture();try{const plan=await l.plan({...p,kind:'bucket'}),amb=await l.plan({...p,kind:'cluster'});const items=[{kind:'bucket' as const,id:'tarsus-bucket',ledger:plan.id},{kind:'cluster' as const,id:'tarsus-first',ledger:amb.id},{kind:'cluster' as const,id:'tarsus-second',ledger:amb.id}].map(v=>({...v,name:v.id,test:true}));
 const connect=async()=>({list:async()=>[],get:async()=>{throw Error('unused');},discoverChildren:async()=>items});await inspectInstances(l,scope,connect);await inspectInstances(l,scope,connect);
 const rows=await l.list();expect(rows).toHaveLength(4);expect(rows.find(r=>r.id===plan.id)?.provider_id).toBe('tarsus-bucket');expect(rows.find(r=>r.id===amb.id)?.provider_id).toBeNull();expect(rows.filter(r=>r.notes==='미등록 리소스 발견')).toHaveLength(2);
 }finally{await l.db.close();}
});

test('loss of account identity invalidates every live row even beyond the normal observation budget',async()=>{
 const l=fixture();try{for(let i=0;i<258;i++)await l.plan({...p,name:`tarsus-${i}`});await l.db.sql`UPDATE cloud_resources SET state='active'`;await l.db.sql`UPDATE cloud_resources SET state='deleted' WHERE name='tarsus-0'`;
 await inspectInstances(l,scope,async()=>{throw Error('no identity');});const rows=await l.list();expect(rows.filter(r=>r.state==='unknown')).toHaveLength(257);expect(rows.filter(r=>r.state==='deleted')).toHaveLength(1);
 }finally{await l.db.close();}
});

test('an orphan retains its public removal deadline and known start time, not arbitrary provider tags',async()=>{
 const l=fixture();try{const orphan=vm('i-orphan','marker');orphan.tags={...orphan.tags,created:'2026-01-01T00:00:00Z',removal:'2026-02-01T00:00:00Z',purpose:'tarsus-recovery',arbitrary:'not persisted'};
 await inspectInstances(l,scope,async()=>({list:async()=>[orphan],get:async()=>orphan}));const [row]=await l.list();expect(row).toMatchObject({created_at:'2026-01-01T00:00:00.000Z',removal_at:'2026-02-01T00:00:00.000Z',purpose:'tarsus-recovery',provisioned_here:0});expect(JSON.stringify(row)).not.toContain('not persisted');
 }finally{await l.db.close();}
});

test('a complete per-marker negative resolves old plans behind pagination but does not confirm deletion without an ID',async()=>{
 const l=fixture();try{const t=await l.plan(p);const child=await l.plan({...p,kind:'volume',parent:t.id});const connect=async()=>({inventory:async()=>({vms:[],complete:false}),list:async()=>[],plannedInstance:async()=>null,inspectChild:async()=>null,get:async()=>{throw Error('unused');}});
 await inspectInstances(l,scope,connect);expect((await l.list()).find(r=>r.id===child.id)?.state).toBe('planned');await l.db.sql`UPDATE cloud_resources SET created_at='2020-01-01T00:00:00Z',delete_requested=1`;
 await inspectInstances(l,scope,connect);expect((await l.list()).map(r=>r.state)).toEqual(['missing','missing']);
 }finally{await l.db.close();}
});
test('a manager in a chat and a sub-agent may use the ledger; a plain chat user, an automation and a steered stranger may not',async()=>{
 const rows={ledger:{db:{sql:null},list:async()=>[]}} as never,run=(role:string,requester:unknown,runRole:string,taintedBy?:unknown)=>cloudResourceTool(rows,{role,sessionId:'s',runId:'r',authority:()=>({requester,taintedBy}),runRole:()=>runRole} as never).execute('t',{action:'list'},undefined);
 const chat=(manager:boolean)=>({kind:'discord',userId:'1',manager});
 for(const role of ['main','coding','task'])await expect(run(role,chat(true),'manager')).resolves.toBeDefined();
 await expect(run('main',{kind:'owner'},'owner')).resolves.toBeDefined();
 await expect(run('main',chat(false),'member')).rejects.toMatchObject({status:403});
 await expect(run('main',{kind:'automation',id:'a'},'system')).rejects.toMatchObject({status:403});
 await expect(run('main',chat(true),'manager',chat(false))).rejects.toMatchObject({status:403});
});
