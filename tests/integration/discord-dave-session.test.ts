import {describe,expect,it} from 'vitest';
import {generateKeyPair} from '../../apps/control/src/discord-dave-crypto.ts';
import {externalProposal,proposalRefOf} from '../../apps/control/src/discord-dave-group.ts';
import * as M from '../../apps/control/src/discord-dave-mls.ts';
import {DECRYPT_FAILURE_TOLERANCE,DaveOp,DaveSession,displayableCode} from '../../apps/control/src/discord-dave-session.ts';
import {decode,encode,TlsReader} from '../../apps/control/src/discord-dave-tls.ts';

/*
 * The DAVE session state machine without a network (protocol.md opcodes 21–31, libdave mls::Session rules): the test plays the
 * voice gateway by calling the session's handlers with the binary/JSON messages the gateway would send.
 */
const CHANNEL='987654321098765432',A='100000000000000001',B='200000000000000002',C='300000000000000003';
const groupId=Buffer.alloc(8);groupId.writeBigUInt64BE(BigInt(CHANNEL));
const gateway=generateKeyPair();
const otherGateway=generateKeyPair();
const senderBytes=(pub:Buffer)=>encode(w=>M.writeExternalSender(w,{signatureKey:pub,credential:{type:1,identity:Buffer.from('gw')}}));
let seq=0;
const binary=(op:number,payload:Buffer)=>{const head=Buffer.alloc(3);head.writeUInt16BE(++seq&0xffff);head[2]=op;return Buffer.concat([head,payload]);};
const withTransition=(id:number,payload:Buffer)=>{const head=Buffer.alloc(2);head.writeUInt16BE(id);return Buffer.concat([head,payload]);};

function member(userId:string,others:string[]){
 const sent:{op:number;d?:any;binary?:Buffer}[]=[];
 const session=new DaveSession(userId,CHANNEL,{sendJson:(op,d)=>sent.push({op,d}),sendBinary:(op,payload)=>sent.push({op,binary:payload})});
 session.addUsers(others);
 return {session,sent,last:(op:number)=>[...sent].reverse().find(m=>m.op===op)};
}
const keyPackageOf=(m:ReturnType<typeof member>)=>decode(m.last(DaveOp.keyPackage)!.binary!,M.readKeyPackage);
const proposals=(epoch:bigint,list:M.Proposal[],signer=gateway.priv)=>{
 const messages=list.map(proposal=>externalProposal({groupId,epoch,proposal,senderIndex:0,signaturePriv:signer}));
 return {messages,payload:encode(w=>{w.u8(0);w.vector(messages,M.writeMlsMessage);})};
};
const splitCommitWelcome=(payload:Buffer)=>{const r=TlsReader.of(payload);const commit=M.encodeMlsMessage(M.readMlsMessage(r));const welcome=r.remaining?r.raw(r.remaining):null;return {commit,welcome};};

/** A and B: both pending, A commits B's Add, B joins from the Welcome, transition 1 executed. */
function pair(){
 const a=member(A,[B]),b=member(B,[A]);
 for(const m of [a,b]){m.session.start(1);m.session.handleBinary(binary(DaveOp.externalSender,senderBytes(gateway.pub)));}
 const addB=proposals(0n,[{type:1,keyPackage:keyPackageOf(b)}]);
 a.session.handleBinary(binary(DaveOp.proposals,addB.payload));
 const {commit,welcome}=splitCommitWelcome(a.last(DaveOp.commitWelcome)!.binary!);
 a.session.handleBinary(binary(DaveOp.announceCommit,withTransition(1,commit)));
 b.session.handleBinary(binary(DaveOp.welcome,withTransition(1,welcome!)));
 for(const m of [a,b])m.session.handleJson(DaveOp.executeTransition,{transition_id:1});
 return {a,b};
}

describe('DAVE session (opcodes 21–31)',()=>{
 it('sends a key package on start, commits gateway proposals by reference, becomes ready, and encrypts on execute only',()=>{
  const a=member(A,[B]),b=member(B,[A]);
  for(const m of [a,b])m.session.start(1);
  expect(a.last(DaveOp.keyPackage)).toBeTruthy();
  for(const m of [a,b])m.session.handleBinary(binary(DaveOp.externalSender,senderBytes(gateway.pub)));
  a.session.handleBinary(binary(DaveOp.proposals,proposals(0n,[{type:1,keyPackage:keyPackageOf(b)}]).payload));
  const {commit,welcome}=splitCommitWelcome(a.last(DaveOp.commitWelcome)!.binary!);
  expect(welcome).not.toBeNull();
  a.session.handleBinary(binary(DaveOp.announceCommit,withTransition(4,commit)));
  b.session.handleBinary(binary(DaveOp.welcome,withTransition(4,welcome!)));
  expect(a.last(DaveOp.readyForTransition)!.d).toEqual({transition_id:4});
  expect(b.last(DaveOp.readyForTransition)!.d).toEqual({transition_id:4});
  // Before execute_transition: nothing is sent in the clear (dropped), except the SFU-style silence frame.
  expect(a.session.encrypt(Buffer.from('fc0102','hex'))).toBeNull();
  for(const m of [a,b])m.session.handleJson(DaveOp.executeTransition,{transition_id:4});
  const frame=a.session.encrypt(Buffer.from('fc0102','hex'))!;
  expect(b.session.decrypt(A,frame)!.toString('hex')).toBe('fc0102');
  expect(a.session.decrypt(B,b.session.encrypt(Buffer.from('fc0909','hex'))!)!.toString('hex')).toBe('fc0909');
  expect(b.session.decrypt(B,frame)).toBeNull();// not B's key
  expect(a.session.privacyCode).toBe(b.session.privacyCode);
 });
 it('refuses Adds for users not in the call and proposals not signed by the gateway (no commit is sent)',()=>{
  const a=member(A,[]);
  a.session.start(1);a.session.handleBinary(binary(DaveOp.externalSender,senderBytes(gateway.pub)));
  const stranger=member(C,[]);stranger.session.start(1);
  a.session.handleBinary(binary(DaveOp.proposals,proposals(0n,[{type:1,keyPackage:keyPackageOf(stranger)}]).payload));
  expect(a.last(DaveOp.commitWelcome)).toBeUndefined();
  a.session.addUsers([C]);
  a.session.handleBinary(binary(DaveOp.proposals,proposals(0n,[{type:1,keyPackage:keyPackageOf(stranger)}],otherGateway.priv).payload));
  expect(a.last(DaveOp.commitWelcome)).toBeUndefined();
  a.session.handleBinary(binary(DaveOp.proposals,proposals(0n,[{type:1,keyPackage:keyPackageOf(stranger)}]).payload));
  expect(a.last(DaveOp.commitWelcome)).toBeTruthy();
 });
 it('revoked proposals are dropped; a commit that does not match the queue is flagged (31) and a new key package follows',()=>{
  const {a,b}=pair();
  a.session.addUsers([C]);b.session.addUsers([C]);
  const c=member(C,[A,B]);c.session.start(1);
  const addC=proposals(1n,[{type:1,keyPackage:keyPackageOf(c)}]);
  b.session.handleBinary(binary(DaveOp.proposals,addC.payload));
  a.session.handleBinary(binary(DaveOp.proposals,addC.payload));
  const bCommit=splitCommitWelcome(b.last(DaveOp.commitWelcome)!.binary!).commit;
  const revoke=encode(w=>{w.u8(1);w.vector(addC.messages.map(proposalRefOf),(v,r)=>v.opaque(r));});
  const commitsBefore=a.sent.filter(m=>m.op===DaveOp.commitWelcome).length;
  a.session.handleBinary(binary(DaveOp.proposals,revoke));
  expect(a.sent.filter(m=>m.op===DaveOp.commitWelcome).length).toBe(commitsBefore);// nothing left to commit
  const keyPackages=a.sent.filter(m=>m.op===DaveOp.keyPackage).length;
  a.session.handleBinary(binary(DaveOp.announceCommit,withTransition(2,bCommit)));
  expect(a.last(DaveOp.invalidCommitWelcome)!.d).toEqual({transition_id:2});
  expect(a.sent.filter(m=>m.op===DaveOp.keyPackage).length).toBe(keyPackages+1);
  expect(a.session.group).toBeNull();
 });
 it('refuses a Welcome whose group lists another external sender',()=>{
  const a=member(A,[B]),b=member(B,[A]);
  a.session.start(1);b.session.start(1);
  a.session.handleBinary(binary(DaveOp.externalSender,senderBytes(otherGateway.pub)));
  b.session.handleBinary(binary(DaveOp.externalSender,senderBytes(gateway.pub)));
  a.session.handleBinary(binary(DaveOp.proposals,proposals(0n,[{type:1,keyPackage:keyPackageOf(b)}],otherGateway.priv).payload));
  const {welcome}=splitCommitWelcome(a.last(DaveOp.commitWelcome)!.binary!);
  b.session.handleBinary(binary(DaveOp.welcome,withTransition(3,welcome!)));
  expect(b.last(DaveOp.invalidCommitWelcome)!.d).toEqual({transition_id:3});
  expect(b.session.group).toBeNull();
 });
 it('downgrades to passthrough on a transition to protocol version 0 and upgrades again with a new group',()=>{
  const {a,b}=pair();
  a.session.handleJson(DaveOp.prepareTransition,{transition_id:7,protocol_version:0});
  expect(a.last(DaveOp.readyForTransition)!.d).toEqual({transition_id:7});
  expect(a.session.encrypting).toBe(true);// not before execute
  a.session.handleJson(DaveOp.executeTransition,{transition_id:7});
  expect(a.session.encrypting).toBe(false);
  expect(a.session.encrypt(Buffer.from('fc0a','hex'))!.toString('hex')).toBe('fc0a');
  expect(a.session.decrypt(B,Buffer.from('fc0b','hex'))!.toString('hex')).toBe('fc0b');
  // Upgrade: prepare_epoch 1 → new key package.
  const before=a.sent.filter(m=>m.op===DaveOp.keyPackage).length;
  a.session.handleJson(DaveOp.prepareEpoch,{epoch:1,protocol_version:1});
  expect(a.sent.filter(m=>m.op===DaveOp.keyPackage).length).toBe(before+1);
  void b;
 });
 it('frames that keep failing to decrypt make the session ask to be re-added once (31 with the last transition, then a new key package)',()=>{
  const {a,b}=pair();
  const good=b.session.encrypt(Buffer.from('fc0102','hex'))!;
  const broken=Buffer.from(good);broken[1]=broken[1]!^0xff;// tampered ciphertext: the tag no longer matches
  const invalidBefore=a.sent.filter(m=>m.op===DaveOp.invalidCommitWelcome).length,keyPackagesBefore=a.sent.filter(m=>m.op===DaveOp.keyPackage).length;
  // A failure streak broken by a good frame starts over.
  for(let index=0;index<DECRYPT_FAILURE_TOLERANCE;index++)expect(a.session.decrypt(B,broken)).toBeNull();
  expect(a.session.decrypt(B,b.session.encrypt(Buffer.from('fc0203','hex'))!)!.toString('hex')).toBe('fc0203');
  for(let index=0;index<DECRYPT_FAILURE_TOLERANCE;index++)a.session.decrypt(B,broken);
  expect(a.sent.filter(m=>m.op===DaveOp.invalidCommitWelcome).length).toBe(invalidBefore);
  // One more: past the tolerance.
  a.session.decrypt(B,broken);
  expect(a.sent.filter(m=>m.op===DaveOp.invalidCommitWelcome).length).toBe(invalidBefore+1);
  expect(a.last(DaveOp.invalidCommitWelcome)!.d).toEqual({transition_id:1});
  expect(a.sent.filter(m=>m.op===DaveOp.keyPackage).length).toBe(keyPackagesBefore+1);
  expect(a.session.stats.decryptRecoveries).toBe(1);
  // Still failing while it waits to be re-added: no second report.
  for(let index=0;index<3*DECRYPT_FAILURE_TOLERANCE;index++)a.session.decrypt(B,broken);
  expect(a.sent.filter(m=>m.op===DaveOp.invalidCommitWelcome).length).toBe(invalidBefore+1);
 });

 it('displayable codes follow protocol.md (5-digit groups from big-endian chunks)',()=>{
  const data=Buffer.alloc(32);data.writeUIntBE(123456,0,5);
  expect(displayableCode(data).slice(0,5)).toBe(String(123456%100000).padStart(5,'0'));
  expect(displayableCode(Buffer.alloc(32,0xff))).toMatch(/^\d{30}$/);
 });
});
