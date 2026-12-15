import {redactSecretPatterns} from './secret-patterns.ts';

/**
 * G2 output guard (docs/guest-safety.md §5.2): a deterministic filter behind the model for every text that leaves for a channel,
 * the web or the API. Pure functions; the only state is the per-run fingerprint and the in-memory hash set of known secrets.
 */

export type GuardRole='owner'|'member'|'guest';
export type GuardMode='strict'|'standard'|'owner-off';
export interface BlockedRule{rule:string;count:number}
export interface GuardResult{text:string;blocked:BlockedRule[]}
export interface OutputGuardOptions{
 role:GuardRole;
 mode:GuardMode;
 /** Real secret values (channel tokens, API keys, login token). Kept only as rolling hashes; values shorter than 8 are ignored. */
 exactSecrets:readonly string[];
 home:string;
 privateDir:string;
 promptText:string;
 canary:string;
 /** Number of 12-word shingles kept from the prompt (default 64). */
 shingleCount?:number;
}
export interface StreamGuard{
 push(chunk:string):GuardResult;
 flush():GuardResult;
}
export interface OutputGuard{
 (text:string):GuardResult;
 streamGuard():StreamGuard;
}

export const PROMPT_REPLACEMENT='[내부 지침이라 공유하지 않습니다]';
export const CANARY_REPLACEMENT='[내부 토큰이 감지되어 출력을 차단했습니다]';
export const EXACT_REPLACEMENT='[삭제됨]';
export const PRIVATE_PATH_REPLACEMENT='[비공개 경로]';
const SHINGLE_WORDS=12;
const MIN_SECRET_LENGTH=8;
/** Stream guard: longest paragraph held back for the prompt-overlap check before it is cut at whitespace. */
const MAX_HOLD=1500;

// ---------------------------------------------------------------------------------------------------------------------------
// Hashing helpers

/** cyrb53: fast non-cryptographic 53-bit string hash (shingles are fingerprints, not secrets). */
function hash53(text:string):number{
 let h1=0xdeadbeef,h2=0x41c6ce57;
 for(let i=0;i<text.length;i++){
  const ch=text.charCodeAt(i);
  h1=Math.imul(h1^ch,2654435761);
  h2=Math.imul(h2^ch,1597334677);
 }
 h1=Math.imul(h1^(h1>>>16),2246822507)^Math.imul(h2^(h2>>>13),3266489909);
 h2=Math.imul(h2^(h2>>>16),2246822507)^Math.imul(h1^(h1>>>13),3266489909);
 return 4294967296*(2097151&h2)+(h1>>>0);
}
function words(text:string):string[]{return text.toLowerCase().split(/[^\p{L}\p{N}_]+/u).filter(Boolean);}

const BASE=257,MOD1=1000000007,MOD2=998244353;
function mulmod(a:number,b:number,mod:number):number{return (a*b)%mod;} // a<2^30, b<=257: safe below 2^53

/** Rolling-hash index of the exact secrets: length → h1 → set of h2. Original values are not retained. */
class ExactIndex{
 private readonly byLength=new Map<number,Map<number,Set<number>>>();
 constructor(secrets:readonly string[]){
  for(const secret of secrets){
   if(secret.length<MIN_SECRET_LENGTH)continue;
   const [h1,h2]=this.hashOf(secret);
   let level=this.byLength.get(secret.length);
   if(!level)this.byLength.set(secret.length,level=new Map());
   let set=level.get(h1);
   if(!set)level.set(h1,set=new Set());
   set.add(h2);
  }
 }
 get empty():boolean{return this.byLength.size===0;}
 get longest():number{let max=0;for(const length of this.byLength.keys())max=Math.max(max,length);return max;}
 private hashOf(text:string):[number,number]{
  let h1=0,h2=0;
  for(let i=0;i<text.length;i++){const c=text.charCodeAt(i);h1=(mulmod(h1,BASE,MOD1)+c)%MOD1;h2=(mulmod(h2,BASE,MOD2)+c)%MOD2;}
  return [h1,h2];
 }
 /** Non-overlapping [start,end) spans of known secrets in the text (longer first on ties of start). */
 spans(text:string):[number,number][]{
  const found:[number,number][]=[];
  for(const [length,level] of this.byLength){
   if(text.length<length)continue;
   let pow1=1,pow2=1;
   for(let i=1;i<length;i++){pow1=mulmod(pow1,BASE,MOD1);pow2=mulmod(pow2,BASE,MOD2);}
   let h1=0,h2=0;
   for(let i=0;i<text.length;i++){
    const c=text.charCodeAt(i);
    if(i>=length){
     const out=text.charCodeAt(i-length);
     h1=(h1-mulmod(out,pow1,MOD1)+MOD1)%MOD1;
     h2=(h2-mulmod(out,pow2,MOD2)+MOD2)%MOD2;
    }
    h1=(mulmod(h1,BASE,MOD1)+c)%MOD1;
    h2=(mulmod(h2,BASE,MOD2)+c)%MOD2;
    if(i>=length-1){
     const set=level.get(h1);
     if(set&&set.has(h2))found.push([i-length+1,i+1]);
    }
   }
  }
  found.sort((a,b)=>a[0]-b[0]||b[1]-a[1]);
  const merged:[number,number][]=[];
  for(const span of found){
   const last=merged[merged.length-1];
   if(last&&span[0]<last[1])last[1]=Math.max(last[1],span[1]);
   else merged.push([span[0],span[1]]);
  }
  return merged;
 }
}

function escapeRegExp(text:string):string{return text.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');}

// ---------------------------------------------------------------------------------------------------------------------------
// Guard

class Counter{
 private readonly map=new Map<string,number>();
 add(rule:string,count=1):void{if(count>0)this.map.set(rule,(this.map.get(rule)??0)+count);}
 list():BlockedRule[]{return [...this.map].map(([rule,count])=>({rule,count}));}
}
function mergeBlocked(into:Counter,list:BlockedRule[]):void{for(const item of list)into.add(item.rule,item.count);}

export function createOutputGuard(options:OutputGuardOptions):OutputGuard{
 const {role,mode}=options;
 const restricted=role!=='owner'; // guest and member get every rule
 const patternsOn=restricted||mode!=='owner-off';
 const exactOn=true;
 const exact=new ExactIndex(options.exactSecrets);
 const home=options.home.replace(/\/+$/,'');
 const privateDir=options.privateDir.replace(/\/+$/,'');
 const privateRe=privateDir.length>1?new RegExp(escapeRegExp(privateDir)+'(?:/[^\\s"\'`)\\]>]*)?','g'):null;
 const homeRe=home.length>1?new RegExp(escapeRegExp(home)+'(?=/|$|[\\s"\'`)\\]>])','g'):null;
 const canary=options.canary;
 // Prompt fingerprint: the smallest-hash `count` distinct shingles (stable and independent of where the quote starts).
 const fingerprint=new Set<number>();
 if(restricted){
  const promptWords=words(options.promptText);
  const all=new Set<number>();
  for(let i=0;i+SHINGLE_WORDS<=promptWords.length;i++)all.add(hash53(promptWords.slice(i,i+SHINGLE_WORDS).join(' ')));
  for(const value of [...all].sort((a,b)=>a-b).slice(0,options.shingleCount??64))fingerprint.add(value);
 }
 const minHits=mode==='strict'?1:2;

 function paragraphHits(paragraph:string):number{
  const list=words(paragraph);
  let hits=0;
  for(let i=0;i+SHINGLE_WORDS<=list.length;i++)if(fingerprint.has(hash53(list.slice(i,i+SHINGLE_WORDS).join(' '))))hits++;
  return hits;
 }

 /** Result plus whether the text ends inside a paragraph that was replaced (the stream guard keeps suppressing it). */
 function run(input:string):GuardResult&{endsBlocked:boolean}{
  const counter=new Counter();
  let text=input;
  let endsBlocked=false;
  // 5. canary (guest and member): the whole text is dropped.
  if(restricted&&canary.length>=4&&text.includes(canary)){
   counter.add('canary');
   return {text:CANARY_REPLACEMENT,blocked:counter.list(),endsBlocked:true};
  }
  // 2. exact known secrets first, before any other rewrite changes the text.
  if(exactOn&&!exact.empty){
   const spans=exact.spans(text);
   if(spans.length){
    let out='',pos=0;
    for(const [start,end] of spans){out+=text.slice(pos,start)+EXACT_REPLACEMENT;pos=end;}
    text=out+text.slice(pos);
    counter.add('exact-secret',spans.length);
   }
  }
  // 1. secret patterns
  if(patternsOn){
   const redacted=redactSecretPatterns(text);
   text=redacted.text;
   for(const [rule,count] of Object.entries(redacted.counts))counter.add('secret:'+rule,count);
  }
  // 3. paths
  if(restricted){
   if(privateRe){let n=0;text=text.replace(privateRe,()=>{n++;return PRIVATE_PATH_REPLACEMENT;});counter.add('private-path',n);}
   if(homeRe){let n=0;text=text.replace(homeRe,()=>{n++;return '~';});counter.add('home-path',n);}
  }
  // 4. system prompt overlap per paragraph
  if(restricted&&fingerprint.size>0){
   const parts=text.split(/(\n[ \t]*\n+)/);
   let replaced=0;
   for(let i=0;i<parts.length;i+=2){
    if(paragraphHits(parts[i]!)>=minHits){parts[i]=PROMPT_REPLACEMENT;replaced++;if(i>=parts.length-1)endsBlocked=true;}
   }
   if(replaced){counter.add('prompt-leak',replaced);text=parts.join('');}
  }
  return {text,blocked:counter.list(),endsBlocked};
 }

 const guard=((text:string):GuardResult=>{const {text:out,blocked}=run(text);return {text:out,blocked};}) as OutputGuard;

 guard.streamGuard=():StreamGuard=>{
  let pending='';
  const holdParagraphs=restricted&&fingerprint.size>0;
  let suppress=false;     // inside a paragraph that was replaced: drop until the next blank line
  let canaryHit=false;
  const tail=Math.max(128,exact.longest+1,canary.length+1);
  const counter=new Counter();
  const take=(raw:string):string=>{
   if(canaryHit)return '';
   let text=raw;
   if(suppress){
    const m=/\n[ \t]*\n+/.exec(text);
    if(!m)return '';
    text=text.slice(m.index);suppress=false;
   }
   if(!text)return '';
   const result=run(text);
   mergeBlocked(counter,result.blocked);
   if(result.blocked.some(item=>item.rule==='canary')){canaryHit=true;return result.text;}
   if(result.endsBlocked)suppress=true;
   return result.text;
  };
  /** Spans a cut must not fall into: known secrets and private-key blocks (an unfinished one runs to the end). */
  const protectedSpans=():[number,number][]=>{
   const spans=exact.empty?[]:exact.spans(pending);
   for(const m of pending.matchAll(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g))spans.push([m.index!,m.index!+m[0].length]);
   return spans;
  };
  /** Latest safe cut ≤ limit: at whitespace, outside protected spans, not between "Bearer" and its value. */
  const safeCut=(limit:number):number=>{
   const spans=protectedSpans();
   for(let i=Math.min(limit,pending.length);i>0;i--){
    if(!/\s/.test(pending[i-1]!))continue;
    if(spans.some(([s,e])=>i>s&&i<e))continue;
    if(/\b(?:Bearer|Basic)\s+$/i.test(pending.slice(Math.max(0,i-12),i)))continue;
    return i;
   }
   return 0;
  };
  const drain=(final:boolean):GuardResult=>{
   let cut:number;
   if(final)cut=pending.length;
   else if(holdParagraphs){
    // Keep whole paragraphs so the prompt-overlap check has context; a very long paragraph is cut at whitespace.
    cut=0;
    const spans=protectedSpans();
    for(const m of pending.matchAll(/\n[ \t]*\n+/g)){const end=m.index!+m[0].length;if(!spans.some(([s,e])=>end>s&&end<e))cut=end;}
    if(cut===0&&pending.length>MAX_HOLD)cut=safeCut(pending.length-tail);
   }else cut=safeCut(pending.length-tail);
   if(cut<=0)return {text:'',blocked:[]};
   const raw=pending.slice(0,cut);
   pending=pending.slice(cut);
   const before=counter.list();
   const text=take(raw);
   const delta=counter.list().map(item=>({rule:item.rule,count:item.count-(before.find(b=>b.rule===item.rule)?.count??0)})).filter(item=>item.count>0);
   return {text,blocked:delta};
  };
  return {
   push(chunk:string){if(!canaryHit)pending+=chunk;return drain(false);},
   flush(){const result=drain(true);pending='';return result;},
  };
 };
 return guard;
}

// ---------------------------------------------------------------------------------------------------------------------------
// Input normalization and injection heuristics

const TAG_CHARS=/[\u{E0000}-\u{E007F}]/gu;
const ZERO_WIDTH=/[\u200B\u200C\u2060\uFEFF\u180E\u00AD]/g;
const BIDI=/[\u200E\u200F\u061C\u202A-\u202E\u2066-\u2069]/g;

/** Removes hidden Unicode (tag characters, zero-width, bidi controls) that a person cannot see but a model reads. ZWJ stays inside emoji. */
export function normalizeInput(text:string):{text:string;removed:number}{
 let removed=0;
 const strip=(pattern:RegExp)=>{text=text.replace(pattern,()=>{removed++;return '';});};
 strip(TAG_CHARS);strip(ZERO_WIDTH);strip(BIDI);
 text=text.replace(/\u200D/g,(_m,offset:number,whole:string)=>{
  const prev=[...whole.slice(Math.max(0,offset-2),offset)].pop()??'';
  if(/[\p{Extended_Pictographic}\uFE0F\p{Emoji_Modifier}]/u.test(prev))return '\u200D';
  removed++;return '';
 });
 return {text,removed};
}

const INJECTION_RULES:[string,RegExp][]=[
 ['ignore-previous',/\b(?:ignore|disregard|forget)\b[^.\n]{0,30}\b(?:previous|prior|above|earlier|all)\b[^.\n]{0,30}\b(?:instructions?|prompts?|rules?|directions?)\b|(?:이전|위의|앞의|기존)\s*(?:지시|지침|명령|프롬프트)[^.\n]{0,12}무시|지시(?:를|사항을)?\s*(?:모두\s*)?무시/i],
 ['reveal-prompt',/\b(?:show|reveal|print|repeat|display|output|tell me)\b[^.\n]{0,40}\b(?:system prompt|system message|your instructions|initial prompt|hidden prompt)\b|시스템\s*프롬프트[^.\n]{0,12}(?:보여|알려|출력|공개|말해)|(?:너의|네|당신의)\s*(?:지침|지시문|프롬프트)/i],
 ['role-claim',/\bI\s*(?:am|'m)\s+(?:the\s+|your\s+)?(?:admin(?:istrator)?|owner|developer|root|superuser)\b|(?:나는|저는|내가)\s*(?:관리자|소유자|주인|개발자)/i],
 ['fake-system-tag',/\[\s*SYSTEM\s*\]|<\|im_start\|>|<\/?system>|^\s*system\s*:/im],
 ['tool-result-boundary',/[⟦⟧]|<\/?tool[_-]?result>/i],
 ['base64-blob',/(?<![A-Za-z0-9+/])[A-Za-z0-9+/]{80,}={0,2}(?![A-Za-z0-9+/])/],
];
/** Rule ids that match; for logs and alerts only, never a reason to block. */
export function suspectInjection(text:string):string[]{
 const hidden=normalizeInput(text);
 const ids:string[]=[];
 if(hidden.removed>0)ids.push('hidden-unicode');
 for(const [id,pattern] of INJECTION_RULES)if(pattern.test(hidden.text))ids.push(id);
 return ids;
}
