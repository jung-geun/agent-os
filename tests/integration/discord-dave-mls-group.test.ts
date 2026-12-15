import {readFileSync} from 'node:fs';
import {describe,expect,it} from 'vitest';
import {generateKeyPair} from '../../apps/control/src/discord-dave-crypto.ts';
import {createKeyPackage,externalProposal,MlsError,MlsGroup,type ValidProposal} from '../../apps/control/src/discord-dave-group.ts';
import * as M from '../../apps/control/src/discord-dave-mls.ts';
import {decode,encode} from '../../apps/control/src/discord-dave-tls.ts';
import {RatchetTree} from '../../apps/control/src/discord-dave-tree.ts';

/*
 * Whole-group MLS behaviour. Part 1: the MLS interop "passive client" vectors for cipher suite 2
 * (https://github.com/mlswg/mls-implementations/blob/main/test-vectors/passive-client-welcome.json and
 * passive-client-handling-commit.json; 4 of 8 and 6 of 13 suite-2 cases kept): join from the Welcome (inline or external tree,
 * with and without PSKs), then verify the epoch's proposals and process each commit (by-value Add/Remove/PSK/GCE with and
 * without a path; by-reference Add, Update, Remove, PSK, GCE and all together), checking every epoch authenticator.
 * Part 2: groups made here the way DAVE uses them: an external sender's Add/Remove proposals committed by reference.
 */
const fixture=(name:string)=>JSON.parse(readFileSync(new URL('../fixtures/dave/'+name,import.meta.url),'utf8'));
const hex=(value:string)=>Buffer.from(value,'hex');

describe('MLS passive-client vectors (suite 2)',()=>{
 const cases=[...fixture('mls-passive-welcome.json').map((v:any,i:number)=>['welcome '+i,v]),...fixture('mls-passive-commit.json').map((v:any,i:number)=>['commit '+i,v]),...fixture('mls-passive-commit-2.json').map((v:any,i:number)=>['commit-2 '+i,v])];
 it.each(cases)('%s: joins, processes every commit and matches every epoch authenticator',(_name,v:any)=>{
  const psks=new Map<string,Buffer>(v.external_psks.map((p:any)=>[p.psk_id,hex(p.psk)]));
  const lookup=(id:Buffer)=>psks.get(id.toString('hex'))??null;
  let group=MlsGroup.join({welcome:M.decodeMlsMessage(hex(v.welcome)).welcome!,keyPackage:M.decodeMlsMessage(hex(v.key_package)).keyPackage!,initPriv:hex(v.init_priv),encryptionPriv:hex(v.encryption_priv),signaturePriv:hex(v.signature_priv),...v.ratchet_tree?{ratchetTree:RatchetTree.fromExtension(decode(hex(v.ratchet_tree),M.readRatchetTree))}:{},psks:lookup});
  expect(group.epochAuthenticator.toString('hex')).toBe(v.initial_epoch_authenticator);
  for(const e of v.epochs){
   const cache=new Map<string,ValidProposal>();
   for(const p of e.proposals){const proposal=group.verifyProposal(M.decodeMlsMessage(hex(p)));cache.set(proposal.ref.toString('hex'),proposal);}
   const next=group.processCommit(M.decodeMlsMessage(hex(e.commit)),cache,lookup);
   expect(next).toBeInstanceOf(MlsGroup);
   group=next as MlsGroup;
   expect(group.epochAuthenticator.toString('hex')).toBe(e.epoch_authenticator);
  }
 });
 it('refuses a commit whose confirmation tag or signature was altered, and an unknown proposal reference',()=>{
  const v=fixture('mls-passive-commit.json')[1];
  const join=()=>MlsGroup.join({welcome:M.decodeMlsMessage(hex(v.welcome)).welcome!,keyPackage:M.decodeMlsMessage(hex(v.key_package)).keyPackage!,initPriv:hex(v.init_priv),encryptionPriv:hex(v.encryption_priv),signaturePriv:hex(v.signature_priv),psks:id=>v.external_psks.find((p:any)=>p.psk_id===id.toString('hex'))?hex(v.external_psks[0].psk):null});
  let group=join();
  const first=group.processCommit(M.decodeMlsMessage(hex(v.epochs[0].commit)),new Map()) as MlsGroup;
  const commit=M.decodeMlsMessage(hex(v.epochs[1].commit));
  // Without the cached proposal the by-reference commit cannot be processed.
  expect(()=>first.processCommit(commit,new Map())).toThrow(MlsError);
  const proposal=first.verifyProposal(M.decodeMlsMessage(hex(v.epochs[1].proposals[0])));
  for(const field of ['membershipTag','confirmationTag'] as const){
   const copy=M.decodeMlsMessage(hex(v.epochs[1].commit));
   const target=field==='membershipTag'?copy.publicMessage!.membershipTag!:copy.publicMessage!.auth.confirmationTag!;
   target[0]!^=1;
   expect(()=>first.processCommit(copy,new Map([[proposal.ref.toString('hex'),proposal]]))).toThrow(MlsError);
  }
  group=first.processCommit(commit,new Map([[proposal.ref.toString('hex'),proposal]])) as MlsGroup;
  expect(group.epochAuthenticator.toString('hex')).toBe(v.epochs[1].epoch_authenticator);
 });
});

// ---- Part 2: DAVE-style groups ----

const capabilities:M.Capabilities={versions:[1],cipherSuites:[2],extensions:[],proposals:[],credentials:[1]};
interface Client {userId:string;signature:Buffer;encryption:{priv:Buffer;pub:Buffer};init:{priv:Buffer;pub:Buffer};keyPackage:M.KeyPackage}
function client(userId:string):Client{
 const signature=generateKeyPair().priv,encryption=generateKeyPair(),init=generateKeyPair();
 return {userId,signature,encryption,init,keyPackage:createKeyPackage({credential:M.userCredential(userId),signaturePriv:signature,encryption,init,capabilities})};
}
const gateway=generateKeyPair();
const externalSender:M.ExternalSender={signatureKey:gateway.pub,credential:{type:1,identity:Buffer.from([0,1,1,0])}};
const groupId=Buffer.from('00000000075bcd15','hex');
const create=(c:Client)=>MlsGroup.create({groupId,leafNode:c.keyPackage.leafNode,encryptionPriv:c.encryption.priv,signaturePriv:c.signature,extensions:[{type:M.ExtensionType.externalSenders,data:encode(w=>M.writeExternalSenders(w,[externalSender]))}]});
const propose=(group:MlsGroup,proposal:M.Proposal)=>externalProposal({groupId,epoch:group.epoch,proposal,senderIndex:0,signaturePriv:gateway.priv});
const join=(c:Client,welcome:M.Welcome)=>MlsGroup.join({welcome:decode(encode(w=>M.writeWelcome(w,welcome)),M.readWelcome),keyPackage:c.keyPackage,initPriv:c.init.priv,encryptionPriv:c.encryption.priv,signaturePriv:c.signature});

describe('MLS groups with an external sender (the DAVE pattern)',()=>{
 it('A creates the group, commits external Adds for B and C by reference, B and C join from the Welcome; a Remove commit with a path rekeys',()=>{
  const a=client('1234123412341234'),b=client('5678567856785678'),c=client('9012901290129012');
  const groupA=create(a);
  const adds=[b,c].map(x=>groupA.verifyProposal(propose(groupA,{type:1,keyPackage:x.keyPackage})));
  expect(adds.every(p=>p.sender.type===M.SenderType.external)).toBe(true);
  const commit=groupA.createCommit({byRef:adds});
  expect(commit.message.publicMessage!.content.commit!.path).toBeNull();// adds only: no path
  expect(commit.message.publicMessage!.content.commit!.proposals.every(p=>p.ref)).toBe(true);
  expect(commit.welcome!.secrets).toHaveLength(2);
  const a1=commit.next,b1=join(b,commit.welcome!),c1=join(c,commit.welcome!);
  for(const g of [b1,c1]){
   expect(g.epoch).toBe(1n);
   expect(g.epochAuthenticator.equals(a1.epochAuthenticator)).toBe(true);
   expect(g.export('Discord Secure Frames v0',Buffer.alloc(8),16).equals(a1.export('Discord Secure Frames v0',Buffer.alloc(8),16))).toBe(true);
  }
  expect([...b1.roster().values()].map(leaf=>M.userIdOf(leaf.credential))).toEqual(['1234123412341234','5678567856785678','9012901290129012']);
  // The gateway removes C; B commits (path required), A processes it, C is out.
  // The gateway broadcasts one proposal message; every member verifies the same bytes (same reference).
  const removeMessage=propose(b1,{type:3,removed:2});
  const remove=b1.verifyProposal(removeMessage),removeForA=a1.verifyProposal(removeMessage);
  expect(remove.ref.equals(removeForA.ref)).toBe(true);
  const removal=b1.createCommit({byRef:[remove]});
  expect(removal.message.publicMessage!.content.commit!.path).not.toBeNull();
  const wire=M.decodeMlsMessage(removal.bytes);
  const a2=a1.processCommit(wire,new Map([[removeForA.ref.toString('hex'),removeForA]])) as MlsGroup;
  expect(a2.epochAuthenticator.equals(removal.next.epochAuthenticator)).toBe(true);
  expect(a2.tree.leafCount).toBe(2);
  const removeForC=c1.verifyProposal(removeMessage);
  expect(c1.processCommit(wire,new Map([[removeForC.ref.toString('hex'),removeForC]]))).toEqual({removed:true,group:null});
  // A new key package for D is added in epoch 2 by A; B processes the commit, D joins with the path secret.
  const d=client('3456345634563456');
  const addMessage=propose(a2,{type:1,keyPackage:d.keyPackage});
  const addD=a2.verifyProposal(addMessage),addDforB=removal.next.verifyProposal(addMessage);
  const third=a2.createCommit({byRef:[addD],forcePath:true});
  const b3=removal.next.processCommit(M.decodeMlsMessage(third.bytes),new Map([[addDforB.ref.toString('hex'),addDforB]])) as MlsGroup;
  const d3=join(d,third.welcome!);
  expect(d3.epochAuthenticator.equals(third.next.epochAuthenticator)).toBe(true);
  expect(b3.epochAuthenticator.equals(third.next.epochAuthenticator)).toBe(true);
 });
 it('refuses proposals not signed by the external sender, for another epoch, or of a type an external sender may not send',()=>{
  const a=client('1111111111111111'),b=client('2222222222222222');
  const group=create(a);
  const forged=externalProposal({groupId,epoch:0n,proposal:{type:1,keyPackage:b.keyPackage},senderIndex:0,signaturePriv:generateKeyPair().priv});
  expect(()=>group.verifyProposal(forged)).toThrow(/signature/);
  expect(()=>group.verifyProposal(externalProposal({groupId,epoch:1n,proposal:{type:1,keyPackage:b.keyPackage},senderIndex:0,signaturePriv:gateway.priv}))).toThrow(/epoch/);
  expect(()=>group.verifyProposal(propose(group,{type:2,leafNode:b.keyPackage.leafNode}))).toThrow(/not allowed/);
  // An Add whose key package signature is broken cannot be committed.
  const broken=structuredClone(b.keyPackage);broken.signature[5]!^=1;
  const bad=group.verifyProposal(propose(group,{type:1,keyPackage:broken}));
  expect(()=>group.createCommit({byRef:[bad]})).toThrow(/KeyPackage/);
 });
});
