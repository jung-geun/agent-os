import {test} from 'vitest';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {AppError,type Principal} from '@agent-os/contracts';
import {RemoteVmService} from '../../apps/control/src/remote-vm.ts';
import {credentialState,mfaError} from '../../apps/control/src/remote-vm-openstack-login.ts';
import type {SshHostService} from '../../apps/control/src/ssh-hosts.ts';
import {integrationFixture} from './fixtures.ts';
import {startFakeKeystone} from './fake-keystone-mfa.ts';

const DAY=24*3600_000;
const code=(value:string,message?:RegExp)=>(error:unknown)=>{assert.ok(error instanceof AppError,String(error));assert.equal(error.code,value,error.message);if(message)assert.match(error.message,message);return true;};
async function setup(){
 const f=await integrationFixture(),user={name:'demo',domain:'People',domainId:'dom-people',password:randomUUID(),project:'lab',projectDomain:'Research',projectDomainId:'dom-research'};
 const keystone=await startFakeKeystone(user),notices:string[]=[];
 const make=()=>new RemoteVmService({store:f.store,db:f.db,ssh:{options:{}} as unknown as SshHostService,resolve:async value=>value,allowInsecureLoopback:true,notifyOwner:async text=>{notices.push(text);},endpoints:{checkIp:null}});
 const service=make(),owner=f.owner;
 const input={provider:'openstack',label:'OS 실험실 lab',authUrl:keystone.authUrl,region:'RegionOne',method:'password',username:user.name,userDomainName:user.domain,password:user.password,projectName:user.project,projectDomainName:user.projectDomain};
 const file=async()=>await f.store.get('remote-vm.json')??'';
 const events=async()=>JSON.stringify(await f.db.sql`SELECT type,payload FROM events WHERE type LIKE 'remote_vm.%' ORDER BY seq`);
 /** Changes the stored state as time or another process would. */
 const edit=async(change:(state:any)=>void)=>{const state=JSON.parse(await file());change(state);await f.store.set('remote-vm.json',JSON.stringify(state));};
 return {f,user,keystone,service,make,owner,input,file,events,edit,notices,close:async()=>{await keystone.close();await f.close();}};
}
type Setup=Awaited<ReturnType<typeof setup>>;
/** Neither the password nor any code is in the store, the events or a view; the credential secret only in the store. */
async function assertClean(t:Setup,codes:string[]){
 const stored=await t.file(),events=await t.events(),view=JSON.stringify(await t.service.accounts(t.owner));
 for(const text of [stored,events,view])for(const value of [t.user.password,...codes.map(item=>'"'+item+'"')])assert.equal(text.includes(value),false);
 for(const item of t.keystone.credentials.values())for(const text of [events,view])assert.equal(text.includes(item.secret),false);
}

test('MFA account: saving without a code asks for one and stores nothing; with a code only a restricted, project-scoped credential is stored',async()=>{
 const t=await setup();
 try{
  await assert.rejects(()=>t.service.addAccount(t.owner,t.input),code('remote_vm_otp_required',/일회용 코드/));
  assert.equal(await t.file(),'');
  const now=t.keystone.code(),account=await t.service.addAccount(t.owner,{...t.input,passcode:now.slice(0,3)+' '+now.slice(3)});
  const login=t.keystone.bodies.find(item=>item.auth.identity.methods.includes('totp'));
  assert.deepEqual(login.auth,{identity:{methods:['password','totp'],password:{user:{name:'demo',domain:{name:'People'},password:t.user.password}},totp:{user:{name:'demo',domain:{name:'People'},passcode:now}}},scope:{project:{name:'lab',domain:{name:'Research'}}}});
  const [made]=[...t.keystone.credentials.values()];
  assert.equal(t.keystone.credentials.size,1);assert.equal(made!.unrestricted,false);assert.match(made!.name,/^agentos-os-lab-\d{8}-[0-9a-f]{8}$/);
  assert.deepEqual(account.settings,{authUrl:t.keystone.authUrl,region:'RegionOne',method:'application_credential',applicationCredentialId:made!.id});
  assert.equal(account.secrets.password!.set,false);assert.equal(account.secrets.applicationCredentialSecret!.set,true);
  assert.equal(account.credential!.state,'ok');assert.equal(account.credential!.project,'lab');
  const days=(Date.parse(account.credential!.expiresAt)-Date.now())/DAY;assert.ok(days>29.9&&days<=30,'default 30 days, read as UTC: '+days);
  assert.equal((await t.service.testAccount(t.owner,account.id)).ok,true);
  assert.deepEqual((await t.service.listVms(t.owner,account.id)).vms,[]);
  await assertClean(t,[now]);
 }finally{await t.close();}
});

test('project and domain by ID win over names; a chosen expiry is used; codes are checked before any call',async()=>{
 const t=await setup();
 try{
  const account=await t.service.addAccount(t.owner,{...t.input,userDomainName:'wrong',userDomainId:t.user.domainId,projectName:'wrong',projectId:t.keystone.projectId,passcode:t.keystone.code(),credentialDays:7});
  const days=(Date.parse(account.credential!.expiresAt)-Date.now())/DAY;assert.ok(days>6.9&&days<=7);
  await t.service.addAccount(t.owner,{...t.input,label:'by-domain-id',projectDomainName:'wrong',projectDomainId:t.user.projectDomainId,passcode:t.keystone.code()});
  const before=t.keystone.bodies.length;
  for(const bad of [{passcode:'12ab56'},{passcode:'123'},{passcode:'123456',credentialDays:0},{passcode:'123456',credentialDays:366}])await assert.rejects(()=>t.service.addAccount(t.owner,{...t.input,label:'bad',...bad}));
  await assert.rejects(()=>t.service.addAccount(t.owner,{provider:'openstack',label:'app',authUrl:t.keystone.authUrl,method:'application_credential',applicationCredentialId:'a',applicationCredentialSecret:'b',passcode:'123456'}),code('invalid_input'));
  await assert.rejects(()=>t.service.addAccount(t.owner,{...t.input,passcode:'123456'}),code('revision_conflict'));
  assert.equal(t.keystone.bodies.length,before,'a taken label or bad input spends no code');
 }finally{await t.close();}
});

test('wrong and reused codes, a wrong password and unsupported factors: clear errors without the values, nothing stored',async()=>{
 const t=await setup();
 try{
  const used=t.keystone.code();await t.service.addAccount(t.owner,{...t.input,passcode:used});
  for(const change of [{passcode:used},{passcode:'000000'},{passcode:t.keystone.code(),password:'not-the-one'}])
   await assert.rejects(()=>t.service.addAccount(t.owner,{...t.input,label:'again',...change}),(error:unknown)=>{code('remote_vm_otp_rejected',/이미 쓴 코드/)(error);for(const value of [change.passcode,t.user.password])assert.equal((error as Error).message.includes(value),false);return true;});
  t.keystone.knobs.rules=[['password','totp','webauthn']];
  for(const change of [{},{passcode:t.keystone.code()}])await assert.rejects(()=>t.service.addAccount(t.owner,{...t.input,label:'again',...change}),code('remote_vm_mfa_unsupported',/webauthn/));
  assert.equal((await t.service.accounts(t.owner)).accounts.length,1);assert.equal(t.keystone.credentials.size,1);
  // A receipt header without the rule list still means "one more factor"; an ordinary 401 does not.
  assert.equal(mfaError({status:401,headers:new Headers({'openstack-auth-receipt':'r'})},{},false)?.code,'remote_vm_otp_required');
  assert.equal(mfaError({status:401,headers:new Headers()},{error:{}},false),null);
 }finally{await t.close();}
});

test('refused, lost, wrong or unusable credentials: nothing is stored and what was made is deleted again',async()=>{
 const t=await setup(),{knobs}=t.keystone;
 try{
  const add=()=>t.service.addAccount(t.owner,{...t.input,passcode:t.keystone.code()});
  knobs.refuse='Policy does not allow identity:create_application_credential';await assert.rejects(add,code('remote_vm_credential_refused',/Policy does not allow/));knobs.refuse='';
  knobs.breakAnswer=true;await assert.rejects(add,code('remote_vm_bad_response'));knobs.breakAnswer=false;
  for(const answer of [{unrestricted:true},{expires_at:null},{secret:'file:/etc/hosts'},{project_id:'other'}]){knobs.answer=answer;await assert.rejects(add,code('remote_vm_bad_response'));}
  knobs.answer={};knobs.refuseApp=true;await assert.rejects(add,code('remote_vm_auth_failed'));
  assert.equal(t.keystone.credentials.size,0);
  // When it cannot be deleted either, the owner is told its name.
  knobs.refuseDelete=true;await assert.rejects(add,code('remote_vm_auth_failed',/agentos-os-lab-\d{8}-[0-9a-f]{8}/));
  assert.equal(await t.file(),'');
 }finally{await t.close();}
});

test('a stored password whose account got MFA later: the test says a code is needed, then the credential replaces the password',async()=>{
 const t=await setup();
 try{
  t.keystone.knobs.rules=[];
  const account=await t.service.addAccount(t.owner,t.input);assert.equal(account.credential,null);assert.equal((await t.service.testAccount(t.owner,account.id)).ok,true);
  t.keystone.knobs.rules=[['password','totp']];const fresh=t.make();
  const tested=await fresh.testAccount(t.owner,account.id);assert.equal(tested.ok,false);assert.equal((tested as {code?:string}).code,'remote_vm_otp_required');
  await assert.rejects(()=>fresh.updateAccount(t.owner,account.id,{password:'another'+t.user.password}).then(()=>fresh.updateAccount(t.owner,account.id,{password:t.user.password})),code('remote_vm_otp_required'));
  await assert.rejects(()=>fresh.issueCredential(t.owner,account.id,{password:t.user.password}),code('remote_vm_otp_required'));
  const now=t.keystone.code(),view=await fresh.issueCredential(t.owner,account.id,{password:t.user.password,passcode:now});
  assert.equal(view.settings.method,'application_credential');assert.equal(view.settings.username,undefined);assert.equal(view.secrets.password!.set,false);
  assert.equal((await fresh.testAccount(t.owner,account.id)).ok,true);await assertClean(t,[now]);
 }finally{await t.close();}
});

test('renewal: new first, then the old one is deleted; a failure keeps the old; what could not be deleted is retried; a double click makes one',async()=>{
 const t=await setup(),{knobs,credentials}=t.keystone;
 try{
  const account=await t.service.addAccount(t.owner,{...t.input,passcode:t.keystone.code()}),first=account.credential!.id;
  // One the owner made is never touched.
  credentials.set('mine',{id:'mine',name:'mine',secret:randomUUID(),expires_at:'2099-01-01T00:00:00.000',unrestricted:false,project_id:t.keystone.projectId});
  await assert.rejects(()=>t.service.issueCredential(t.owner,account.id,{passcode:'123456'}),code('invalid_input',/비밀번호/));
  await assert.rejects(()=>t.service.issueCredential(t.owner,account.id,{password:t.user.password,passcode:'000000'}),code('remote_vm_otp_rejected'));
  knobs.refuse='limit';await assert.rejects(()=>t.service.issueCredential(t.owner,account.id,{password:t.user.password,passcode:t.keystone.code()}),code('remote_vm_credential_refused'));knobs.refuse='';
  assert.equal((await t.service.testAccount(t.owner,account.id)).ok,true,'the old one still works');
  const renew=()=>t.service.issueCredential(t.owner,account.id,{password:t.user.password,passcode:t.keystone.code(),days:90});
  knobs.refuseDelete=true;const second=await renew();knobs.refuseDelete=false;
  assert.notEqual(second.credential!.id,first);assert.deepEqual(second.credential!.leftovers.map(item=>item.name),[account.credential!.name]);
  const [one,two]=await Promise.allSettled([renew(),renew()]);
  assert.equal(one.status,'fulfilled');assert.equal(two.status,'rejected');code('revision_conflict')((two as PromiseRejectedResult).reason);
  const third=(one as PromiseFulfilledResult<typeof second>).value;
  assert.deepEqual(third.credential!.leftovers,[]);assert.deepEqual([...credentials.keys()].sort(),['mine',third.credential!.id].sort());
  assert.equal((await t.service.testAccount(t.owner,account.id)).ok,true);await assertClean(t,[]);
 }finally{await t.close();}
});

test('expiry: state, one notice per stage, a clear error after it, and renewal',async()=>{
 const at=Date.parse('2027-01-31T00:00:00Z'),item=(days:number)=>({createdAt:new Date(at-days*DAY).toISOString(),expiresAt:new Date(at).toISOString()});
 assert.equal(credentialState(item(30),at-8*DAY),'ok');assert.equal(credentialState(item(30),at-7*DAY),'soon');assert.equal(credentialState(item(30),at),'expired');
 assert.equal(credentialState(item(2),at-1.5*DAY),'ok','a short life is not "soon" from the start');
 const t=await setup();
 try{
  const account=await t.service.addAccount(t.owner,{...t.input,passcode:t.keystone.code()}),end=Date.parse(account.credential!.expiresAt);
  await t.service.noticeCredentialExpiry();assert.equal(t.notices.length,0);
  for(const time of [end-3*DAY,end-2*DAY,end+1,end+DAY])await t.service.noticeCredentialExpiry(time);
  assert.equal(t.notices.length,2);assert.match(t.notices[0]!,/곧 만료/);assert.match(t.notices[1]!,/만료됐습니다/);
  await t.edit(state=>{state.accounts[0].issued.expiresAt=new Date(Date.now()-1000).toISOString();});
  assert.equal((await t.service.accounts(t.owner)).accounts[0]!.credential!.state,'expired');
  await assert.rejects(()=>t.service.listVms(t.owner,account.id),code('remote_vm_credential_expired',/갱신/));
  const view=await t.service.issueCredential(t.owner,account.id,{password:t.user.password,passcode:t.keystone.code()});
  assert.equal(view.credential!.state,'ok');assert.equal(t.keystone.credentials.size,1);assert.equal((await t.service.testAccount(t.owner,account.id)).ok,true);
 }finally{await t.close();}
});

test('disconnect: with a new code the credential is deleted, a wrong code changes nothing, without one the owner is told what stays',async()=>{
 const t=await setup();
 try{
  const add=(label:string)=>t.service.addAccount(t.owner,{...t.input,label,passcode:t.keystone.code()});
  const a=await add('a'),b=await add('b');
  await assert.rejects(()=>t.service.removeAccount(t.owner,a.id,{confirm:'a',password:t.user.password,passcode:'000000'}),code('remote_vm_otp_rejected'));
  await assert.rejects(()=>t.service.removeAccount(t.owner,a.id,{confirm:'x',password:t.user.password,passcode:t.keystone.code()}),code('invalid_input'));
  assert.equal(t.keystone.credentials.size,2);
  const gone=await t.service.removeAccount(t.owner,a.id,{confirm:'a',password:t.user.password,passcode:t.keystone.code()});
  assert.deepEqual(gone.credentialsLeft,[]);assert.equal(gone.note,'');assert.deepEqual([...t.keystone.credentials.keys()],[b.credential!.id]);
  const left=await t.service.removeAccount(t.owner,b.id,{confirm:'b'});
  assert.equal(left.credentialsLeft[0]!.name,b.credential!.name);assert.ok(left.note.includes(b.credential!.name));assert.equal(t.keystone.credentials.size,1);
  assert.equal((await t.service.accounts(t.owner)).accounts.length,0);await assertClean(t,[]);
 }finally{await t.close();}
});

test('only the owner in person: delegated principals and agents cannot make, renew or delete credentials',async()=>{
 const t=await setup();
 try{
  const account=await t.service.addAccount(t.owner,{...t.input,passcode:t.keystone.code()}),before=t.keystone.bodies.length;
  const delegated:Principal={id:'owner:delegated',kind:'owner',delegated:true,permissions:['*'],prefixes:[]},agent:Principal={id:'agent:x',kind:'agent',delegated:true,permissions:['*'],prefixes:[]} as Principal;
  for(const who of [delegated,agent]){
   await assert.rejects(()=>t.service.addAccount(who,{...t.input,label:'x',passcode:'123456'}),code('forbidden'));
   await assert.rejects(()=>t.service.issueCredential(who,account.id,{password:t.user.password,passcode:'123456'}),code('forbidden'));
   await assert.rejects(()=>t.service.removeAccount(who,account.id,{confirm:account.label,password:t.user.password,passcode:'123456'}),code('forbidden'));
  }
  assert.equal(t.keystone.bodies.length,before);assert.equal(t.keystone.credentials.size,1);
 }finally{await t.close();}
});
