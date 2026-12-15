import {createHash} from 'node:crypto';

/*
 * A small RSS 2.0 / Atom 1.0 (and RSS 1.0 "RDF") reader without a dependency: title, link, guid, published and summary of each entry.
 * The text is written by strangers, so nothing is interpreted: no DTD or custom entity is ever expanded (only the five XML entities and
 * numeric references), tags and sizes are bounded, and a document that is not well formed is an error instead of a guess.
 */
export interface FeedItem {id:string;title:string;link:string;published:string|null;summary:string}
export interface ParsedFeed {kind:'rss'|'atom'|'rdf';title:string;link:string;items:FeedItem[]}
export class FeedParseError extends Error {constructor(message:string){super(message);this.name='FeedParseError';}}

export const feedParseLimits={maxBytes:2*1024*1024,maxItems:300,maxDepth:24,maxNodes:60_000,summaryChars:600,titleChars:300,linkChars:1000} as const;

interface Node {name:string;attrs:Record<string,string>;children:Node[];text:string}
const named:Record<string,string>={lt:'<',gt:'>',amp:'&',quot:'"',apos:"'"};
function decode(text:string):string{
 return text.replace(/&(#x[0-9a-fA-F]{1,6}|#\d{1,7}|[a-zA-Z]{2,6});/g,(whole,name:string)=>{
  if(name.startsWith('#')){
   const code=name[1]==='x'||name[1]==='X'?parseInt(name.slice(2),16):parseInt(name.slice(1),10);
   return Number.isInteger(code)&&code>0&&code<=0x10ffff&&!(code>=0xd800&&code<=0xdfff)?String.fromCodePoint(code):'';
  }
  return named[name]??whole;
 });
}
const local=(name:string)=>name.slice(name.indexOf(':')+1).toLowerCase();
function attributes(source:string):Record<string,string>{
 const out:Record<string,string>={};
 for(const match of source.matchAll(/([^\s=/>]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)){
  const key=match[1]!.toLowerCase();
  if(!(key in out))out[key]=decode(match[2]??match[3]??'');
 }
 return out;
}

/** Builds a tree; throws FeedParseError for text that is not well formed. */
function tree(xml:string):Node{
 const root:Node={name:'#root',attrs:{},children:[],text:''};
 const stack:Node[]=[root];
 let at=0,nodes=0,sawRoot=false;
 const top=()=>stack[stack.length-1]!;
 const addText=(raw:string)=>{if(raw&&stack.length>1&&top().text.length<20_000)top().text+=decode(raw);};
 while(at<xml.length){
  const open=xml.indexOf('<',at);
  if(open<0){addText(xml.slice(at));break;}
  addText(xml.slice(at,open));
  if(xml.startsWith('<!--',open)){const end=xml.indexOf('-->',open+4);if(end<0)throw new FeedParseError('닫히지 않은 주석');at=end+3;continue;}
  if(xml.startsWith('<![CDATA[',open)){
   const end=xml.indexOf(']]>',open+9);if(end<0)throw new FeedParseError('닫히지 않은 CDATA');
   if(stack.length>1&&top().text.length<20_000)top().text+=xml.slice(open+9,end);
   at=end+3;continue;
  }
  if(xml.startsWith('<?',open)){const end=xml.indexOf('?>',open+2);if(end<0)throw new FeedParseError('닫히지 않은 처리 명령');at=end+2;continue;}
  if(xml.startsWith('<!',open)){
   // DOCTYPE: skipped whole, internal subset included; its entities are never defined here.
   let depth=0,index=open+2;
   for(;index<xml.length;index++){const char=xml[index];if(char==='[')depth++;else if(char===']')depth--;else if(char==='>'&&depth<=0)break;}
   if(index>=xml.length)throw new FeedParseError('닫히지 않은 선언');
   at=index+1;continue;
  }
  const close=xml.indexOf('>',open+1);
  if(close<0)throw new FeedParseError('닫히지 않은 태그');
  const body=xml.slice(open+1,close);
  at=close+1;
  if(body.startsWith('/')){
   const name=body.slice(1).trim();
   if(stack.length<=1||top().name!==name)throw new FeedParseError('태그가 맞지 않습니다: </'+name+'>');
   stack.pop();
   continue;
  }
  const selfClosing=body.endsWith('/');
  const inner=selfClosing?body.slice(0,-1):body;
  const space=inner.search(/\s/);
  const name=space<0?inner:inner.slice(0,space);
  if(!/^[A-Za-z_][\w.:-]*$/.test(name))throw new FeedParseError('태그 이름이 올바르지 않습니다.');
  if(++nodes>feedParseLimits.maxNodes)throw new FeedParseError('피드가 너무 복잡합니다.');
  if(stack.length>feedParseLimits.maxDepth)throw new FeedParseError('피드가 너무 깊습니다.');
  const node:Node={name,attrs:space<0?{}:attributes(inner.slice(space)),children:[],text:''};
  if(stack.length===1){if(sawRoot)throw new FeedParseError('루트 요소가 둘 이상입니다.');sawRoot=true;}
  top().children.push(node);
  if(!selfClosing)stack.push(node);
 }
 if(stack.length>1)throw new FeedParseError('닫히지 않은 태그: <'+top().name+'>');
 if(!sawRoot)throw new FeedParseError('XML 요소가 없습니다.');
 return root.children[0]!;
}

const child=(node:Node,...names:string[])=>node.children.find(item=>names.includes(local(item.name)));
const textOf=(node:Node|undefined)=>(node?.text??'').replace(/\s+/g,' ').trim();
/** Visible text of an HTML-ish summary: tags removed, entities decoded once more (feeds often escape their HTML). */
function plain(text:string,max:number):string{
 const without=text.replace(/<(script|style)\b[\s\S]*?<\/\1\s*>/gi,' ').replace(/<[^>]*>/g,' ');
 const clean=decode(without).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g,'').replace(/\s+/g,' ').trim();
 return clean.length>max?clean.slice(0,max-1)+'…':clean;
}
const clip=(text:string,max:number)=>text.length>max?text.slice(0,max-1)+'…':text;
const safeLink=(value:string)=>{const text=value.trim();return /^https?:\/\//i.test(text)?clip(text,feedParseLimits.linkChars):'';};
function date(value:string):string|null{
 const text=value.trim();if(!text)return null;
 const time=Date.parse(text);
 return Number.isFinite(time)?new Date(time).toISOString():null;
}
/** The id used to tell entries apart: guid / atom id, else link, else title (hashed: it is only ever compared). */
export function itemKey(item:{id:string;link:string;title:string}):string{
 return createHash('sha256').update(item.id||item.link||item.title).digest('hex').slice(0,20);
}

export function parseFeed(input:string|Buffer):ParsedFeed{
 const size=typeof input==='string'?Buffer.byteLength(input):input.length;
 if(size>feedParseLimits.maxBytes)throw new FeedParseError('피드가 너무 큽니다 (최대 2MB).');
 let xml=typeof input==='string'?input:input.toString('utf8');
 if(xml.charCodeAt(0)===0xfeff)xml=xml.slice(1);
 const root=tree(xml);
 const kind=local(root.name);
 if(kind==='rss'){
  const channel=child(root,'channel');
  if(!channel)throw new FeedParseError('RSS에 channel이 없습니다.');
  return {kind:'rss',title:plain(textOf(child(channel,'title')),feedParseLimits.titleChars),link:safeLink(textOf(child(channel,'link'))),items:channel.children.filter(item=>local(item.name)==='item').slice(0,feedParseLimits.maxItems).map(rssItem)};
 }
 if(kind==='rdf')return {kind:'rdf',title:plain(textOf(child(child(root,'channel')??root,'title')),feedParseLimits.titleChars),link:safeLink(textOf(child(child(root,'channel')??root,'link'))),items:root.children.filter(item=>local(item.name)==='item').slice(0,feedParseLimits.maxItems).map(rssItem)};
 if(kind==='feed'){
  const links=(node:Node)=>node.children.filter(item=>local(item.name)==='link');
  const pick=(node:Node)=>{const all=links(node);const alt=all.find(item=>(item.attrs.rel??'alternate')==='alternate')??all[0];return safeLink(alt?.attrs.href??textOf(alt));};
  return {kind:'atom',title:plain(textOf(child(root,'title')),feedParseLimits.titleChars),link:pick(root),items:root.children.filter(item=>local(item.name)==='entry').slice(0,feedParseLimits.maxItems).map(entry=>{
   const base={id:textOf(child(entry,'id')),title:plain(textOf(child(entry,'title')),feedParseLimits.titleChars),link:pick(entry),published:date(textOf(child(entry,'published'))||textOf(child(entry,'updated'))),summary:plain(child(entry,'summary')?.text||child(entry,'content')?.text||'',feedParseLimits.summaryChars)};
   return base;
  })};
 }
 throw new FeedParseError('RSS 또는 Atom 피드가 아닙니다 (루트 요소 <'+root.name+'>).');
}
function rssItem(item:Node):FeedItem{
 const description=child(item,'description')?.text||child(item,'encoded')?.text||child(item,'summary')?.text||'';
 const guid=textOf(child(item,'guid'));
 return {id:guid,title:plain(textOf(child(item,'title')),feedParseLimits.titleChars),link:safeLink(textOf(child(item,'link'))||(/^https?:\/\//i.test(guid)?guid:'')),published:date(textOf(child(item,'pubdate'))||textOf(child(item,'date'))||textOf(child(item,'published'))),summary:plain(description,feedParseLimits.summaryChars)};
}
