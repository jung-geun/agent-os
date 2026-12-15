import {constantEqual,hash,verifyWithLabel} from './discord-dave-crypto.ts';
import {encode,TlsError} from './discord-dave-tls.ts';
import {LeafNodeSource,leafNodeTbs,writeLeafNode,writeParentNode,writeRatchetTree,type LeafNode,type ParentNode,type TreeNode} from './discord-dave-mls.ts';

/*
 * The ratchet tree of RFC 9420 (https://www.rfc-editor.org/rfc/rfc9420.html): array-based tree math (Appendix C), resolution and
 * filtered direct paths (§4.1), leaf node validation (§7.3), extending/truncating (§7.7), tree hashes (§7.8), parent hashes and
 * their verification (§7.9), and merging an UpdatePath (§7.5). Nodes are replaced, never mutated, so a copy of the array is a
 * cheap snapshot of the tree.
 */

// ---- Appendix C: array-based trees (node indices; leaf L is node 2L) ----

export function level(x:number){if((x&1)===0)return 0;let k=0;while(((x>>k)&1)===1)k++;return k;}
export const nodeWidth=(leaves:number)=>leaves===0?0:2*(leaves-1)+1;
function log2(x:number){if(x===0)return 0;let k=0;while((x>>k)>0)k++;return k-1;}
export const root=(leaves:number)=>(1<<log2(nodeWidth(leaves)))-1;
export function left(x:number){const k=level(x);if(k===0)throw new Error('leaf has no children');return x^(1<<(k-1));}
export function right(x:number){const k=level(x);if(k===0)throw new Error('leaf has no children');return x^(3<<(k-1));}
export function parent(x:number,leaves:number){
 if(x===root(leaves))throw new Error('root has no parent');
 const k=level(x),b=(x>>(k+1))&1;
 return (x|(1<<k))^(b<<(k+1));
}
export function sibling(x:number,leaves:number){const p=parent(x,leaves);return x<p?right(p):left(p);}
export function directPath(x:number,leaves:number){const path:number[]=[];const r=root(leaves);while(x!==r){x=parent(x,leaves);path.push(x);}return path;}
/** Whether node y is in the subtree rooted at x. */
export function inSubtree(x:number,y:number){const span=(1<<level(x))-1;return y>=x-span&&y<=x+span;}
/** The lowest common ancestor of two nodes. */
export function commonAncestor(x:number,y:number,leaves:number){let node=x;while(!inSubtree(node,y))node=parent(node,leaves);return node;}

const nodeType={leaf:1,parent:2};

export class RatchetTree {
 nodes:(TreeNode|null)[];
 constructor(nodes:(TreeNode|null)[]){
  // Extend to 2^(d+1)-1 entries with the fewest blanks (§12.4.3.3).
  let width=1;while(width<nodes.length)width=width*2+1;
  this.nodes=[...nodes];while(this.nodes.length<width)this.nodes.push(null);
 }
 /** The tree of a ratchet_tree extension: its last node must be non-blank. */
 static fromExtension(entries:(TreeNode|null)[]){
  if(!entries.length||entries.at(-1)===null)throw new TlsError('ratchet tree must end with a non-blank node');
  const tree=new RatchetTree(entries);
  tree.nodes.forEach((node,index)=>{if(node&&(index%2===0)!==!!node.leaf)throw new TlsError('node type does not match its position');});
  return tree;
 }
 clone(){return new RatchetTree(this.nodes);}
 get leafCount(){return (this.nodes.length+1)/2;}
 get rootIndex(){return root(this.leafCount);}
 leaf(index:number):LeafNode|null{return this.nodes[2*index]?.leaf??null;}
 parentNode(node:number):ParentNode|null{return this.nodes[node]?.parent??null;}
 setLeaf(index:number,leaf:LeafNode|null){this.nodes[2*index]=leaf?{leaf}:null;}
 /** The ratchet_tree extension contents, without trailing blanks. */
 encode(){let end=this.nodes.length;while(end>0&&this.nodes[end-1]===null)end--;return encode(w=>writeRatchetTree(w,this.nodes.slice(0,end)));}
 /** Leaf indices that hold a member. */
 members(){const out:number[]=[];for(let i=0;i<this.leafCount;i++)if(this.leaf(i))out.push(i);return out;}

 /** The resolution of a node (§4.1.1) as node indices; `exclude` leaves (by leaf index) are left out. */
 resolution(x:number,exclude?:ReadonlySet<number>):number[]{
  const node=this.nodes[x];
  if(node?.leaf)return exclude?.has(x/2)?[]:[x];
  if(node?.parent)return [x,...node.parent.unmergedLeaves.filter(l=>!exclude?.has(l)).map(l=>2*l)];
  if(level(x)===0)return [];
  return [...this.resolution(left(x),exclude),...this.resolution(right(x),exclude)];
 }
 /** The filtered direct path of a leaf (§4.1.2) with each node's copath child. */
 filteredDirectPath(leafIndex:number):{node:number;copath:number}[]{
  const out:{node:number;copath:number}[]=[];
  let child=2*leafIndex;
  for(const node of directPath(child,this.leafCount)){
   const copath=child<node?right(node):left(node);
   if(this.resolution(copath).length)out.push({node,copath});
   child=node;
  }
  return out;
 }

 // ---- §7.8 tree hashes ----

 /** The tree hash of node x; leaves in `blank` (leaf indices) count as blank and are removed from unmerged_leaves. */
 treeHash(x=this.rootIndex,blank?:ReadonlySet<number>):Buffer{
  if(level(x)===0){
   const leaf=blank?.has(x/2)?null:this.nodes[x]?.leaf??null;
   return hash(encode(w=>w.u8(nodeType.leaf).u32(x/2).optional(leaf,writeLeafNode)));
  }
  let node=this.nodes[x]?.parent??null;
  if(node&&blank?.size)node={...node,unmergedLeaves:node.unmergedLeaves.filter(l=>!blank.has(l))};
  const l=this.treeHash(left(x),blank),r=this.treeHash(right(x),blank);
  return hash(encode(w=>w.u8(nodeType.parent).optional(node,writeParentNode).opaque(l).opaque(r)));
 }

 // ---- §7.9 parent hashes ----

 /** The parent hash of parent node p with copath child s. */
 parentHash(p:number,s:number,parentHashOfP?:Buffer){
  const node=this.nodes[p]?.parent;
  if(!node)throw new Error('parent hash of a blank node');
  const original=this.treeHash(s,new Set(node.unmergedLeaves));
  return hash(encode(w=>w.opaque(node.encryptionKey).opaque(parentHashOfP??node.parentHash).opaque(original)));
 }
 private storedParentHash(x:number):Buffer|null{
  const node=this.nodes[x];
  if(node?.parent)return node.parent.parentHash;
  if(node?.leaf?.source===LeafNodeSource.commit)return node.leaf.parentHash??null;
  return null;
 }
 /** Every non-blank parent node is parent-hash valid: exactly one descendant chains to it (§7.9.2, "top down"). */
 verifyParentHashes():boolean{
  for(let p=1;p<this.nodes.length;p+=2){
   const node=this.nodes[p]?.parent;
   if(!node)continue;
   let found=0;
   for(const [c,s] of [[left(p),right(p)],[right(p),left(p)]] as const){
    const expected=this.parentHash(p,s);
    const resolution=this.resolution(c);
    for(const d of resolution){
     const stored=this.storedParentHash(d);
     if(!stored||!constantEqual(stored,expected))continue;
     const unmerged=new Set(node.unmergedLeaves.map(l=>2*l).filter(n=>inSubtree(c,n)));
     const rest=resolution.filter(n=>n!==d);
     if(rest.length===unmerged.size&&rest.every(n=>unmerged.has(n)))found++;
    }
   }
   if(found!==1)return false;
  }
  return true;
 }
 /** Unmerged leaves are non-blank descendants listed on every non-blank node between them and the parent (§12.4.3.1). */
 verifyUnmergedLeaves():boolean{
  for(let p=1;p<this.nodes.length;p+=2){
   const node=this.nodes[p]?.parent;
   if(!node)continue;
   for(const leafIndex of node.unmergedLeaves){
    const x=2*leafIndex;
    if(x>=this.nodes.length||!inSubtree(p,x)||!this.leaf(leafIndex))return false;
    for(const between of directPath(x,this.leafCount)){
     if(between===p)break;
     const mid=this.nodes[between]?.parent;
     if(mid&&!mid.unmergedLeaves.includes(leafIndex))return false;
    }
   }
  }
  return true;
 }
 /** HPKE and signature keys are unique among the nodes (§7.3, §12.4.3.1). */
 verifyUniqueKeys():boolean{
  const encryption=new Set<string>(),signature=new Set<string>();
  for(const node of this.nodes){
   if(!node)continue;
   const key=(node.leaf?.encryptionKey??node.parent!.encryptionKey).toString('hex');
   if(encryption.has(key))return false;encryption.add(key);
   if(node.leaf){const sig=node.leaf.signatureKey.toString('hex');if(signature.has(sig))return false;signature.add(sig);}
  }
  return true;
 }

 // ---- §7.7 / §12.1 membership changes ----

 /** Blanks every node on a leaf's direct path. */
 blankPath(leafIndex:number){for(const node of directPath(2*leafIndex,this.leafCount))this.nodes[node]=null;}
 /** Adds a leaf in the leftmost blank slot (extending the tree when full) and marks it unmerged above; returns its index. */
 addLeaf(leaf:LeafNode):number{
  let index=0;
  while(index<this.leafCount&&this.nodes[2*index])index++;
  if(index>=this.leafCount){const width=this.nodes.length*2+1;while(this.nodes.length<width)this.nodes.push(null);}
  this.nodes[2*index]={leaf};
  for(const node of directPath(2*index,this.leafCount)){
   const p=this.nodes[node]?.parent;
   if(p)this.nodes[node]={parent:{...p,unmergedLeaves:[...p.unmergedLeaves,index]}};
  }
  return index;
 }
 removeLeaf(index:number){
  if(!this.leaf(index))throw new Error('removing a blank leaf');
  this.nodes[2*index]=null;this.blankPath(index);
  this.truncate();
 }
 /** Drops the right half of the tree while it holds no leaf (§7.7). */
 truncate(){
  while(this.leafCount>1){
   const half=this.leafCount/2;
   let used=false;for(let i=half;i<this.leafCount;i++)if(this.leaf(i)){used=true;break;}
   if(used)break;
   this.nodes=this.nodes.slice(0,this.nodes.length>>1);
  }
 }
 /** Replaces a leaf (Update proposal): the leaf is set and its direct path blanked. */
 updateLeaf(index:number,leaf:LeafNode){this.nodes[2*index]={leaf};this.blankPath(index);}

 /**
  * Merges an UpdatePath (§7.5): blanks the sender's direct path, sets the filtered direct path to `publicKeys` with empty
  * unmerged leaves, computes the parent hashes root to leaf and returns the parent hash the sender's leaf must carry.
  * The leaf itself is set by the caller after checking it.
  */
 mergePath(sender:number,publicKeys:readonly Buffer[]):Buffer{
  const path=this.filteredDirectPath(sender);
  if(path.length!==publicKeys.length)throw new Error('UpdatePath length does not match the filtered direct path');
  this.blankPath(sender);
  path.forEach(({node},i)=>{this.nodes[node]={parent:{encryptionKey:publicKeys[i]!,parentHash:Buffer.alloc(0),unmergedLeaves:[]}};});
  let above=Buffer.alloc(0);
  for(let i=path.length-1;i>=0;i--){
   const {node,copath}=path[i]!;
   this.nodes[node]={parent:{...this.nodes[node]!.parent!,parentHash:above}};
   above=this.parentHash(node,copath);
  }
  return above;
 }

 /** Leaf node checks of §7.3 that do not depend on time: signature, capabilities cover its credential and extensions. */
 verifyLeaf(leaf:LeafNode,groupId:Buffer,leafIndex:number):boolean{
  if(!verifyWithLabel(leaf.signatureKey,'LeafNodeTBS',leafNodeTbs(leaf,groupId,leafIndex),leaf.signature))return false;
  if(!leaf.capabilities.credentials.includes(leaf.credential.type))return false;
  const defaults=[1,2,3,4,5];
  if(!leaf.extensions.every(e=>defaults.includes(e.type)||leaf.capabilities.extensions.includes(e.type)))return false;
  return true;
 }
}
