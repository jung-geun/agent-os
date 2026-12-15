import {aeadOpen,aeadSeal,cipherSuite,constantEqual,decryptWithLabel,encryptWithLabel,expandWithLabel,extract,keyPackageRef,mac,Nh,proposalRef,publicKeyOf,random,signWithLabel,verifyWithLabel} from './discord-dave-crypto.ts';
import {confirmedTranscriptHash,epochSecretsFrom,interimTranscriptHash,keySchedule,mlsExport,pskSecretOf,welcomeKey,type EpochSecrets} from './discord-dave-keyschedule.ts';
import * as M from './discord-dave-mls.ts';
import {decode,encode} from './discord-dave-tls.ts';
import {commonAncestor,directPath,RatchetTree} from './discord-dave-tree.ts';
import {createUpdatePath,decryptUpdatePath,keysFromPathSecret,mergeUpdatePath,type PrivateKeys} from './discord-dave-treekem.ts';

/*
 * One member's state of an MLS group (RFC 9420, https://www.rfc-editor.org/rfc/rfc9420.html): group creation (§11), joining from a
 * Welcome (§12.4.3.1), verifying proposals from members, external senders (§12.1.8) and new members, applying a proposal list
 * (§12.2, §12.3), processing a Commit (§12.4.2) and creating one with its Welcome (§12.4.1). Every operation returns a new
 * MlsGroup; the old one stays usable (DAVE keeps the previous epoch's keys for in-flight media).
 * Not supported (refused): PrivateMessage handshake messages, ReInit, ExternalInit/external commits, branch/reinit resumption PSKs.
 */

export class MlsError extends Error {constructor(message:string){super(message);this.name='MlsError';}}
const fail=(message:string):never=>{throw new MlsError(message);};

export interface GroupState {
 groupId:Buffer;epoch:bigint;tree:RatchetTree;extensions:M.Extension[];
 confirmedTranscriptHash:Buffer;interimTranscriptHash:Buffer;secrets:EpochSecrets;
 myIndex:number;privateKeys:PrivateKeys;signaturePriv:Buffer;
 /** resumption_psk of recent epochs (epoch → secret), for resumption PSKs. */
 resumption:Map<bigint,Buffer>;
}
/** A verified proposal with the sender it came from and its reference. */
export interface ValidProposal {proposal:M.Proposal;sender:M.Sender;ref:Buffer}
/** Looks up an external PSK secret by its id; null when unknown. */
export type PskLookup=(pskId:Buffer)=>Buffer|null;

export interface JoinInput {
 welcome:M.Welcome;keyPackage:M.KeyPackage;initPriv:Buffer;encryptionPriv:Buffer;signaturePriv:Buffer;
 /** The tree when the GroupInfo has no ratchet_tree extension. */
 ratchetTree?:RatchetTree;psks?:PskLookup;
}
export interface CommitResult {message:M.MlsMessage;bytes:Buffer;welcome:M.Welcome|null;next:MlsGroup;added:number[]}

const encodeLeaf=(leaf:M.LeafNode)=>encode(w=>M.writeLeafNode(w,leaf));
const nodeKey=(tree:RatchetTree,node:number)=>{const n=tree.nodes[node];return n?.leaf?.encryptionKey??n?.parent?.encryptionKey??null;};

/** Decrypts a Welcome's group secrets for one key package and its GroupInfo (no tree checks yet). Null when it is not for us. */
export function joinWelcomeSecrets(welcome:M.Welcome,keyPackage:M.KeyPackage,initPriv:Buffer,psks:readonly {id:M.PreSharedKeyID;secret:Buffer}[]|((ids:M.PreSharedKeyID[])=>{id:M.PreSharedKeyID;secret:Buffer}[])):{secrets:M.GroupSecrets;groupInfo:M.GroupInfo;welcomeExtract:Buffer}|null{
 if(welcome.cipherSuite!==cipherSuite||keyPackage.cipherSuite!==cipherSuite)return null;
 const ref=keyPackageRef(encode(w=>M.writeKeyPackage(w,keyPackage)));
 const entry=welcome.secrets.find(s=>constantEqual(s.newMember,ref));
 if(!entry)return null;
 const plain=decryptWithLabel(initPriv,'Welcome',welcome.encryptedGroupInfo,entry.encryptedGroupSecrets.kemOutput,entry.encryptedGroupSecrets.ciphertext);
 if(!plain)return null;
 const secrets=decode(plain,M.readGroupSecrets);
 const resolved=typeof psks==='function'?psks(secrets.psks):psks;
 const welcomeExtract=extract(secrets.joinerSecret,pskSecretOf(resolved)??Buffer.alloc(Nh));
 const {key,nonce}=welcomeKey(expandWithLabel(welcomeExtract,'welcome',Buffer.alloc(0),Nh));
 const info=aeadOpen(key,nonce,Buffer.alloc(0),welcome.encryptedGroupInfo);
 if(!info)return null;
 return {secrets,groupInfo:decode(info,M.readGroupInfo),welcomeExtract};
}

export class MlsGroup {
 private constructor(readonly state:GroupState){}

 get groupId(){return this.state.groupId;}
 get epoch(){return this.state.epoch;}
 get myIndex(){return this.state.myIndex;}
 get tree(){return this.state.tree;}
 get extensions(){return this.state.extensions;}
 get epochAuthenticator(){return this.state.secrets.epochAuthenticator;}
 get signaturePriv(){return this.state.signaturePriv;}
 groupContext():M.GroupContext{
  const s=this.state;
  return {version:M.mls10,cipherSuite,groupId:s.groupId,epoch:s.epoch,treeHash:s.tree.treeHash(),confirmedTranscriptHash:s.confirmedTranscriptHash,extensions:s.extensions};
 }
 groupContextBytes(){return encode(w=>M.writeGroupContext(w,this.groupContext()));}
 /** MLS-Exporter for this epoch (§8.5). */
 export(label:string,context:Uint8Array,length:number){return mlsExport(this.state.secrets.exporterSecret,label,context,length);}
 /** Members by leaf index. */
 roster(){const out=new Map<number,M.LeafNode>();for(const i of this.state.tree.members())out.set(i,this.state.tree.leaf(i)!);return out;}
 externalSenders():M.ExternalSender[]{
  const ext=M.findExtension(this.state.extensions,M.ExtensionType.externalSenders);
  return ext?decode(ext.data,M.readExternalSenders):[];
 }

 // ---- creation and joining ----

 /** A one-member group at epoch 0 (§11). */
 static create(input:{groupId:Buffer;leafNode:M.LeafNode;encryptionPriv:Buffer;signaturePriv:Buffer;extensions:M.Extension[]}):MlsGroup{
  const tree=new RatchetTree([{leaf:input.leafNode}]);
  const secrets=epochSecretsFrom(random(Nh),Buffer.alloc(0),Buffer.alloc(0));
  const confirmed=Buffer.alloc(0);
  const tag=mac(secrets.confirmationKey,confirmed);
  return new MlsGroup({groupId:input.groupId,epoch:0n,tree,extensions:input.extensions,confirmedTranscriptHash:confirmed,interimTranscriptHash:interimTranscriptHash(confirmed,tag),secrets,myIndex:0,privateKeys:new Map([[0,input.encryptionPriv]]),signaturePriv:input.signaturePriv,resumption:new Map([[0n,secrets.resumptionPsk]])});
 }

 /** Joins from a Welcome (§12.4.3.1), checking the GroupInfo signature, the whole tree and the confirmation tag. */
 static join(input:JoinInput):MlsGroup{
  const lookup=(ids:M.PreSharedKeyID[])=>ids.map(id=>{
   if(id.type!==1)fail('resumption PSKs are not supported when joining');
   const secret=input.psks?.((id as {pskId:Buffer}).pskId);
   if(!secret)fail('unknown PSK in Welcome');
   return {id,secret:secret!};
  });
  const opened=joinWelcomeSecrets(input.welcome,input.keyPackage,input.initPriv,lookup);
  if(!opened)fail('the Welcome is not for this key package or does not decrypt');
  const {secrets,groupInfo,welcomeExtract}=opened!;
  const gc=groupInfo.groupContext;
  if(gc.version!==M.mls10||gc.cipherSuite!==cipherSuite)fail('unexpected version or cipher suite in GroupInfo');
  const treeExt=M.findExtension(groupInfo.extensions,M.ExtensionType.ratchetTree);
  const tree=treeExt?RatchetTree.fromExtension(decode(treeExt.data,M.readRatchetTree)):input.ratchetTree?.clone();
  if(!tree)fail('no ratchet tree');
  const signer=tree!.leaf(groupInfo.signer);
  if(!signer||!verifyWithLabel(signer.signatureKey,'GroupInfoTBS',M.groupInfoTbs(groupInfo),groupInfo.signature))fail('GroupInfo signature does not verify');
  MlsGroup.verifyTree(tree!,gc.groupId,gc.treeHash);
  const mine=encodeLeaf(input.keyPackage.leafNode);
  const myIndex=tree!.members().find(i=>encodeLeaf(tree!.leaf(i)!).equals(mine));
  if(myIndex===undefined)fail('our leaf is not in the tree');
  const privateKeys:PrivateKeys=new Map([[2*myIndex!,input.encryptionPriv]]);
  if(secrets.pathSecret){
   const lca=commonAncestor(2*myIndex!,2*groupInfo.signer,tree!.leafCount);
   const keys=keysFromPathSecret(tree!,lca,secrets.pathSecret,directPath(lca,tree!.leafCount));
   if(!keys)fail('path secret does not match the tree');
   for(const [node,key] of keys!)privateKeys.set(node,key);
  }
  const gcBytes=encode(w=>M.writeGroupContext(w,gc));
  const epochSecrets=epochSecretsFrom(expandWithLabel(welcomeExtract,'epoch',gcBytes,Nh),secrets.joinerSecret,expandWithLabel(welcomeExtract,'welcome',Buffer.alloc(0),Nh));
  if(!constantEqual(mac(epochSecrets.confirmationKey,gc.confirmedTranscriptHash),groupInfo.confirmationTag))fail('GroupInfo confirmation tag does not match');
  return new MlsGroup({groupId:gc.groupId,epoch:gc.epoch,tree:tree!,extensions:gc.extensions,confirmedTranscriptHash:gc.confirmedTranscriptHash,interimTranscriptHash:interimTranscriptHash(gc.confirmedTranscriptHash,groupInfo.confirmationTag),secrets:epochSecrets,myIndex:myIndex!,privateKeys,signaturePriv:input.signaturePriv,resumption:new Map([[gc.epoch,epochSecrets.resumptionPsk]])});
 }

 /** Tree integrity for a joiner (§12.4.3.1): tree hash, parent hashes, leaves, unmerged leaves, unique keys. */
 static verifyTree(tree:RatchetTree,groupId:Buffer,treeHash:Buffer){
  if(!constantEqual(tree.treeHash(),treeHash))fail('tree hash does not match the GroupContext');
  if(!tree.verifyParentHashes())fail('ratchet tree parent hashes are not valid');
  if(!tree.verifyUnmergedLeaves())fail('ratchet tree unmerged leaves are not valid');
  if(!tree.verifyUniqueKeys())fail('ratchet tree repeats a key');
  for(const index of tree.members())if(!tree.verifyLeaf(tree.leaf(index)!,groupId,index))fail('leaf '+index+' is not valid');
 }

 // ---- proposals ----

 /**
  * Verifies a proposal sent as a PublicMessage in this epoch: from a member (signature and membership tag), from an external
  * sender listed in external_senders (signature; only add, remove, psk, reinit, group_context_extensions), or a new member's
  * own Add (signature with its key package's key). Returns the proposal with its reference.
  */
 verifyProposal(message:M.MlsMessage):ValidProposal{
  const pm=message.publicMessage;
  if(message.wireFormat!==M.WireFormat.public||!pm)fail('proposal must be a PublicMessage');
  const {content,auth}=pm!;
  if(content.contentType!==M.ContentType.proposal||!content.proposal)fail('not a proposal');
  if(!content.groupId.equals(this.state.groupId))fail('proposal for another group');
  if(content.epoch!==this.state.epoch)fail('proposal for epoch '+content.epoch+', group is at '+this.state.epoch);
  const proposal=content.proposal!;
  const gc=this.groupContextBytes();
  let key:Buffer|undefined;
  if(content.sender.type===M.SenderType.member){
   key=this.state.tree.leaf(content.sender.index)?.signatureKey;
   if(!key)fail('proposal from an unknown member');
   if(!pm!.membershipTag||!constantEqual(mac(this.state.secrets.membershipKey,M.authenticatedContentTbm(content,auth,gc)),pm!.membershipTag))fail('membership tag does not verify');
  }else if(content.sender.type===M.SenderType.external){
   const sender=this.externalSenders()[content.sender.index];
   if(!sender)fail('proposal from an unknown external sender');
   if(![M.ProposalType.add,M.ProposalType.remove,M.ProposalType.psk,M.ProposalType.reinit,M.ProposalType.groupContextExtensions].includes(proposal.type as 1))fail('proposal type not allowed from an external sender');
   key=sender!.signatureKey;
  }else if(content.sender.type===M.SenderType.newMemberProposal){
   if(proposal.type!==M.ProposalType.add)fail('new member proposals must be Add');
   key=(proposal as {keyPackage:M.KeyPackage}).keyPackage.leafNode.signatureKey;
  }else fail('unsupported proposal sender');
  if(!verifyWithLabel(key!,'FramedContentTBS',M.framedContentTbs(M.WireFormat.public,content,gc),auth.signature))fail('proposal signature does not verify');
  return {proposal,sender:content.sender,ref:proposalRef(M.authenticatedContent(M.WireFormat.public,content,auth))};
 }

 /** KeyPackage validation (§10.1) against this group. */
 private validKeyPackage(kp:M.KeyPackage){
  if(kp.version!==M.mls10||kp.cipherSuite!==cipherSuite)return false;
  if(kp.leafNode.source!==M.LeafNodeSource.keyPackage||!verifyWithLabel(kp.leafNode.signatureKey,'KeyPackageTBS',M.keyPackageTbs(kp),kp.signature))return false;
  if(constantEqual(kp.initKey,kp.leafNode.encryptionKey))return false;
  return this.state.tree.verifyLeaf(kp.leafNode,this.state.groupId,0)&&this.compatibleLeaf(kp.leafNode);
 }
 /** Credential types and required capabilities agree between a new leaf and the group (§7.3). */
 private compatibleLeaf(leaf:M.LeafNode,extensions=this.state.extensions){
  const required=M.findExtension(extensions,M.ExtensionType.requiredCapabilities);
  if(required){
   const r=decode(required.data,rd=>({extensions:rd.vector(v=>v.u16()),proposals:rd.vector(v=>v.u16()),credentials:rd.vector(v=>v.u16())}));
   if(!r.extensions.every(t=>t<=5||leaf.capabilities.extensions.includes(t))||!r.proposals.every(t=>t<=7||leaf.capabilities.proposals.includes(t))||!r.credentials.every(t=>leaf.capabilities.credentials.includes(t)))return false;
  }
  for(const member of this.roster().values()){
   if(!member.capabilities.credentials.includes(leaf.credential.type)||!leaf.capabilities.credentials.includes(member.credential.type))return false;
  }
  return true;
 }

 /** Validates (§12.2) and applies (§12.3) a proposal list for a commit by `committer`. */
 private applyProposals(proposals:readonly {proposal:M.Proposal;sender:M.Sender}[],committer:number,psks?:PskLookup){
  const tree=this.state.tree.clone();
  let extensions=this.state.extensions;
  const byType=(type:number)=>proposals.filter(p=>p.proposal.type===type);
  const touched=new Set<number>();
  if(proposals.some(p=>p.proposal.type===M.ProposalType.reinit||p.proposal.type===M.ProposalType.externalInit))fail('ReInit and ExternalInit are not supported');
  const gce=byType(M.ProposalType.groupContextExtensions);
  if(gce.length>1)fail('more than one GroupContextExtensions proposal');
  if(gce[0])extensions=(gce[0].proposal as {extensions:M.Extension[]}).extensions;
  for(const {proposal,sender} of byType(M.ProposalType.update)){
   const leafNode=(proposal as {leafNode:M.LeafNode}).leafNode;
   if(sender.type!==M.SenderType.member)fail('Update from a non-member');
   const index=sender.index;
   if(index===committer)fail('commit contains the committer\'s own Update');
   if(touched.has(index))fail('several Update/Remove proposals for one leaf');
   touched.add(index);
   const old=tree.leaf(index);
   if(!old||leafNode.source!==M.LeafNodeSource.update||constantEqual(old.encryptionKey,leafNode.encryptionKey)||!tree.verifyLeaf(leafNode,this.state.groupId,index))fail('invalid Update leaf node');
   tree.updateLeaf(index,leafNode);
  }
  for(const {proposal} of byType(M.ProposalType.remove)){
   const removed=(proposal as {removed:number}).removed;
   if(removed===committer)fail('commit removes the committer');
   if(touched.has(removed))fail('several Update/Remove proposals for one leaf');
   if(!tree.leaf(removed))fail('Remove of a blank leaf');
   touched.add(removed);
   tree.removeLeaf(removed);
  }
  const added:number[]=[];const keyPackages:M.KeyPackage[]=[];
  const signatureKeys=new Set(tree.members().map(i=>tree.leaf(i)!.signatureKey.toString('hex')));
  for(const {proposal} of byType(M.ProposalType.add)){
   const kp=(proposal as {keyPackage:M.KeyPackage}).keyPackage;
   if(!this.validKeyPackage(kp)||!this.compatibleLeaf(kp.leafNode,extensions))fail('invalid KeyPackage in Add');
   const sig=kp.leafNode.signatureKey.toString('hex');
   if(signatureKeys.has(sig))fail('Add of a client already in the group');
   signatureKeys.add(sig);
   added.push(tree.addLeaf(kp.leafNode));keyPackages.push(kp);
  }
  const pskList:{id:M.PreSharedKeyID;secret:Buffer}[]=[];
  for(const {proposal} of byType(M.ProposalType.psk)){
   const id=(proposal as {psk:M.PreSharedKeyID}).psk;
   const encoded=encode(w=>M.writePskId(w,id));
   if(pskList.some(p=>encode(w=>M.writePskId(w,p.id)).equals(encoded)))fail('repeated PSK');
   let secret:Buffer|null|undefined=null;
   if(id.type===1)secret=psks?.(id.pskId);
   else if(id.usage===1&&id.groupId.equals(this.state.groupId))secret=this.state.resumption.get(id.epoch);
   if(!secret)fail('PSK not available');
   pskList.push({id,secret:secret!});
  }
  const pathRequired=!proposals.length||proposals.some(p=>[M.ProposalType.update,M.ProposalType.remove,M.ProposalType.externalInit,M.ProposalType.groupContextExtensions].includes(p.proposal.type as 2));
  return {tree,extensions,added,keyPackages,pskSecret:pskSecretOf(pskList),pskIds:pskList.map(p=>p.id),pathRequired};
 }

 private resolveProposals(commit:M.Commit,committer:number,cache:ReadonlyMap<string,ValidProposal>){
  return commit.proposals.map(p=>{
   if(p.proposal)return {proposal:p.proposal,sender:{type:M.SenderType.member,index:committer}};
   const found=cache.get(p.ref!.toString('hex'));
   if(!found)fail('commit references an unknown proposal');
   return found!;
  });
 }

 private next(update:Partial<GroupState>&Pick<GroupState,'tree'|'secrets'>):MlsGroup{
  const state:GroupState={...this.state,...update};
  // Keep only private keys whose node still carries the matching public key.
  const keys:PrivateKeys=new Map();
  for(const [node,key] of state.privateKeys){const pub=nodeKey(state.tree,node);if(pub&&constantEqual(pub,publicKeyOf(key)))keys.set(node,key);}
  state.privateKeys=keys;
  const resumption=new Map(state.resumption);resumption.set(state.epoch,state.secrets.resumptionPsk);
  for(const epoch of resumption.keys())if(epoch+8n<state.epoch)resumption.delete(epoch);
  state.resumption=resumption;
  return new MlsGroup(state);
 }

 // ---- processing a commit ----

 /**
  * Processes a Commit from another member (§12.4.2). `cache` holds the proposals verified in this epoch by reference.
  * Returns the next epoch's group, or {removed:true} when the commit removes us.
  */
 processCommit(message:M.MlsMessage,cache:ReadonlyMap<string,ValidProposal>,psks?:PskLookup):MlsGroup|{removed:true;group:null}{
  const pm=message.publicMessage;
  if(message.wireFormat!==M.WireFormat.public||!pm)fail('commit must be a PublicMessage');
  const {content,auth}=pm!;
  if(content.contentType!==M.ContentType.commit||!content.commit)fail('not a commit');
  if(!content.groupId.equals(this.state.groupId))fail('commit for another group');
  if(content.epoch!==this.state.epoch)fail('commit for epoch '+content.epoch+', group is at '+this.state.epoch);
  if(content.sender.type!==M.SenderType.member)fail('only member commits are supported');
  const committer=content.sender.index;
  if(committer===this.state.myIndex)fail('own commit: use the state prepared with it');
  const committerLeaf=this.state.tree.leaf(committer);
  if(!committerLeaf)fail('commit from an unknown member');
  const gc=this.groupContextBytes();
  if(!pm!.membershipTag||!constantEqual(mac(this.state.secrets.membershipKey,M.authenticatedContentTbm(content,auth,gc)),pm!.membershipTag))fail('membership tag does not verify');
  if(!verifyWithLabel(committerLeaf!.signatureKey,'FramedContentTBS',M.framedContentTbs(M.WireFormat.public,content,gc),auth.signature))fail('commit signature does not verify');
  const commit=content.commit!;
  const applied=this.applyProposals(this.resolveProposals(commit,committer,cache),committer,psks);
  const {tree}=applied;
  if(applied.pathRequired&&!commit.path)fail('commit needs an UpdatePath');
  let commitSecret:Buffer|null=null;
  let privateKeys=this.state.privateKeys;
  if(commit.path){
   const leaf=commit.path.leafNode;
   if(constantEqual(leaf.encryptionKey,committerLeaf!.encryptionKey))fail('UpdatePath leaf reuses the encryption key');
   if(!tree.verifyLeaf(leaf,this.state.groupId,committer)||!this.compatibleLeaf(leaf,applied.extensions))fail('UpdatePath leaf node is not valid');
   const filtered=tree.filteredDirectPath(committer);
   if(!mergeUpdatePath(tree,committer,commit.path))fail('UpdatePath does not merge (parent hash or repeated key)');
   if(tree.leaf(this.state.myIndex)){
    const provisional=encode(w=>M.writeGroupContext(w,{version:M.mls10,cipherSuite,groupId:this.state.groupId,epoch:this.state.epoch+1n,treeHash:tree.treeHash(),confirmedTranscriptHash:this.state.confirmedTranscriptHash,extensions:applied.extensions}));
    const out=decryptUpdatePath({tree,sender:committer,me:this.state.myIndex,path:commit.path,privateKeys:this.state.privateKeys,context:provisional,exclude:new Set(applied.added),filtered});
    if(!out)fail('could not decrypt the UpdatePath');
    commitSecret=out!.commitSecret;
    privateKeys=new Map([...this.state.privateKeys,...out!.privateKeys]);
   }
  }
  if(!tree.leaf(this.state.myIndex))return {removed:true,group:null};
  const confirmed=confirmedTranscriptHash(this.state.interimTranscriptHash,M.confirmedTranscriptHashInput(M.WireFormat.public,content,auth.signature));
  const newGc:M.GroupContext={version:M.mls10,cipherSuite,groupId:this.state.groupId,epoch:this.state.epoch+1n,treeHash:tree.treeHash(),confirmedTranscriptHash:confirmed,extensions:applied.extensions};
  const secrets=keySchedule(this.state.secrets.initSecret,commitSecret,applied.pskSecret,encode(w=>M.writeGroupContext(w,newGc)));
  if(!auth.confirmationTag||!constantEqual(mac(secrets.confirmationKey,confirmed),auth.confirmationTag))fail('confirmation tag does not match');
  return this.next({tree,secrets,epoch:newGc.epoch,extensions:applied.extensions,confirmedTranscriptHash:confirmed,interimTranscriptHash:interimTranscriptHash(confirmed,auth.confirmationTag!),privateKeys});
 }

 // ---- creating a commit ----

 /**
  * Commits proposals (by reference from `byRef`, or by value) as a PublicMessage (§12.4.1). The path is included when required
  * or forced. With Add proposals a Welcome for the new members is made, carrying the ratchet tree (DAVE requires the inline tree).
  */
 createCommit(input:{byRef?:readonly ValidProposal[];byValue?:readonly M.Proposal[];forcePath?:boolean;psks?:PskLookup;leafSecret?:Buffer}={}):CommitResult{
  const s=this.state;
  const byRef=input.byRef??[],byValue=input.byValue??[];
  const listed=[...byRef.map(p=>({proposal:p.proposal,sender:p.sender})),...byValue.map(proposal=>({proposal,sender:{type:M.SenderType.member,index:s.myIndex}}))];
  const applied=this.applyProposals(listed,s.myIndex,input.psks);
  const {tree}=applied;
  const usePath=applied.pathRequired||!!input.forcePath;
  let commitSecret:Buffer|null=null,path:M.UpdatePath|null=null,pathSecrets=new Map<number,Buffer>();
  let privateKeys=s.privateKeys;
  if(usePath){
   const exclude=new Set(applied.added);
   const created=createUpdatePath({tree,sender:s.myIndex,leafTemplate:s.tree.leaf(s.myIndex)!,signaturePriv:s.signaturePriv,groupId:s.groupId,exclude,...input.leafSecret?{leafSecret:input.leafSecret}:{},
    context:t=>encode(w=>M.writeGroupContext(w,{version:M.mls10,cipherSuite,groupId:s.groupId,epoch:s.epoch+1n,treeHash:t.treeHash(),confirmedTranscriptHash:s.confirmedTranscriptHash,extensions:applied.extensions}))});
   commitSecret=created.commitSecret;path=created.path;pathSecrets=created.pathSecrets;
   privateKeys=new Map([...s.privateKeys,...created.privateKeys]);
  }
  const commit:M.Commit={proposals:[...byRef.map(p=>({ref:p.ref})),...byValue.map(proposal=>({proposal}))],path};
  const content:M.FramedContent={groupId:s.groupId,epoch:s.epoch,sender:{type:M.SenderType.member,index:s.myIndex},authenticatedData:Buffer.alloc(0),contentType:M.ContentType.commit,commit};
  const oldGc=this.groupContextBytes();
  const signature=signWithLabel(s.signaturePriv,'FramedContentTBS',M.framedContentTbs(M.WireFormat.public,content,oldGc));
  const confirmed=confirmedTranscriptHash(s.interimTranscriptHash,M.confirmedTranscriptHashInput(M.WireFormat.public,content,signature));
  const newGc:M.GroupContext={version:M.mls10,cipherSuite,groupId:s.groupId,epoch:s.epoch+1n,treeHash:tree.treeHash(),confirmedTranscriptHash:confirmed,extensions:applied.extensions};
  const secrets=keySchedule(s.secrets.initSecret,commitSecret,applied.pskSecret,encode(w=>M.writeGroupContext(w,newGc)));
  const confirmationTag=mac(secrets.confirmationKey,confirmed);
  const auth={signature,confirmationTag};
  const membershipTag=mac(s.secrets.membershipKey,M.authenticatedContentTbm(content,auth,oldGc));
  const message:M.MlsMessage={version:M.mls10,wireFormat:M.WireFormat.public,publicMessage:{content,auth,membershipTag}};
  let welcome:M.Welcome|null=null;
  if(applied.added.length){
   const unsigned:M.GroupInfo={groupContext:newGc,extensions:[{type:M.ExtensionType.ratchetTree,data:tree.encode()}],confirmationTag,signer:s.myIndex,signature:Buffer.alloc(0)};
   const groupInfo={...unsigned,signature:signWithLabel(s.signaturePriv,'GroupInfoTBS',M.groupInfoTbs(unsigned))};
   const {key,nonce}=welcomeKey(secrets.welcomeSecret);
   const encryptedGroupInfo=aeadSeal(key,nonce,Buffer.alloc(0),encode(w=>M.writeGroupInfo(w,groupInfo)));
   welcome={cipherSuite,encryptedGroupInfo,secrets:applied.added.map((leafIndex,i)=>{
    const kp=applied.keyPackages[i]!;
    const lca=commonAncestor(2*s.myIndex,2*leafIndex,tree.leafCount);
    const groupSecrets:M.GroupSecrets={joinerSecret:secrets.joinerSecret,pathSecret:path?pathSecrets.get(lca)??null:null,psks:applied.pskIds};
    return {newMember:keyPackageRef(encode(w=>M.writeKeyPackage(w,kp))),encryptedGroupSecrets:encryptWithLabel(kp.initKey,'Welcome',encryptedGroupInfo,encode(w=>M.writeGroupSecrets(w,groupSecrets)))};
   })};
  }
  const next=this.next({tree,secrets,epoch:newGc.epoch,extensions:applied.extensions,confirmedTranscriptHash:confirmed,interimTranscriptHash:interimTranscriptHash(confirmed,confirmationTag),privateKeys});
  return {message,bytes:M.encodeMlsMessage(message),welcome,next,added:applied.added};
 }
}

/** A leaf node for a key package (§7.2): source key_package, lifetime 0..2^64-1 as the DAVE gateway requires. */
export function createLeafNode(input:{credential:M.Credential;signaturePriv:Buffer;encryptionPub:Buffer;capabilities:M.Capabilities;lifetime?:M.Lifetime}):M.LeafNode{
 const unsigned:M.LeafNode={encryptionKey:input.encryptionPub,signatureKey:publicKeyOf(input.signaturePriv),credential:input.credential,capabilities:input.capabilities,source:M.LeafNodeSource.keyPackage,lifetime:input.lifetime??{notBefore:0n,notAfter:0xffffffffffffffffn},extensions:[],signature:Buffer.alloc(0)};
 return {...unsigned,signature:signWithLabel(input.signaturePriv,'LeafNodeTBS',M.leafNodeTbs(unsigned))};
}
/** A key package (§10) around an existing leaf node with a fresh init key. */
export function keyPackageWithLeaf(leafNode:M.LeafNode,initPub:Buffer,signaturePriv:Buffer):M.KeyPackage{
 const unsigned:M.KeyPackage={version:M.mls10,cipherSuite,initKey:initPub,leafNode,extensions:[],signature:Buffer.alloc(0)};
 return {...unsigned,signature:signWithLabel(signaturePriv,'KeyPackageTBS',M.keyPackageTbs(unsigned))};
}
/** A fresh leaf node and key package for joining. */
export function createKeyPackage(input:{credential:M.Credential;signaturePriv:Buffer;encryption:{priv:Buffer;pub:Buffer};init:{priv:Buffer;pub:Buffer};capabilities:M.Capabilities;lifetime?:M.Lifetime}):M.KeyPackage{
 return keyPackageWithLeaf(createLeafNode({credential:input.credential,signaturePriv:input.signaturePriv,encryptionPub:input.encryption.pub,capabilities:input.capabilities,...input.lifetime?{lifetime:input.lifetime}:{}}),input.init.pub,input.signaturePriv);
}

/** An external sender's proposal as a PublicMessage (§12.1.8; what the DAVE voice gateway sends with opcode 27). */
export function externalProposal(input:{groupId:Buffer;epoch:bigint;proposal:M.Proposal;senderIndex:number;signaturePriv:Buffer}):M.MlsMessage{
 const content:M.FramedContent={groupId:input.groupId,epoch:input.epoch,sender:{type:M.SenderType.external,index:input.senderIndex},authenticatedData:Buffer.alloc(0),contentType:M.ContentType.proposal,proposal:input.proposal};
 const signature=signWithLabel(input.signaturePriv,'FramedContentTBS',M.framedContentTbs(M.WireFormat.public,content,null));
 return {version:M.mls10,wireFormat:M.WireFormat.public,publicMessage:{content,auth:{signature}}};
}
/** The reference of a proposal message (§5.2), as an external sender computes it to revoke the proposal. */
export function proposalRefOf(message:M.MlsMessage){const pm=message.publicMessage!;return proposalRef(M.authenticatedContent(M.WireFormat.public,pm.content,pm.auth));}
