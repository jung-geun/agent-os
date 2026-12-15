import {concat,deriveSecret,deriveTreeSecret,expandWithLabel,extract,hash,Nh,Nk,Nn} from './discord-dave-crypto.ts';
import {encode} from './discord-dave-tls.ts';
import {writePskId,type PreSharedKeyID} from './discord-dave-mls.ts';
import {left,right,root} from './discord-dave-tree.ts';

/*
 * RFC 9420 key schedule (§8, https://www.rfc-editor.org/rfc/rfc9420.html#section-8), PSK secret (§8.4), exporter (§8.5),
 * transcript hashes (§8.2), secret tree and hash ratchets (§9). The DAVE per-sender media key ratchet is this hash ratchet
 * started from an exported secret (https://github.com/discord/dave-protocol/blob/main/protocol.md#sender-key-derivation;
 * libdave cpp/src/mls_key_ratchet.cpp uses mlspp's HashRatchet).
 */

export interface EpochSecrets {
 joinerSecret:Buffer;welcomeSecret:Buffer;epochSecret:Buffer;
 senderDataSecret:Buffer;encryptionSecret:Buffer;exporterSecret:Buffer;externalSecret:Buffer;confirmationKey:Buffer;
 membershipKey:Buffer;resumptionPsk:Buffer;epochAuthenticator:Buffer;initSecret:Buffer;
}
const zero=()=>Buffer.alloc(Nh);

/** The secrets derived from an epoch secret (Table 4). */
export function epochSecretsFrom(epochSecret:Buffer,joinerSecret:Buffer,welcomeSecret:Buffer):EpochSecrets{
 return {joinerSecret,welcomeSecret,epochSecret,
  senderDataSecret:deriveSecret(epochSecret,'sender data'),encryptionSecret:deriveSecret(epochSecret,'encryption'),
  exporterSecret:deriveSecret(epochSecret,'exporter'),externalSecret:deriveSecret(epochSecret,'external'),
  confirmationKey:deriveSecret(epochSecret,'confirm'),membershipKey:deriveSecret(epochSecret,'membership'),
  resumptionPsk:deriveSecret(epochSecret,'resumption'),epochAuthenticator:deriveSecret(epochSecret,'authentication'),
  initSecret:deriveSecret(epochSecret,'init')};
}
/** joiner_secret → welcome_secret and the epoch secrets, for a joiner (§12.4.3.1) or after a commit. */
export function fromJoinerSecret(joinerSecret:Buffer,pskSecret:Buffer|null,groupContext:Buffer):EpochSecrets{
 const extracted=extract(joinerSecret,pskSecret??zero());
 return epochSecretsFrom(expandWithLabel(extracted,'epoch',groupContext,Nh),joinerSecret,deriveSecret(extracted,'welcome'));
}
export const joinerSecretOf=(initSecret:Buffer,commitSecret:Buffer|null,groupContext:Buffer)=>expandWithLabel(extract(initSecret,commitSecret??zero()),'joiner',groupContext,Nh);
/** One epoch step of Figure 22. */
export const keySchedule=(initSecret:Buffer,commitSecret:Buffer|null,pskSecret:Buffer|null,groupContext:Buffer)=>fromJoinerSecret(joinerSecretOf(initSecret,commitSecret,groupContext),pskSecret,groupContext);

/** psk_secret over the PSKs in order (§8.4); null (the zero vector) without PSKs. */
export function pskSecretOf(psks:readonly {id:PreSharedKeyID;secret:Buffer}[]):Buffer|null{
 if(!psks.length)return null;
 let secret=zero();
 psks.forEach((psk,index)=>{
  const extracted=extract(zero(),psk.secret);
  const input=expandWithLabel(extracted,'derived psk',encode(w=>{writePskId(w,psk.id);w.u16(index).u16(psks.length);}),Nh);
  secret=extract(input,secret);
 });
 return secret;
}

/** MLS-Exporter (§8.5). */
export const mlsExport=(exporterSecret:Buffer,label:string|Uint8Array,context:Uint8Array,length:number)=>expandWithLabel(deriveSecret(exporterSecret,label),'exported',hash(context),length);
export const welcomeKey=(welcomeSecret:Buffer)=>({key:expandWithLabel(welcomeSecret,'key',Buffer.alloc(0),Nk),nonce:expandWithLabel(welcomeSecret,'nonce',Buffer.alloc(0),Nn)});

// ---- §8.2 transcript hashes ----

export const confirmedTranscriptHash=(interimBefore:Buffer,confirmedInput:Buffer)=>hash(concat(interimBefore,confirmedInput));
export const interimTranscriptHash=(confirmed:Buffer,confirmationTag:Buffer)=>hash(concat(confirmed,encode(w=>w.opaque(confirmationTag))));

// ---- §9 secret tree ----

/** The hash ratchet of §9.1 (MLS sender ratchets; DAVE's per-sender media key ratchet). */
export class HashRatchet {
 private next:Buffer;private nextGeneration=0;
 private readonly cache=new Map<number,{key:Buffer;nonce:Buffer}>();
 constructor(secret:Buffer,readonly keyLength=Nk,readonly nonceLength=Nn){this.next=Buffer.from(secret);}
 /** The key and nonce of a generation; earlier generations stay cached until erased. Throws for an erased generation. */
 get(generation:number){
  const cached=this.cache.get(generation);
  if(cached)return cached;
  if(generation<this.nextGeneration)throw new Error('generation '+generation+' was erased');
  while(this.nextGeneration<=generation){
   const g=this.nextGeneration;
   this.cache.set(g,{key:deriveTreeSecret(this.next,'key',g,this.keyLength),nonce:deriveTreeSecret(this.next,'nonce',g,this.nonceLength)});
   this.next=deriveTreeSecret(this.next,'secret',g,Nh);
   this.nextGeneration++;
  }
  return this.cache.get(generation)!;
 }
 erase(generation:number){this.cache.delete(generation);}
}

/** The secret of a leaf in the secret tree rooted at encryption_secret. */
export function secretTreeLeaf(encryptionSecret:Buffer,leafCount:number,leafIndex:number):Buffer{
 let node=root(leafCount),secret=encryptionSecret;
 const target=2*leafIndex;
 while(node!==target){
  const goLeft=target<node;
  secret=expandWithLabel(secret,'tree',Buffer.from(goLeft?'left':'right'),Nh);
  node=goLeft?left(node):right(node);
 }
 return secret;
}
export const leafRatchets=(leafSecret:Buffer)=>({handshake:new HashRatchet(expandWithLabel(leafSecret,'handshake',Buffer.alloc(0),Nh)),application:new HashRatchet(expandWithLabel(leafSecret,'application',Buffer.alloc(0),Nh))});
/** Sender data key and nonce from a ciphertext sample (§6.3.2). */
export function senderDataKey(senderDataSecret:Buffer,ciphertext:Buffer){
 const sample=ciphertext.subarray(0,Nh);
 return {key:expandWithLabel(senderDataSecret,'key',sample,Nk),nonce:expandWithLabel(senderDataSecret,'nonce',sample,Nn)};
}
