import {generateKeyPair} from './discord-dave-crypto.ts';
import {DAVE_MEDIA_LABEL,FrameDecryptor,FrameEncryptor,KeyRatchet,parseFrame,OPUS_SILENCE,CRYPTOR_EXPIRY_MS} from './discord-dave-frame.ts';
import {createLeafNode,keyPackageWithLeaf,MlsGroup,type ValidProposal} from './discord-dave-group.ts';
import * as M from './discord-dave-mls.ts';
import {decode,encode,TlsReader} from './discord-dave-tls.ts';

/*
 * The DAVE protocol state of one voice connection (https://github.com/discord/dave-protocol/blob/main/protocol.md), modelled on
 * libdave's mls::Session (cpp/src/mls/session.cpp) and its sample DaveSessionManager (samples/typescript), with the transition
 * handling discord.js uses against the real voice gateway (packages/voice/src/networking/DAVESession.ts):
 *
 *  - select_protocol_ack (4) / prepare_epoch (24, epoch 1): (re)create the local MLS state and send a key package (26).
 *  - external_sender_package (25): the voice gateway's credential and key; a one-member pending group is created with it.
 *  - proposals (27): only the gateway's Add/Remove, Adds only for users in the call (clients_connect 11 / client_disconnect 13);
 *    every queued proposal is committed by reference and sent as commit_welcome (28), with a Welcome when someone is added.
 *  - announce_commit_transition (29) / welcome (30): the winning commit (our own prepared state when it is ours) or our Welcome
 *    becomes the group; receive ratchets are prepared and ready_for_transition (23) is sent; anything invalid is reported with
 *    invalid_commit_welcome (31) and the state starts over with a new key package.
 *  - prepare_transition (21) / execute_transition (22): the sender switches to the new epoch's key ratchet (or to passthrough for
 *    protocol version 0) only on execute; transition id 0 executes at once. Receivers keep earlier ratchets for 10 s.
 *
 * Media: our frames are encrypted with our ratchet (MLS-Exporter "Discord Secure Frames v0", user id little-endian, 16 bytes);
 * each other user's frames with theirs.
 */

/** Failed frames in a row before the session asks to be re-added (op 31); @discordjs/voice uses the same 36. */
export const DECRYPT_FAILURE_TOLERANCE=36;
export const DaveOp={prepareTransition:21,executeTransition:22,readyForTransition:23,prepareEpoch:24,externalSender:25,keyPackage:26,proposals:27,commitWelcome:28,announceCommit:29,welcome:30,invalidCommitWelcome:31} as const;
export const DAVE_PROTOCOL_VERSION=1;
const MAX_OUTBOUND_COMMITS=16;

export interface DaveTransport {sendJson(op:number,d:unknown):void;sendBinary(op:number,payload:Buffer):void}
export interface DaveSessionOptions {now?:()=>number;log?:(message:string)=>void;signaturePriv?:Buffer}

const leafCapabilities:M.Capabilities={versions:[M.mls10],cipherSuites:[2],extensions:[],proposals:[],credentials:[M.CredentialType.basic]};
const bigEndian64=(value:string)=>{const b=Buffer.alloc(8);b.writeBigUInt64BE(BigInt(value));return b;};
const littleEndian64=(value:string)=>{const b=Buffer.alloc(8);b.writeBigUInt64LE(BigInt(value));return b;};

/** A displayable code (protocol.md "Displayable Codes"): groups of `group` digits from big-endian chunks of the data. */
export function displayableCode(data:Buffer,length=30,group=5){
 if(data.length<length||length%group!==0||group>=8)throw new Error('invalid displayable code parameters');
 let out='';
 for(let i=0;i<length;i+=group){
  let value=0n;for(let j=0;j<group;j++)value=(value<<8n)|BigInt(data[i+j]!);
  out+=(value%10n**BigInt(group)).toString().padStart(group,'0');
 }
 return out;
}

export class DaveSession {
 protocolVersion=0;
 readonly encryptor=new FrameEncryptor();
 private readonly decryptors=new Map<string,FrameDecryptor>();
 private readonly recognized=new Set<string>();
 private readonly signaturePriv:Buffer;
 private readonly groupId:Buffer;
 private readonly now:()=>number;
 private externalSender:M.ExternalSender|null=null;
 private leaf:{leafNode:M.LeafNode;encryptionPriv:Buffer}|null=null;
 private joinKeyPackage:{keyPackage:M.KeyPackage;initPriv:Buffer}|null=null;
 private pending:MlsGroup|null=null;
 private current:MlsGroup|null=null;
 private queue:ValidProposal[]=[];
 private proposalsSeen=false;
 private outbound:{bytes:Buffer;next:MlsGroup}[]=[];
 private readonly transitions=new Map<number,number>();
 private latestPreparedVersion=0;
 lastTransitionId:number|null=null;
 /**
  * Frames from members we hold a decryptor for that still fail in a row. Past DECRYPT_FAILURE_TOLERANCE the group is out of step
  * (a missed commit, a stale epoch): report the last transition as invalid (op 31) and start over with a key package, once, until
  * we are back in a group. Same tolerance as @discordjs/voice's DAVESession.
  */
 private consecutiveFailures=0;
 private recovering=false;
 /** Counts of what happened, for status and tests. */
 readonly stats={keyPackages:0,commitsSent:0,commitsProcessed:0,welcomesProcessed:0,invalid:0,transitions:0,decryptRecoveries:0};

 constructor(readonly selfUserId:string,readonly channelId:string,private readonly transport:DaveTransport,private readonly options:DaveSessionOptions={}){
  this.signaturePriv=options.signaturePriv??generateKeyPair().priv;
  this.groupId=bigEndian64(channelId);
  this.now=options.now??Date.now;
  this.encryptor.passthrough=true;
 }
 private log(message:string){this.options.log?.(message);}
 /** The established MLS group (null while pending). */
 get group(){return this.current;}
 get epoch(){return this.current?.epoch??null;}
 /** Whether our media is end-to-end encrypted now. */
 get encrypting(){return !this.encryptor.passthrough&&this.encryptor.hasKey;}
 /** The epoch authenticator as the 30-digit code Discord clients show, or null. */
 get privacyCode(){return this.current?displayableCode(this.current.epochAuthenticator):null;}
 /** User ids of the group's members (by credential). */
 members(){return this.current?[...this.current.roster().values()].map(leaf=>M.userIdOf(leaf.credential)).filter((id):id is string=>!!id):[];}

 // ---- users in the call ----

 /** clients_connect (11). */
 addUsers(userIds:readonly string[]){
  for(const id of userIds){if(id===this.selfUserId)continue;this.recognized.add(id);this.setupDecryptor(id,this.latestPreparedVersion);}
 }
 /** client_disconnect (13). */
 removeUser(userId:string){this.recognized.delete(userId);this.decryptors.delete(userId);}

 // ---- voice gateway messages ----

 /** select_protocol_ack (4) with dave_protocol_version. */
 start(version:number){
  // An E2EE session from the start sends nothing until our key is installed; an upgrade later (prepare_epoch from version 0)
  // keeps passthrough until its transition executes.
  this.encryptor.passthrough=version===0;
  this.protocolVersion=version;this.handleInit(version);
 }

 /** A binary message from the voice gateway: uint16 sequence, uint8 opcode, payload. */
 handleBinary(message:Buffer){
  if(message.length<3)return;
  const op=message[2]!,payload=message.subarray(3);
  try{
   if(op===DaveOp.externalSender)this.setExternalSender(payload);
   else if(op===DaveOp.proposals)this.processProposals(payload);
   else if(op===DaveOp.announceCommit)this.processCommit(payload);
   else if(op===DaveOp.welcome)this.processWelcome(payload);
   else this.log('unknown DAVE binary opcode '+op);
  }catch(error){this.log('DAVE opcode '+op+' failed: '+(error instanceof Error?error.message:String(error)));}
 }
 /** JSON opcodes 21, 22, 24. */
 handleJson(op:number,d:unknown){
  const data=(d??{}) as {transition_id?:number;protocol_version?:number;epoch?:number};
  try{
   if(op===DaveOp.prepareTransition)this.prepareTransition(Number(data.transition_id??0),Number(data.protocol_version??0));
   else if(op===DaveOp.executeTransition)this.executeTransition(Number(data.transition_id??0));
   else if(op===DaveOp.prepareEpoch)this.prepareEpoch(Number(data.epoch??0),Number(data.protocol_version??0));
  }catch(error){this.log('DAVE opcode '+op+' failed: '+(error instanceof Error?error.message:String(error)));}
 }

 private handleInit(version:number){
  if(version>0){this.prepareEpoch(1,version);}
  else{this.prepareRatchets(0,0);this.executeTransition(0);}
 }

 /** dave_protocol_prepare_epoch (24): epoch 1 means a new group; a new key package is sent. */
 prepareEpoch(epoch:number,version:number){
  if(epoch!==1)return;
  this.protocolVersion=version;
  this.init();
  this.sendKeyPackage();
 }

 /** Resets the MLS state and makes a fresh leaf (new HPKE key; the signature key stays for the connection). */
 private init(){
  this.reset();
  const encryption=generateKeyPair();
  const leafNode=createLeafNode({credential:M.userCredential(this.selfUserId),signaturePriv:this.signaturePriv,encryptionPub:encryption.pub,capabilities:leafCapabilities});
  this.leaf={leafNode,encryptionPriv:encryption.priv};
  if(this.externalSender)this.createPendingGroup();
 }
 private reset(){
  this.pending=null;this.current=null;this.leaf=null;this.joinKeyPackage=null;
  this.queue=[];this.proposalsSeen=false;this.outbound=[];
 }
 private createPendingGroup(){
  if(!this.leaf||!this.externalSender)return;
  this.queue=[];this.proposalsSeen=false;this.outbound=[];
  this.pending=MlsGroup.create({groupId:this.groupId,leafNode:this.leaf.leafNode,encryptionPriv:this.leaf.encryptionPriv,signaturePriv:this.signaturePriv,extensions:[{type:M.ExtensionType.externalSenders,data:encode(w=>M.writeExternalSenders(w,[this.externalSender!]))}]});
 }
 private sendKeyPackage(){
  if(!this.leaf)return;
  // Key packages are not reused (libdave makes a new one each time); the leaf node stays the one the pending group holds.
  const init=generateKeyPair();
  const signed=keyPackageWithLeaf(this.leaf.leafNode,init.pub,this.signaturePriv);
  this.joinKeyPackage={keyPackage:signed,initPriv:init.priv};
  this.stats.keyPackages++;
  this.transport.sendBinary(DaveOp.keyPackage,encode(w=>M.writeKeyPackage(w,signed)));
 }

 /** dave_mls_external_sender_package (25). */
 setExternalSender(payload:Buffer){
  if(this.current)throw new Error('external sender after the group was established');
  const sender=decode(payload,M.readExternalSender);
  const same=this.externalSender&&encode(w=>M.writeExternalSender(w,this.externalSender!)).equals(encode(w=>M.writeExternalSender(w,sender)));
  if(this.pending&&same)return;
  this.externalSender=sender;
  if(this.leaf)this.createPendingGroup();
 }

 private recognizedUser(credential:M.Credential){
  const id=M.userIdOf(credential);
  return !!id&&(id===this.selfUserId||this.recognized.has(id));
 }
 /** libdave ValidateProposalMessage: a PublicMessage from the external sender, this epoch, Add (recognized user) or Remove. */
 private allowedProposal(proposal:ValidProposal){
  if(proposal.sender.type!==M.SenderType.external)return false;
  if(proposal.proposal.type===M.ProposalType.add)return this.recognizedUser(proposal.proposal.keyPackage.leafNode.credential);
  return proposal.proposal.type===M.ProposalType.remove;
 }

 /** dave_mls_proposals (27): append or revoke, then commit everything queued. Returns the commit_welcome payload sent, or null. */
 processProposals(payload:Buffer):Buffer|null{
  const base=this.pending??this.current;
  if(!base){this.log('proposals without an MLS group: ignored');return null;}
  const reader=TlsReader.of(payload);
  const operation=reader.u8();
  let queue=[...this.queue];
  if(operation===1){
   const refs=reader.vector(r=>r.opaque());reader.done();
   const before=queue.length;
   queue=queue.filter(p=>!refs.some(ref=>ref.equals(p.ref)));
   if(before-queue.length!==refs.length)throw new Error('revoke of an unknown or repeated proposal ref');
  }else if(operation===0){
   const messages=reader.vector(M.readMlsMessage);reader.done();
   for(const message of messages){
    const proposal=base.verifyProposal(message);
    if(queue.some(p=>p.ref.equals(proposal.ref)))throw new Error('duplicate proposal ref');
    if(!this.allowedProposal(proposal))throw new Error('proposal not allowed (type, sender or unrecognized user)');
    queue.push(proposal);
   }
  }else throw new Error('invalid proposals operation '+operation);
  if(!queue.every(p=>this.allowedProposal(p)))throw new Error('a queued proposal is no longer allowed');
  this.queue=queue;this.proposalsSeen=true;
  if(!queue.length)return null;
  const commit=base.createCommit({byRef:queue});
  if(this.outbound.length>=MAX_OUTBOUND_COMMITS)this.outbound.shift();
  this.outbound.push({bytes:commit.bytes,next:commit.next});
  const out=commit.welcome?Buffer.concat([commit.bytes,encode(w=>M.writeWelcome(w,commit.welcome!))]):commit.bytes;
  this.stats.commitsSent++;
  this.transport.sendBinary(DaveOp.commitWelcome,out);
  return out;
 }

 /** dave_mls_announce_commit_transition (29). */
 processCommit(payload:Buffer){
  const transitionId=payload.readUInt16BE(0);
  const bytes=payload.subarray(2);
  let result:'ok'|'ignored';
  try{result=this.applyCommit(bytes);}
  catch(error){this.log('invalid commit (transition '+transitionId+'): '+(error instanceof Error?error.message:String(error)));this.recoverFromInvalid(transitionId);return;}
  if(result==='ignored')return;
  this.stats.commitsProcessed++;
  this.joined(transitionId);
 }
 private applyCommit(bytes:Buffer):'ok'|'ignored'{
  if(!this.proposalsSeen){
   if(!this.current){this.log('commit without MLS state: ignored');return 'ignored';}
   throw new Error('commit without queued proposals');
  }
  const base=(this.pending??this.current)!;
  const message=M.decodeMlsMessage(bytes);
  const mine=this.outbound.find(o=>o.bytes.equals(bytes));
  if(!this.current&&!mine)throw new Error('commit before welcome');
  const pm=message.publicMessage;
  if(message.wireFormat!==M.WireFormat.public||!pm||pm.content.contentType!==M.ContentType.commit)throw new Error('not a public commit');
  if(!pm.content.groupId.equals(this.groupId))throw new Error('commit for another group');
  if(pm.content.epoch!==base.epoch)throw new Error('commit epoch mismatch');
  if(pm.content.sender.type!==M.SenderType.member)throw new Error('commit not from a member');
  const refs=pm.content.commit!.proposals.map(p=>{if(!p.ref)throw new Error('commit with a proposal by value');return p.ref.toString('hex');});
  if(new Set(refs).size!==refs.length)throw new Error('commit references a proposal twice');
  const queued=new Set(this.queue.map(p=>p.ref.toString('hex')));
  if(queued.size!==refs.length||!refs.every(r=>queued.has(r)))throw new Error('commit does not cover the queued proposals');
  if(!this.queue.every(p=>this.allowedProposal(p)))throw new Error('commit includes a proposal no longer allowed');
  let next:MlsGroup;
  if(mine)next=mine.next;
  else{
   const cache=new Map(this.queue.map(p=>[p.ref.toString('hex'),p]));
   const processed=base.processCommit(message,cache);
   if(!(processed instanceof MlsGroup))throw new Error('the commit removes us');
   next=processed;
  }
  const committer=pm.content.sender.index;
  const before=base.tree.leaf(committer),after=next.tree.leaf(committer);
  if(!before||!after||!encode(w=>M.writeCredential(w,before.credential)).equals(encode(w=>M.writeCredential(w,after.credential))))throw new Error('commit changes the committer credential');
  this.replaceGroup(next);
  return 'ok';
 }

 /** dave_mls_welcome (30). */
 processWelcome(payload:Buffer){
  const transitionId=payload.readUInt16BE(0);
  try{
   if(!this.joinKeyPackage||!this.leaf)throw new Error('no key package');
   if(!this.externalSender)throw new Error('no external sender');
   if(this.current)throw new Error('already in a group');
   const welcome=decode(payload.subarray(2),M.readWelcome);
   const group=MlsGroup.join({welcome,keyPackage:this.joinKeyPackage.keyPackage,initPriv:this.joinKeyPackage.initPriv,encryptionPriv:this.leaf.encryptionPriv,signaturePriv:this.signaturePriv});
   if(!group.groupId.equals(this.groupId))throw new Error('welcome for another group');
   const senders=group.externalSenders();
   if(senders.length!==1||!encode(w=>M.writeExternalSender(w,senders[0]!)).equals(encode(w=>M.writeExternalSender(w,this.externalSender!))))throw new Error('welcome group has an unexpected external sender');
   for(const leaf of group.roster().values())if(!this.recognizedUser(leaf.credential))throw new Error('welcome group lists an unrecognized user');
   this.replaceGroup(group);
  }catch(error){
   this.log('invalid welcome (transition '+transitionId+'): '+(error instanceof Error?error.message:String(error)));
   this.recoverFromInvalid(transitionId);
   return;
  }
  this.stats.welcomesProcessed++;
  this.joined(transitionId);
 }

 private replaceGroup(group:MlsGroup){
  const ids=[...group.roster().values()].map(leaf=>M.userIdOf(leaf.credential));
  if(ids.some(id=>!id)||new Set(ids).size!==ids.length)throw new Error('duplicate or non-basic identity in the group');
  this.current=group;
  this.pending=null;this.joinKeyPackage=null;this.leaf=null;
  this.queue=[];this.proposalsSeen=false;this.outbound=[];
 }
 /** After a commit or welcome: receive ratchets for the new epoch, ready_for_transition unless the transition is 0. */
 private joined(transitionId:number){
  this.recovering=false;this.consecutiveFailures=0;
  this.prepareRatchets(transitionId,this.protocolVersion);
  if(transitionId!==0)this.transport.sendJson(DaveOp.readyForTransition,{transition_id:transitionId});
 }
 private recoverFromInvalid(transitionId:number){
  this.stats.invalid++;
  this.transport.sendJson(DaveOp.invalidCommitWelcome,{transition_id:transitionId});
  this.transitions.clear();
  if(this.protocolVersion>0){this.init();this.sendKeyPackage();}
 }

 /** dave_protocol_prepare_transition (21). */
 prepareTransition(transitionId:number,version:number){
  this.prepareRatchets(transitionId,version);
  if(transitionId===0)this.executeTransition(0);
  else this.transport.sendJson(DaveOp.readyForTransition,{transition_id:transitionId});
 }
 /** dave_protocol_execute_transition (22): our sender switches now. */
 executeTransition(transitionId:number){
  if(!this.transitions.has(transitionId))return;
  const version=this.transitions.get(transitionId)!;
  this.transitions.delete(transitionId);
  const upgrade=this.protocolVersion===0||this.encryptor.passthrough;
  this.protocolVersion=version;
  this.lastTransitionId=transitionId;
  this.stats.transitions++;
  if(version===0){
   this.reset();
   this.encryptor.setKeyRatchet(null);this.encryptor.passthrough=true;
   for(const decryptor of this.decryptors.values())decryptor.transitionToPassthrough(true);
   return;
  }
  this.encryptor.setKeyRatchet(this.ratchetFor(this.selfUserId));
  this.encryptor.passthrough=false;
  if(upgrade)for(const decryptor of this.decryptors.values())decryptor.transitionToPassthrough(false,CRYPTOR_EXPIRY_MS);
 }
 private prepareRatchets(transitionId:number,version:number){
  for(const id of this.recognized)this.setupDecryptor(id,version);
  this.transitions.set(transitionId,version);
  this.latestPreparedVersion=version;
 }
 private setupDecryptor(userId:string,version:number){
  let decryptor=this.decryptors.get(userId);
  if(!decryptor){decryptor=new FrameDecryptor(this.now);if(this.protocolVersion===0)decryptor.transitionToPassthrough(true);this.decryptors.set(userId,decryptor);}
  if(version===0){decryptor.transitionToPassthrough(true);return;}
  const ratchet=this.ratchetFor(userId);
  if(ratchet)decryptor.transitionToKeyRatchet(ratchet,CRYPTOR_EXPIRY_MS);
 }
 private ratchetFor(userId:string){
  return this.current?new KeyRatchet(this.current.export(DAVE_MEDIA_LABEL,littleEndian64(userId),16)):null;
 }

 // ---- media ----

 /** Our Opus frame for the RTP layer: encrypted, unchanged in passthrough, or null (dropped) while no key is ready. */
 encrypt(opus:Buffer):Buffer|null{
  if(!this.encryptor.passthrough&&!this.encryptor.hasKey&&opus.equals(OPUS_SILENCE))return opus;
  return this.encryptor.encrypt(opus);
 }
 /** A received frame of `userId` after transport decryption: decrypted, passed through when allowed, or null. */
 decrypt(userId:string|null,frame:Buffer):Buffer|null{
  if(frame.equals(OPUS_SILENCE))return frame;
  const decryptor=userId?this.decryptors.get(userId):undefined;
  if(!decryptor)return this.protocolVersion===0&&!parseFrame(frame)?frame:null;
  const opened=decryptor.decrypt(frame);
  if(opened){this.consecutiveFailures=0;return opened;}
  if(this.protocolVersion>0&&++this.consecutiveFailures>DECRYPT_FAILURE_TOLERANCE&&!this.recovering){
   this.recovering=true;this.consecutiveFailures=0;this.stats.decryptRecoveries++;
   this.log('frames keep failing to decrypt: asking to be re-added (transition '+(this.lastTransitionId??0)+')');
   this.recoverFromInvalid(this.lastTransitionId??0);
  }
  return null;
 }
}
