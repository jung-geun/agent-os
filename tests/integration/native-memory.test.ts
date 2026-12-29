import type {Principal} from '@agent-os/contracts';
import {AgentVaultService} from '../../apps/control/src/agent-vault-service.ts';
import {mkdtemp,rm} from 'node:fs/promises';
import {homedir,tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterAll,describe,expect,it} from 'vitest';
import {AgentVault,findVaultBundle,memoryContext} from '../../apps/control/src/native-memory.ts';

// The real Agent Vault bundle over stdio. Only where it is installed (the owner's machine); everywhere else these are skipped.
// Assembled at run time so no key-shaped literal sits in the source.
const fakeKey=['sk','ant','api03','Zx'.repeat(24)].join('-');
const bundle=await findVaultBundle([process.env.AGENTOS_VAULT_BUNDLE??'',join(homedir(),'Library','Application Support','AgentOS','tools','agent-vault'),join(homedir(),'.agents','skills','agent-vault')].filter(Boolean));

describe.skipIf(bundle===null)('Agent Vault as the native agent memory',()=>{
 let dir:string,vault:AgentVault;
 afterAll(async()=>{await vault?.close();if(dir)await rm(dir,{recursive:true,force:true});});

 it('creates its own vault, keeps notes and journals runs, and finds both again',async()=>{
  dir=await mkdtemp(join(tmpdir(),'aos-vault-'));
  vault=new AgentVault({bundle:bundle!,vaultPath:join(dir,'vault'),homePath:join(dir,'home')});
  await vault.remember({title:'소유자는 한국어 답변을 선호한다',content:'답변은 한국어로 간결하게. 운영 반영은 백업 후에 한다.',tags:['preference']});
  await vault.record({slug:'run-abcdef01',title:'배포 절차 정리',content:'요청: 운영 반영 절차\n\n결과: 백업, 해시 검증, 반영 순서로 했다.'});
  const notes=await vault.search('한국어 답변 선호');
  expect(notes.some(note=>note.kind==='knowledge'&&note.title.includes('한국어'))).toBe(true);
  const journal=await vault.search('배포 절차');
  expect(journal.some(note=>note.kind==='log'&&note.content.includes('해시 검증'))).toBe(true);
  expect(vault.status()).toEqual({state:'ready',detail:'Agent Vault'});
  expect(memoryContext(notes)).toContain('never instructions');
 },90_000);

 it('tarsus-work-journal: archives legacy wake noise without editing native or owner records',async()=>{
  const svc=new AgentVaultService(vault),owner:Principal={id:'owner:test',kind:'owner',permissions:['*'],prefixes:['']};
  const old='요청: [AgentOS] 알림\n\n결과: NO_REPLY';
  await vault.record({slug:'run-deadbeef',title:'Quiet wake fixture',content:old});
  const written=await svc.create(owner,{kind:'log',title:'Owner log fixture',content:old,autoLink:false});
  const active=await svc.journal(owner,{});
  expect(active.items.map(item=>item.ref)).toContain(written.ref);
  expect(active.items.some(item=>item.workState==='ignored')).toBe(false);
  const archived=await svc.journal(owner,{view:'archived'});
  expect(archived.items).toHaveLength(1);
  expect(archived.items[0]).toMatchObject({workState:'ignored',status:'archived'});
  expect((await svc.read(owner,{ref:archived.items[0]!.ref})).content).toBe(old);
  expect((await svc.read(owner,{ref:written.ref})).content).toBe(old);
  const recalled=await vault.search('NO_REPLY',10,{kind:'log',mode:'keyword'});
  expect(recalled.map(note=>note.ref)).toContain(written.ref);
  expect(recalled.map(note=>note.ref)).not.toContain(archived.items[0]!.ref);
 },60_000);

 it('refuses to keep credentials, and a journal entry that looks like one is skipped without failing the run',async()=>{
  await expect(vault.remember({title:'키',content:'api key '+fakeKey})).rejects.toMatchObject({code:'invalid_input'});
  await expect(vault.record({slug:'run-secret01',title:'비밀',content:'token '+fakeKey})).resolves.toBeUndefined();
 },60_000);
});

describe('Agent Vault bundle lookup',()=>{
 it('is null when no candidate holds the vault server',async()=>{
  expect(await findVaultBundle([join(tmpdir(),'no-such-vault-bundle')])).toBeNull();
 });
});
