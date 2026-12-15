import {readFileSync} from 'node:fs';
import {describe,expect,it} from 'vitest';
import {constantEqual,deriveKeyPair,deriveSecret,expandWithLabel,mac,publicKeyOf,verifyWithLabel,Nh} from '../../apps/control/src/discord-dave-crypto.ts';
import {confirmedTranscriptHash,epochSecretsFrom,interimTranscriptHash,keySchedule,leafRatchets,mlsExport,pskSecretOf,secretTreeLeaf,senderDataKey} from '../../apps/control/src/discord-dave-keyschedule.ts';
import * as M from '../../apps/control/src/discord-dave-mls.ts';
import {decode,encode} from '../../apps/control/src/discord-dave-tls.ts';
import {left,parent,RatchetTree,right,root,sibling,nodeWidth} from '../../apps/control/src/discord-dave-tree.ts';
import {createUpdatePath,decryptUpdatePath,mergeUpdatePath,nodeKeyPair,type PrivateKeys} from '../../apps/control/src/discord-dave-treekem.ts';

/*
 * MLS interop test vectors, cipher suite 2 entries only, from https://github.com/mlswg/mls-implementations/tree/main/test-vectors
 * (format: test-vectors.md in the same repository). Kept in tests/fixtures/dave: tree-math (n_leaves ≤ 64), crypto-basics (other
 * file), key-schedule, transcript-hashes, psk_secret, secret-tree (2 of 3), message-protection (public parts), tree-validation
 * (11 of 14), treekem (3 of 11), welcome, messages (1 of 300, structure round trips).
 */
const fixture=(name:string)=>JSON.parse(readFileSync(new URL('../fixtures/dave/'+name,import.meta.url),'utf8'));
const hex=(value:string)=>Buffer.from(value,'hex');
const h=(value:Buffer)=>value.toString('hex');
const context=(groupId:Buffer,epoch:bigint,treeHash:Buffer,confirmed:Buffer):M.GroupContext=>({version:1,cipherSuite:2,groupId,epoch,treeHash,confirmedTranscriptHash:confirmed,extensions:[]});

describe('tree-math',()=>{
 it('root, left, right, parent and sibling for every node of trees with 1–64 leaves',()=>{
  for(const v of fixture('mls-tree-math.json')){
   expect(nodeWidth(v.n_leaves)).toBe(v.n_nodes);
   expect(root(v.n_leaves)).toBe(v.root);
   for(let x=0;x<v.n_nodes;x++){
    expect(x%2===0?null:left(x)).toBe(v.left[x]);
    expect(x%2===0?null:right(x)).toBe(v.right[x]);
    expect(x===v.root?null:parent(x,v.n_leaves)).toBe(v.parent[x]);
    expect(x===v.root?null:sibling(x,v.n_leaves)).toBe(v.sibling[x]);
   }
  }
 });
});

describe('key-schedule (suite 2)',()=>{
 it('derives every epoch secret, the exporter and external key from init/commit/psk secrets and the group context',()=>{
  const [v]=fixture('mls-key-schedule.json');
  let init:Buffer=hex(v.initial_init_secret);
  v.epochs.forEach((e:any,epoch:number)=>{
   const gc=encode(w=>M.writeGroupContext(w,context(hex(v.group_id),BigInt(epoch),hex(e.tree_hash),hex(e.confirmed_transcript_hash))));
   expect(h(gc)).toBe(e.group_context);
   const s=keySchedule(init,hex(e.commit_secret),hex(e.psk_secret),gc);
   expect(h(s.joinerSecret)).toBe(e.joiner_secret);
   expect(h(s.welcomeSecret)).toBe(e.welcome_secret);
   expect(h(s.initSecret)).toBe(e.init_secret);
   expect(h(s.senderDataSecret)).toBe(e.sender_data_secret);
   expect(h(s.encryptionSecret)).toBe(e.encryption_secret);
   expect(h(s.exporterSecret)).toBe(e.exporter_secret);
   expect(h(s.epochAuthenticator)).toBe(e.epoch_authenticator);
   expect(h(s.externalSecret)).toBe(e.external_secret);
   expect(h(s.confirmationKey)).toBe(e.confirmation_key);
   expect(h(s.membershipKey)).toBe(e.membership_key);
   expect(h(s.resumptionPsk)).toBe(e.resumption_psk);
   expect(h(deriveKeyPair(s.externalSecret).pub)).toBe(e.external_pub);
   // exporter.label is a string (test-vectors.md), here a string of hex digits.
   expect(h(mlsExport(s.exporterSecret,e.exporter.label,hex(e.exporter.context),e.exporter.length))).toBe(e.exporter.secret);
   init=s.initSecret;
  });
  expect(v.epochs.length).toBeGreaterThan(1);
 });
 it('psk_secret for 0–10 external PSKs',()=>{
  for(const v of fixture('mls-psk-secret.json')){
   const secret=pskSecretOf(v.psks.map((p:any)=>({id:{type:1,pskId:hex(p.psk_id),nonce:hex(p.psk_nonce)},secret:hex(p.psk)})));
   expect(h(secret??Buffer.alloc(Nh))).toBe(v.psk_secret);
  }
 });
});

describe('transcript-hashes (suite 2)',()=>{
 it('confirmed and interim transcript hashes and the confirmation tag',()=>{
  const [v]=fixture('mls-transcript-hashes.json');
  const ac=decode(hex(v.authenticated_content),r=>{const wireFormat=r.u16(),content=M.readFramedContent(r);return {wireFormat,content,auth:M.readAuthData(r,content.contentType)};});
  const confirmed=confirmedTranscriptHash(hex(v.interim_transcript_hash_before),M.confirmedTranscriptHashInput(ac.wireFormat,ac.content,ac.auth.signature));
  expect(h(confirmed)).toBe(v.confirmed_transcript_hash_after);
  expect(constantEqual(mac(hex(v.confirmation_key),confirmed),ac.auth.confirmationTag!)).toBe(true);
  expect(h(interimTranscriptHash(confirmed,ac.auth.confirmationTag!))).toBe(v.interim_transcript_hash_after);
 });
});

describe('secret-tree (suite 2): the hash ratchet DAVE uses for media keys',()=>{
 it('sender data keys and handshake/application keys and nonces per leaf and generation',()=>{
  for(const v of fixture('mls-secret-tree.json')){
   const sd=senderDataKey(hex(v.sender_data.sender_data_secret),hex(v.sender_data.ciphertext));
   expect(h(sd.key)).toBe(v.sender_data.key);
   expect(h(sd.nonce)).toBe(v.sender_data.nonce);
   v.leaves.forEach((generations:any[],leaf:number)=>{
    const ratchets=leafRatchets(secretTreeLeaf(hex(v.encryption_secret),v.leaves.length,leaf));
    for(const g of generations){
     expect(h(ratchets.application.get(g.generation).key)).toBe(g.application_key);
     expect(h(ratchets.application.get(g.generation).nonce)).toBe(g.application_nonce);
     expect(h(ratchets.handshake.get(g.generation).key)).toBe(g.handshake_key);
     expect(h(ratchets.handshake.get(g.generation).nonce)).toBe(g.handshake_nonce);
    }
   });
  }
 });
});

describe('message-protection (suite 2, PublicMessage parts)',()=>{
 it('verifies the signature and membership tag of the proposal and commit PublicMessages',()=>{
  const [v]=fixture('mls-message-protection.json');
  const gc=encode(w=>M.writeGroupContext(w,context(hex(v.group_id),BigInt(v.epoch),hex(v.tree_hash),hex(v.confirmed_transcript_hash))));
  expect(h(publicKeyOf(hex(v.signature_priv)))).toBe(v.signature_pub);
  for(const [field,raw] of [['proposal_pub',v.proposal],['commit_pub',v.commit]] as const){
   const message=M.decodeMlsMessage(hex(v[field])).publicMessage!;
   const {content,auth}=message;
   expect(verifyWithLabel(hex(v.signature_pub),'FramedContentTBS',M.framedContentTbs(M.WireFormat.public,content,gc),auth.signature)).toBe(true);
   expect(h(mac(hex(v.membership_key),M.authenticatedContentTbm(content,auth,gc)))).toBe(h(message.membershipTag!));
   const body=content.proposal?encode(w=>M.writeProposal(w,content.proposal!)):encode(w=>M.writeCommit(w,content.commit!));
   expect(h(body)).toBe(raw);
   expect(h(M.encodeMlsMessage(M.decodeMlsMessage(hex(v[field]))))).toBe(v[field]);
  }
 });
});

describe('tree-validation (suite 2)',()=>{
 it('tree hashes and resolutions of every node, valid parent hashes, leaf signatures and unmerged leaves',()=>{
  const vectors=fixture('mls-tree-validation.json');
  expect(vectors.length).toBeGreaterThan(5);
  for(const v of vectors){
   const tree=RatchetTree.fromExtension(decode(hex(v.tree),M.readRatchetTree));
   expect(h(tree.encode())).toBe(v.tree);
   v.tree_hashes.forEach((expected:string,x:number)=>expect(h(tree.treeHash(x))).toBe(expected));
   v.resolutions.forEach((expected:number[],x:number)=>expect(tree.resolution(x)).toEqual(expected));
   expect(tree.verifyParentHashes()).toBe(true);
   expect(tree.verifyUnmergedLeaves()).toBe(true);
   expect(tree.verifyUniqueKeys()).toBe(true);
   for(const index of tree.members())expect(tree.verifyLeaf(tree.leaf(index)!,hex(v.group_id),index)).toBe(true);
  }
 });
});

describe('treekem (suite 2)',()=>{
 const vectors=fixture('mls-treekem.json');
 it('decrypts every UpdatePath for every member, matches commit secrets and tree hashes, and new UpdatePaths decrypt',()=>{
  expect(vectors.length).toBeGreaterThan(1);
  for(const v of vectors){
   const base=RatchetTree.fromExtension(decode(hex(v.ratchet_tree),M.readRatchetTree));
   const groupId=hex(v.group_id),confirmed=hex(v.confirmed_transcript_hash),epoch=BigInt(v.epoch);
   const ctx=(tree:RatchetTree)=>encode(w=>M.writeGroupContext(w,context(groupId,epoch,tree.treeHash(),confirmed)));
   const privates=new Map<number,{keys:PrivateKeys;signature:Buffer}>();
   for(const leaf of v.leaves_private){
    const keys:PrivateKeys=new Map([[2*leaf.index,hex(leaf.encryption_priv)]]);
    expect(h(publicKeyOf(hex(leaf.encryption_priv)))).toBe(h(base.leaf(leaf.index)!.encryptionKey));
    for(const p of leaf.path_secrets){
     const pair=nodeKeyPair(hex(p.path_secret));
     expect(h(pair.pub)).toBe(h(base.parentNode(p.node)!.encryptionKey));
     keys.set(p.node,pair.priv);
    }
    privates.set(leaf.index,{keys,signature:hex(leaf.signature_priv)});
   }
   for(const u of v.update_paths){
    const path=decode(hex(u.update_path),M.readUpdatePath);
    const tree=base.clone();
    const filtered=tree.filteredDirectPath(u.sender);
    expect(mergeUpdatePath(tree,u.sender,path)).toBe(true);
    expect(tree.verifyLeaf(path.leafNode,groupId,u.sender)).toBe(true);
    expect(h(tree.treeHash())).toBe(u.tree_hash_after);
    for(const [index,mine] of privates){
     if(index===u.sender)continue;
     const out=decryptUpdatePath({tree,sender:u.sender,me:index,path,privateKeys:mine.keys,context:ctx(tree),exclude:new Set(),filtered});
     expect(out,'leaf '+index).not.toBeNull();
     expect(h(out!.commitSecret)).toBe(u.commit_secret);
     const first=[...out!.pathSecrets.values()][0]!;
     expect(h(first)).toBe(u.path_secrets[index]);
    }
    // A fresh UpdatePath from the same sender decrypts for everyone else to the same commit secret.
    const fresh=base.clone();
    const freshFiltered=fresh.filteredDirectPath(u.sender);
    const created=createUpdatePath({tree:fresh,sender:u.sender,leafTemplate:base.leaf(u.sender)!,signaturePriv:privates.get(u.sender)!.signature,groupId,context:ctx,exclude:new Set()});
    expect(fresh.verifyLeaf(created.leaf,groupId,u.sender)).toBe(true);
    expect(fresh.verifyParentHashes()).toBe(true);
    // Receivers merge the created path into their own copy.
    const receiver=base.clone();
    expect(mergeUpdatePath(receiver,u.sender,decode(encode(w=>M.writeUpdatePath(w,created.path)),M.readUpdatePath))).toBe(true);
    expect(h(receiver.treeHash())).toBe(h(fresh.treeHash()));
    for(const [index,mine] of privates){
     if(index===u.sender)continue;
     const out=decryptUpdatePath({tree:receiver,sender:u.sender,me:index,path:created.path,privateKeys:mine.keys,context:ctx(receiver),exclude:new Set(),filtered:freshFiltered});
     expect(out&&h(out.commitSecret)).toBe(h(created.commitSecret));
    }
   }
  }
 });
});

describe('messages: structures decode and re-encode byte for byte',()=>{
 it('MLSMessage (welcome, group info, key package, public messages), ratchet tree, group secrets, proposals, commit',()=>{
  const [v]=fixture('mls-messages.json');
  const same=(field:string,read:(r:any)=>any,write:(w:any,value:any)=>void)=>expect(h(encode(w=>write(w,decode(hex(v[field]),read)))),field).toBe(v[field]);
  for(const field of ['mls_welcome','mls_group_info','mls_key_package','public_message_application','public_message_proposal','public_message_commit','private_message'])same(field,M.readMlsMessage,M.writeMlsMessage);
  same('ratchet_tree',M.readRatchetTree,M.writeRatchetTree);
  same('group_secrets',M.readGroupSecrets,M.writeGroupSecrets);
  same('add_proposal',M.readKeyPackage,M.writeKeyPackage);
  same('update_proposal',M.readLeafNode,M.writeLeafNode);
  same('remove_proposal',r=>r.u32(),(w,n)=>w.u32(n));
  same('pre_shared_key_proposal',M.readPskId,M.writePskId);
  same('re_init_proposal',r=>({groupId:r.opaque(),version:r.u16(),cipherSuite:r.u16(),extensions:M.readExtensions(r)}),(w,p)=>{w.opaque(p.groupId).u16(p.version).u16(p.cipherSuite);M.writeExtensions(w,p.extensions);});
  same('external_init_proposal',r=>r.opaque(),(w,b)=>w.opaque(b));
  same('group_context_extensions_proposal',M.readExtensions,M.writeExtensions);
  same('commit',M.readCommit,M.writeCommit);
 });
});

describe('welcome (suite 2)',()=>{
 it('decrypts the group secrets with the init key, then the GroupInfo, and verifies its signature',async()=>{
  const {joinWelcomeSecrets}=await import('../../apps/control/src/discord-dave-group.ts');
  const [v]=fixture('mls-welcome.json');
  const keyPackage=M.decodeMlsMessage(hex(v.key_package)).keyPackage!;
  const welcome=M.decodeMlsMessage(hex(v.welcome)).welcome!;
  const opened=joinWelcomeSecrets(welcome,keyPackage,hex(v.init_priv),[]);
  expect(opened).not.toBeNull();
  expect(verifyWithLabel(hex(v.signer_pub),'GroupInfoTBS',M.groupInfoTbs(opened!.groupInfo),opened!.groupInfo.signature)).toBe(true);
  // The confirmation tag of the GroupInfo checks against the derived confirmation key.
  const gc=encode(w=>M.writeGroupContext(w,opened!.groupInfo.groupContext));
  const s=epochSecretsFrom(expandWithLabel(opened!.welcomeExtract,'epoch',gc,Nh),opened!.secrets.joinerSecret,deriveSecret(opened!.welcomeExtract,'welcome'));
  expect(h(mac(s.confirmationKey,opened!.groupInfo.groupContext.confirmedTranscriptHash))).toBe(h(opened!.groupInfo.confirmationTag));
 });
});
