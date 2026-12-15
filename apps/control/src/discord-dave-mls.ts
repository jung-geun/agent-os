import {type HpkeCiphertext} from './discord-dave-crypto.ts';
import {decode,encode,TlsError,type TlsReader,type TlsWriter} from './discord-dave-tls.ts';

/*
 * MLS 1.0 structures (RFC 9420, https://www.rfc-editor.org/rfc/rfc9420.html) with their TLS encodings, as far as DAVE needs them
 * plus what the MLS interop test vectors exercise: credentials (§5.3), framing (§6: MLSMessage, PublicMessage, FramedContent and the
 * TBS/TBM/transcript inputs), leaf and parent nodes (§7.1–7.2), UpdatePath (§7.6), GroupContext (§8.1), PreSharedKeyID (§8.4),
 * KeyPackage (§10), proposals and Commit (§12.1, §12.4), Welcome/GroupInfo/GroupSecrets (§12.4.3), ratchet_tree (§12.4.3.3) and
 * external_senders (§12.1.8.1). PrivateMessage is only carried as bytes: DAVE sends every handshake message as a PublicMessage
 * (https://github.com/discord/dave-protocol/blob/main/protocol.md#voice-gateway-commit-validity).
 */

export const mls10=1;
export const WireFormat={public:1,private:2,welcome:3,groupInfo:4,keyPackage:5} as const;
export const ContentType={application:1,proposal:2,commit:3} as const;
export const SenderType={member:1,external:2,newMemberProposal:3,newMemberCommit:4} as const;
export const ProposalType={add:1,update:2,remove:3,psk:4,reinit:5,externalInit:6,groupContextExtensions:7} as const;
export const ExtensionType={applicationId:1,ratchetTree:2,requiredCapabilities:3,externalPub:4,externalSenders:5} as const;
export const LeafNodeSource={keyPackage:1,update:2,commit:3} as const;
export const CredentialType={basic:1,x509:2} as const;

export interface Credential {type:number;identity?:Buffer;certificates?:Buffer[]}
export interface Capabilities {versions:number[];cipherSuites:number[];extensions:number[];proposals:number[];credentials:number[]}
export interface Extension {type:number;data:Buffer}
export interface Lifetime {notBefore:bigint;notAfter:bigint}
export interface LeafNode {
 encryptionKey:Buffer;signatureKey:Buffer;credential:Credential;capabilities:Capabilities;
 source:number;lifetime?:Lifetime;parentHash?:Buffer;extensions:Extension[];signature:Buffer;
}
export interface ParentNode {encryptionKey:Buffer;parentHash:Buffer;unmergedLeaves:number[]}
export type TreeNode={leaf:LeafNode;parent?:undefined}|{parent:ParentNode;leaf?:undefined};
export interface KeyPackage {version:number;cipherSuite:number;initKey:Buffer;leafNode:LeafNode;extensions:Extension[];signature:Buffer}
export interface GroupContext {version:number;cipherSuite:number;groupId:Buffer;epoch:bigint;treeHash:Buffer;confirmedTranscriptHash:Buffer;extensions:Extension[]}
export interface ExternalSender {signatureKey:Buffer;credential:Credential}
export type PreSharedKeyID={type:1;pskId:Buffer;nonce:Buffer}|{type:2;usage:number;groupId:Buffer;epoch:bigint;nonce:Buffer};
export type Proposal=
 |{type:1;keyPackage:KeyPackage}
 |{type:2;leafNode:LeafNode}
 |{type:3;removed:number}
 |{type:4;psk:PreSharedKeyID}
 |{type:5;groupId:Buffer;version:number;cipherSuite:number;extensions:Extension[]}
 |{type:6;kemOutput:Buffer}
 |{type:7;extensions:Extension[]};
export type ProposalOrRef={proposal:Proposal;ref?:undefined}|{ref:Buffer;proposal?:undefined};
export interface UpdatePathNode {encryptionKey:Buffer;encryptedPathSecret:HpkeCiphertext[]}
export interface UpdatePath {leafNode:LeafNode;nodes:UpdatePathNode[]}
export interface Commit {proposals:ProposalOrRef[];path:UpdatePath|null}
export interface Sender {type:number;index:number}
export interface FramedContent {groupId:Buffer;epoch:bigint;sender:Sender;authenticatedData:Buffer;contentType:number;application?:Buffer;proposal?:Proposal;commit?:Commit}
export interface FramedContentAuthData {signature:Buffer;confirmationTag?:Buffer}
export interface PublicMessage {content:FramedContent;auth:FramedContentAuthData;membershipTag?:Buffer}
export interface GroupInfo {groupContext:GroupContext;extensions:Extension[];confirmationTag:Buffer;signer:number;signature:Buffer}
export interface GroupSecrets {joinerSecret:Buffer;pathSecret:Buffer|null;psks:PreSharedKeyID[]}
export interface EncryptedGroupSecrets {newMember:Buffer;encryptedGroupSecrets:HpkeCiphertext}
export interface Welcome {cipherSuite:number;secrets:EncryptedGroupSecrets[];encryptedGroupInfo:Buffer}
export interface MlsMessage {version:number;wireFormat:number;publicMessage?:PublicMessage;welcome?:Welcome;groupInfo?:GroupInfo;keyPackage?:KeyPackage;privateMessage?:Buffer}

const u16s=(w:TlsWriter,values:number[])=>w.vector(values,(v,n)=>v.u16(n));
const readU16s=(r:TlsReader)=>r.vector(v=>v.u16());

// ---- credentials, capabilities, extensions ----

export function writeCredential(w:TlsWriter,credential:Credential){
 w.u16(credential.type);
 if(credential.type===CredentialType.basic)w.opaque(credential.identity??Buffer.alloc(0));
 else if(credential.type===CredentialType.x509)w.vector(credential.certificates??[],(v,c)=>v.opaque(c));
 else throw new TlsError('unsupported credential type '+credential.type);
}
export function readCredential(r:TlsReader):Credential{
 const type=r.u16();
 if(type===CredentialType.basic)return {type,identity:r.opaque()};
 if(type===CredentialType.x509)return {type,certificates:r.vector(v=>v.opaque())};
 throw new TlsError('unsupported credential type '+type);
}
export const writeCapabilities=(w:TlsWriter,c:Capabilities)=>{u16s(w,c.versions);u16s(w,c.cipherSuites);u16s(w,c.extensions);u16s(w,c.proposals);u16s(w,c.credentials);};
export const readCapabilities=(r:TlsReader):Capabilities=>({versions:readU16s(r),cipherSuites:readU16s(r),extensions:readU16s(r),proposals:readU16s(r),credentials:readU16s(r)});
export const writeExtensions=(w:TlsWriter,extensions:Extension[])=>w.vector(extensions,(v,e)=>v.u16(e.type).opaque(e.data));
export const readExtensions=(r:TlsReader):Extension[]=>r.vector(v=>({type:v.u16(),data:v.opaque()}));
export const findExtension=(extensions:Extension[],type:number)=>extensions.find(e=>e.type===type);

// ---- leaf and parent nodes ----

function writeLeafNodeContent(w:TlsWriter,leaf:LeafNode){
 w.opaque(leaf.encryptionKey).opaque(leaf.signatureKey);
 writeCredential(w,leaf.credential);writeCapabilities(w,leaf.capabilities);
 w.u8(leaf.source);
 if(leaf.source===LeafNodeSource.keyPackage){if(!leaf.lifetime)throw new TlsError('lifetime missing');w.u64(leaf.lifetime.notBefore).u64(leaf.lifetime.notAfter);}
 else if(leaf.source===LeafNodeSource.commit)w.opaque(leaf.parentHash??Buffer.alloc(0));
 else if(leaf.source!==LeafNodeSource.update)throw new TlsError('invalid leaf node source');
 writeExtensions(w,leaf.extensions);
}
export const writeLeafNode=(w:TlsWriter,leaf:LeafNode)=>{writeLeafNodeContent(w,leaf);w.opaque(leaf.signature);};
export function readLeafNode(r:TlsReader):LeafNode{
 const encryptionKey=r.opaque(),signatureKey=r.opaque(),credential=readCredential(r),capabilities=readCapabilities(r),source=r.u8();
 const leaf:LeafNode={encryptionKey,signatureKey,credential,capabilities,source,extensions:[],signature:Buffer.alloc(0)};
 if(source===LeafNodeSource.keyPackage)leaf.lifetime={notBefore:r.u64(),notAfter:r.u64()};
 else if(source===LeafNodeSource.commit)leaf.parentHash=r.opaque();
 else if(source!==LeafNodeSource.update)throw new TlsError('invalid leaf node source');
 leaf.extensions=readExtensions(r);leaf.signature=r.opaque();
 return leaf;
}
/** LeafNodeTBS (§7.2): group id and leaf index are bound for update and commit leaves. */
export const leafNodeTbs=(leaf:LeafNode,groupId?:Buffer,leafIndex?:number)=>encode(w=>{
 writeLeafNodeContent(w,leaf);
 if(leaf.source!==LeafNodeSource.keyPackage){if(!groupId||leafIndex===undefined)throw new Error('leaf node needs group context');w.opaque(groupId).u32(leafIndex);}
});
export const writeParentNode=(w:TlsWriter,p:ParentNode)=>w.opaque(p.encryptionKey).opaque(p.parentHash).vector(p.unmergedLeaves,(v,n)=>v.u32(n));
export const readParentNode=(r:TlsReader):ParentNode=>({encryptionKey:r.opaque(),parentHash:r.opaque(),unmergedLeaves:r.vector(v=>v.u32())});
export function writeNode(w:TlsWriter,node:TreeNode){if(node.leaf){w.u8(1);writeLeafNode(w,node.leaf);}else{w.u8(2);writeParentNode(w,node.parent!);}}
export function readNode(r:TlsReader):TreeNode{const type=r.u8();if(type===1)return {leaf:readLeafNode(r)};if(type===2)return {parent:readParentNode(r)};throw new TlsError('invalid node type');}
/** ratchet_tree extension: optional<Node> ratchet_tree<V>. */
export const writeRatchetTree=(w:TlsWriter,nodes:(TreeNode|null)[])=>w.vector(nodes,(v,n)=>v.optional(n,writeNode));
export const readRatchetTree=(r:TlsReader)=>r.vector(v=>v.optional(readNode));

// ---- key packages, group context, external senders, PSKs ----

const writeKeyPackageContent=(w:TlsWriter,k:KeyPackage)=>{w.u16(k.version).u16(k.cipherSuite).opaque(k.initKey);writeLeafNode(w,k.leafNode);writeExtensions(w,k.extensions);};
export const writeKeyPackage=(w:TlsWriter,k:KeyPackage)=>{writeKeyPackageContent(w,k);w.opaque(k.signature);};
export const keyPackageTbs=(k:KeyPackage)=>encode(w=>writeKeyPackageContent(w,k));
export const readKeyPackage=(r:TlsReader):KeyPackage=>({version:r.u16(),cipherSuite:r.u16(),initKey:r.opaque(),leafNode:readLeafNode(r),extensions:readExtensions(r),signature:r.opaque()});
export const writeGroupContext=(w:TlsWriter,g:GroupContext)=>{w.u16(g.version).u16(g.cipherSuite).opaque(g.groupId).u64(g.epoch).opaque(g.treeHash).opaque(g.confirmedTranscriptHash);writeExtensions(w,g.extensions);};
export const readGroupContext=(r:TlsReader):GroupContext=>({version:r.u16(),cipherSuite:r.u16(),groupId:r.opaque(),epoch:r.u64(),treeHash:r.opaque(),confirmedTranscriptHash:r.opaque(),extensions:readExtensions(r)});
export const writeExternalSender=(w:TlsWriter,s:ExternalSender)=>{w.opaque(s.signatureKey);writeCredential(w,s.credential);};
export const readExternalSender=(r:TlsReader):ExternalSender=>({signatureKey:r.opaque(),credential:readCredential(r)});
export const writeExternalSenders=(w:TlsWriter,senders:ExternalSender[])=>w.vector(senders,writeExternalSender);
export const readExternalSenders=(r:TlsReader)=>r.vector(readExternalSender);
export function writePskId(w:TlsWriter,psk:PreSharedKeyID){
 w.u8(psk.type);
 if(psk.type===1)w.opaque(psk.pskId);else w.u8(psk.usage).opaque(psk.groupId).u64(psk.epoch);
 w.opaque(psk.nonce);
}
export function readPskId(r:TlsReader):PreSharedKeyID{
 const type=r.u8();
 if(type===1)return {type,pskId:r.opaque(),nonce:r.opaque()};
 if(type===2)return {type,usage:r.u8(),groupId:r.opaque(),epoch:r.u64(),nonce:r.opaque()};
 throw new TlsError('invalid psk type');
}

// ---- proposals and commits ----

export function writeProposal(w:TlsWriter,p:Proposal){
 w.u16(p.type);
 switch(p.type){
  case 1:writeKeyPackage(w,p.keyPackage);break;
  case 2:writeLeafNode(w,p.leafNode);break;
  case 3:w.u32(p.removed);break;
  case 4:writePskId(w,p.psk);break;
  case 5:w.opaque(p.groupId).u16(p.version).u16(p.cipherSuite);writeExtensions(w,p.extensions);break;
  case 6:w.opaque(p.kemOutput);break;
  case 7:writeExtensions(w,p.extensions);break;
 }
}
export function readProposal(r:TlsReader):Proposal{
 const type=r.u16();
 switch(type){
  case 1:return {type,keyPackage:readKeyPackage(r)};
  case 2:return {type,leafNode:readLeafNode(r)};
  case 3:return {type,removed:r.u32()};
  case 4:return {type,psk:readPskId(r)};
  case 5:return {type,groupId:r.opaque(),version:r.u16(),cipherSuite:r.u16(),extensions:readExtensions(r)};
  case 6:return {type,kemOutput:r.opaque()};
  case 7:return {type,extensions:readExtensions(r)};
 }
 throw new TlsError('unsupported proposal type '+type);
}
const writeHpke=(w:TlsWriter,c:HpkeCiphertext)=>w.opaque(c.kemOutput).opaque(c.ciphertext);
const readHpke=(r:TlsReader):HpkeCiphertext=>({kemOutput:r.opaque(),ciphertext:r.opaque()});
export const writeUpdatePath=(w:TlsWriter,path:UpdatePath)=>{writeLeafNode(w,path.leafNode);w.vector(path.nodes,(v,n)=>v.opaque(n.encryptionKey).vector(n.encryptedPathSecret,writeHpke));};
export const readUpdatePath=(r:TlsReader):UpdatePath=>({leafNode:readLeafNode(r),nodes:r.vector(v=>({encryptionKey:v.opaque(),encryptedPathSecret:v.vector(readHpke)}))});
export function writeCommit(w:TlsWriter,commit:Commit){
 w.vector(commit.proposals,(v,p)=>{if(p.proposal){v.u8(1);writeProposal(v,p.proposal);}else v.u8(2).opaque(p.ref!);});
 w.optional(commit.path,writeUpdatePath);
}
export function readCommit(r:TlsReader):Commit{
 const proposals=r.vector<ProposalOrRef>(v=>{const t=v.u8();if(t===1)return {proposal:readProposal(v)};if(t===2)return {ref:v.opaque()};throw new TlsError('invalid ProposalOrRef');});
 return {proposals,path:r.optional(readUpdatePath)};
}

// ---- framing ----

export function writeFramedContent(w:TlsWriter,c:FramedContent){
 w.opaque(c.groupId).u64(c.epoch).u8(c.sender.type);
 if(c.sender.type===SenderType.member||c.sender.type===SenderType.external)w.u32(c.sender.index);
 w.opaque(c.authenticatedData).u8(c.contentType);
 if(c.contentType===ContentType.application)w.opaque(c.application!);
 else if(c.contentType===ContentType.proposal)writeProposal(w,c.proposal!);
 else if(c.contentType===ContentType.commit)writeCommit(w,c.commit!);
 else throw new TlsError('invalid content type');
}
export function readFramedContent(r:TlsReader):FramedContent{
 const groupId=r.opaque(),epoch=r.u64(),senderType=r.u8();
 if(senderType<1||senderType>4)throw new TlsError('invalid sender type');
 const sender={type:senderType,index:senderType===SenderType.member||senderType===SenderType.external?r.u32():0};
 const authenticatedData=r.opaque(),contentType=r.u8();
 const content:FramedContent={groupId,epoch,sender,authenticatedData,contentType};
 if(contentType===ContentType.application)content.application=r.opaque();
 else if(contentType===ContentType.proposal)content.proposal=readProposal(r);
 else if(contentType===ContentType.commit)content.commit=readCommit(r);
 else throw new TlsError('invalid content type');
 return content;
}
export function writeAuthData(w:TlsWriter,contentType:number,auth:FramedContentAuthData){
 w.opaque(auth.signature);
 if(contentType===ContentType.commit)w.opaque(auth.confirmationTag??Buffer.alloc(0));
}
export const readAuthData=(r:TlsReader,contentType:number):FramedContentAuthData=>{const signature=r.opaque();return contentType===ContentType.commit?{signature,confirmationTag:r.opaque()}:{signature};};
/** FramedContentTBS (§6.1); the group context is included for member and new_member_commit senders. */
export const framedContentTbs=(wireFormat:number,content:FramedContent,groupContext:Buffer|null)=>encode(w=>{
 w.u16(mls10).u16(wireFormat);writeFramedContent(w,content);
 if(content.sender.type===SenderType.member||content.sender.type===SenderType.newMemberCommit){if(!groupContext)throw new Error('group context needed');w.raw(groupContext);}
});
/** AuthenticatedContent (§6.1), the input of ProposalRef. */
export const authenticatedContent=(wireFormat:number,content:FramedContent,auth:FramedContentAuthData)=>encode(w=>{w.u16(wireFormat);writeFramedContent(w,content);writeAuthData(w,content.contentType,auth);});
/** AuthenticatedContentTBM (§6.2), the input of the membership tag. */
export const authenticatedContentTbm=(content:FramedContent,auth:FramedContentAuthData,groupContext:Buffer)=>encode(w=>{w.raw(framedContentTbs(WireFormat.public,content,groupContext));writeAuthData(w,content.contentType,auth);});
export const confirmedTranscriptHashInput=(wireFormat:number,content:FramedContent,signature:Buffer)=>encode(w=>{w.u16(wireFormat);writeFramedContent(w,content);w.opaque(signature);});
export function writePublicMessage(w:TlsWriter,m:PublicMessage){
 writeFramedContent(w,m.content);writeAuthData(w,m.content.contentType,m.auth);
 if(m.content.sender.type===SenderType.member)w.opaque(m.membershipTag??Buffer.alloc(0));
}
export function readPublicMessage(r:TlsReader):PublicMessage{
 const content=readFramedContent(r),auth=readAuthData(r,content.contentType);
 return content.sender.type===SenderType.member?{content,auth,membershipTag:r.opaque()}:{content,auth};
}

// ---- welcome ----

const writeGroupInfoContent=(w:TlsWriter,g:GroupInfo)=>{writeGroupContext(w,g.groupContext);writeExtensions(w,g.extensions);w.opaque(g.confirmationTag).u32(g.signer);};
export const groupInfoTbs=(g:GroupInfo)=>encode(w=>writeGroupInfoContent(w,g));
export const writeGroupInfo=(w:TlsWriter,g:GroupInfo)=>{writeGroupInfoContent(w,g);w.opaque(g.signature);};
export const readGroupInfo=(r:TlsReader):GroupInfo=>({groupContext:readGroupContext(r),extensions:readExtensions(r),confirmationTag:r.opaque(),signer:r.u32(),signature:r.opaque()});
export const writeGroupSecrets=(w:TlsWriter,s:GroupSecrets)=>{w.opaque(s.joinerSecret).optional(s.pathSecret,(v,p)=>v.opaque(p)).vector(s.psks,writePskId);};
export const readGroupSecrets=(r:TlsReader):GroupSecrets=>({joinerSecret:r.opaque(),pathSecret:r.optional(v=>v.opaque()),psks:r.vector(readPskId)});
export const writeWelcome=(w:TlsWriter,m:Welcome)=>w.u16(m.cipherSuite).vector(m.secrets,(v,s)=>{v.opaque(s.newMember);writeHpke(v,s.encryptedGroupSecrets);}).opaque(m.encryptedGroupInfo);
export const readWelcome=(r:TlsReader):Welcome=>({cipherSuite:r.u16(),secrets:r.vector(v=>({newMember:v.opaque(),encryptedGroupSecrets:readHpke(v)})),encryptedGroupInfo:r.opaque()});

// ---- MLSMessage ----

export function writeMlsMessage(w:TlsWriter,m:MlsMessage){
 w.u16(m.version).u16(m.wireFormat);
 switch(m.wireFormat){
  case WireFormat.public:writePublicMessage(w,m.publicMessage!);break;
  case WireFormat.private:w.raw(m.privateMessage!);break;
  case WireFormat.welcome:writeWelcome(w,m.welcome!);break;
  case WireFormat.groupInfo:writeGroupInfo(w,m.groupInfo!);break;
  case WireFormat.keyPackage:writeKeyPackage(w,m.keyPackage!);break;
  default:throw new TlsError('invalid wire format');
 }
}
export function readMlsMessage(r:TlsReader):MlsMessage{
 const version=r.u16(),wireFormat=r.u16();
 if(version!==mls10)throw new TlsError('unsupported MLS version '+version);
 switch(wireFormat){
  case WireFormat.public:return {version,wireFormat,publicMessage:readPublicMessage(r)};
  case WireFormat.private:{const start=r.offset;r.opaque();r.u64();r.u8();r.opaque();r.opaque();r.opaque();return {version,wireFormat,privateMessage:Buffer.from(r.buffer.subarray(start,r.offset))};}
  case WireFormat.welcome:return {version,wireFormat,welcome:readWelcome(r)};
  case WireFormat.groupInfo:return {version,wireFormat,groupInfo:readGroupInfo(r)};
  case WireFormat.keyPackage:return {version,wireFormat,keyPackage:readKeyPackage(r)};
 }
 throw new TlsError('invalid wire format '+wireFormat);
}
export const encodeMlsMessage=(m:MlsMessage)=>encode(w=>writeMlsMessage(w,m));
export const decodeMlsMessage=(bytes:Uint8Array)=>decode(bytes,readMlsMessage);
export const encodeWith=<T>(write:(w:TlsWriter,value:T)=>void,value:T)=>encode(w=>write(w,value));

/** A credential as DAVE uses it: basic, the user's 64-bit snowflake big-endian (protocol.md "Validation"). */
export function userCredential(userId:string):Credential{const identity=Buffer.alloc(8);identity.writeBigUInt64BE(BigInt(userId));return {type:CredentialType.basic,identity};}
export function userIdOf(credential:Credential):string|null{
 if(credential.type!==CredentialType.basic||!credential.identity||credential.identity.length!==8)return null;
 return credential.identity.readBigUInt64BE().toString();
}
