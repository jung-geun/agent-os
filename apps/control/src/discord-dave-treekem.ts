import {constantEqual,decryptWithLabel,deriveKeyPair,deriveSecret,encryptWithLabel,generateKeyPair,random,signWithLabel,Nh,type KeyPair} from './discord-dave-crypto.ts';
import {LeafNodeSource,leafNodeTbs,type LeafNode,type UpdatePath} from './discord-dave-mls.ts';
import {inSubtree,type RatchetTree} from './discord-dave-tree.ts';

/*
 * TreeKEM (RFC 9420 §7.4–7.6, https://www.rfc-editor.org/rfc/rfc9420.html#section-7.4): creating an UpdatePath (fresh leaf key,
 * path secrets along the filtered direct path, parent hashes, encryption of each path secret to the copath resolution excluding
 * leaves added by the same commit) and processing one (merge, parent-hash check of the new leaf, decryption of the path secret
 * of the lowest node above us, derivation up to the root and check of every derived public key). The private part of the tree
 * is a map from node index to HPKE private key.
 */

export type PrivateKeys=Map<number,Buffer>;
export const nodeKeyPair=(pathSecret:Buffer):KeyPair=>deriveKeyPair(deriveSecret(pathSecret,'node'));
export const nextPathSecret=(pathSecret:Buffer)=>deriveSecret(pathSecret,'path');

export interface CreatedPath {path:UpdatePath;commitSecret:Buffer;pathSecrets:Map<number,Buffer>;privateKeys:PrivateKeys;leaf:LeafNode}

/**
 * Updates `tree` (already with the commit's proposals applied) along the sender's direct path. `leafTemplate` gives the new leaf's
 * fields (its encryption key, parent hash and signature are replaced); `context` builds the provisional GroupContext from the
 * updated tree. `exclude` are leaves added by this commit.
 */
export function createUpdatePath(input:{tree:RatchetTree;sender:number;leafTemplate:LeafNode;signaturePriv:Buffer;groupId:Buffer;context:(tree:RatchetTree)=>Buffer;exclude:ReadonlySet<number>;leafSecret?:Buffer}):CreatedPath{
 const {tree,sender}=input;
 const filtered=tree.filteredDirectPath(sender);
 const secrets:Buffer[]=[];
 let secret=input.leafSecret??random(Nh);
 for(let i=0;i<filtered.length;i++){secrets.push(secret);secret=nextPathSecret(secret);}
 const commitSecret=filtered.length?secret:nextPathSecret(secrets.at(-1)??secret);
 const pairs=secrets.map(nodeKeyPair);
 const parentHash=tree.mergePath(sender,pairs.map(p=>p.pub));
 const leafKey=generateKeyPair();
 const unsigned:LeafNode={...input.leafTemplate,encryptionKey:leafKey.pub,source:LeafNodeSource.commit,parentHash,signature:Buffer.alloc(0)};
 delete unsigned.lifetime;
 const leaf={...unsigned,signature:signWithLabel(input.signaturePriv,'LeafNodeTBS',leafNodeTbs(unsigned,input.groupId,sender))};
 tree.setLeaf(sender,leaf);
 const context=input.context(tree);
 const nodes=filtered.map(({copath},i)=>({
  encryptionKey:pairs[i]!.pub,
  encryptedPathSecret:tree.resolution(copath,input.exclude).map(target=>{
   const node=tree.nodes[target]!;
   return encryptWithLabel(node.leaf?.encryptionKey??node.parent!.encryptionKey,'UpdatePathNode',context,secrets[i]!);
  }),
 }));
 const privateKeys:PrivateKeys=new Map([[2*sender,leafKey.priv]]);
 const pathSecrets=new Map<number,Buffer>();
 filtered.forEach(({node},i)=>{privateKeys.set(node,pairs[i]!.priv);pathSecrets.set(node,secrets[i]!);});
 return {path:{leafNode:leaf,nodes},commitSecret,pathSecrets,privateKeys,leaf};
}

/**
 * Merges a received UpdatePath into `tree` (proposals already applied) and checks the leaf's parent hash; the caller validates
 * the leaf node itself. Returns false when the parent hash does not match or a public key repeats.
 */
export function mergeUpdatePath(tree:RatchetTree,sender:number,path:UpdatePath):boolean{
 const keys=new Set<string>();
 for(const node of tree.nodes)if(node)keys.add((node.leaf?.encryptionKey??node.parent!.encryptionKey).toString('hex'));
 for(const key of [path.leafNode.encryptionKey,...path.nodes.map(n=>n.encryptionKey)]){
  const id=key.toString('hex');
  if(keys.has(id))return false;
  keys.add(id);
 }
 if(path.leafNode.source!==LeafNodeSource.commit)return false;
 let expected:Buffer;
 try{expected=tree.mergePath(sender,path.nodes.map(n=>n.encryptionKey));}catch{return false;}
 if(!constantEqual(expected,path.leafNode.parentHash??Buffer.alloc(0)))return false;
 tree.setLeaf(sender,path.leafNode);
 return true;
}

/**
 * Decrypts the path secret meant for `me` from a merged UpdatePath and derives the rest of the path. Returns the commit secret,
 * the new private keys (node index → key) and path secrets, or null when nothing decrypts or a derived key does not match.
 */
export function decryptUpdatePath(input:{tree:RatchetTree;sender:number;me:number;path:UpdatePath;privateKeys:PrivateKeys;context:Buffer;exclude:ReadonlySet<number>;filtered:{node:number;copath:number}[]}):{commitSecret:Buffer;privateKeys:PrivateKeys;pathSecrets:Map<number,Buffer>}|null{
 const {tree,path,filtered}=input;
 const myNode=2*input.me;
 const index=filtered.findIndex(({copath})=>inSubtree(copath,myNode));
 if(index<0||path.nodes.length!==filtered.length)return null;
 const resolution=tree.resolution(filtered[index]!.copath,input.exclude);
 const position=resolution.findIndex(node=>input.privateKeys.has(node));
 const ciphertext=path.nodes[index]!.encryptedPathSecret[position];
 if(position<0||!ciphertext||path.nodes[index]!.encryptedPathSecret.length!==resolution.length)return null;
 let secret=decryptWithLabel(input.privateKeys.get(resolution[position]!)!,'UpdatePathNode',input.context,ciphertext.kemOutput,ciphertext.ciphertext);
 if(!secret)return null;
 const privateKeys:PrivateKeys=new Map(),pathSecrets=new Map<number,Buffer>();
 for(let i=index;i<filtered.length;i++){
  const pair=nodeKeyPair(secret);
  if(!constantEqual(pair.pub,path.nodes[i]!.encryptionKey))return null;
  privateKeys.set(filtered[i]!.node,pair.priv);pathSecrets.set(filtered[i]!.node,secret);
  secret=nextPathSecret(secret);
 }
 return {commitSecret:secret,privateKeys,pathSecrets};
}

/** Private keys for the nodes from `start` up to the root derived from a path secret (Welcome path_secret, §12.4.3.1). */
export function keysFromPathSecret(tree:RatchetTree,start:number,pathSecret:Buffer,ancestors:readonly number[]):PrivateKeys|null{
 const keys:PrivateKeys=new Map();
 let secret=pathSecret;
 for(const node of [start,...ancestors]){
  const parentNode=tree.nodes[node]?.parent;
  if(!parentNode)continue;
  const pair=nodeKeyPair(secret);
  if(!constantEqual(pair.pub,parentNode.encryptionKey))return null;
  keys.set(node,pair.priv);
  secret=nextPathSecret(secret);
 }
 return keys;
}
