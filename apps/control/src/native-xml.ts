import {AppError} from '@agent-os/contracts';

/*
 * A small XML reader for document parts (OOXML, HWPX, ODF): elements, attributes, text and CDATA into a light tree. It never
 * expands entities beyond the five predefined ones and numeric references (a DOCTYPE and its entity declarations are skipped, so
 * "billion laughs" stays a few literal "&name;"), never fetches anything, and checks the caller's deadline while it works.
 */

export interface XmlNode {name:string;local:string;attrs:Record<string,string>;children:XmlChild[]}
export type XmlChild=XmlNode|string;

const named:Record<string,string>={lt:'<',gt:'>',amp:'&',quot:'"',apos:"'"};
export function decodeEntities(text:string){
 if(!text.includes('&'))return text;
 return text.replace(/&(#x[0-9a-f]{1,6}|#[0-9]{1,7}|[a-z]{2,4});/gi,(whole,body:string)=>{
  if(body[0]==='#'){
   const code=body[1]==='x'||body[1]==='X'?parseInt(body.slice(2),16):parseInt(body.slice(1),10);
   return code>0&&code<=0x10ffff&&!(code>=0xd800&&code<=0xdfff)?String.fromCodePoint(code):'';
  }
  return named[body]??whole;
 });
}
const localOf=(name:string)=>{const colon=name.indexOf(':');return colon<0?name:name.slice(colon+1);};
const attrPattern=/([^\s=/>]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;

/** The document as a tree under a `#document` node. `check` runs every few thousand tags (a deadline throws there). */
export function parseXml(text:string,check?:()=>void,maxDepth=1000):XmlNode{
 const root:XmlNode={name:'#document',local:'#document',attrs:{},children:[]};
 const stack:XmlNode[]=[root];
 let at=0,tags=0;
 const end=(marker:string,from:number)=>{const found=text.indexOf(marker,from);if(found<0)throw new AppError('invalid_input','XML이 중간에 끝났습니다(손상된 문서).',422);return found;};
 while(at<text.length){
  const open=text.indexOf('<',at);
  const chunk=open<0?text.slice(at):text.slice(at,open);
  // Indentation between tags (whitespace with a line break) carries nothing; a lone space can be a word gap.
  if(chunk&&!(/^\s*$/.test(chunk)&&/[\r\n]/.test(chunk)))stack.at(-1)!.children.push(decodeEntities(chunk));
  if(open<0)break;
  if((++tags&4095)===0)check?.();
  if(text.startsWith('<!--',open)){at=end('-->',open+4)+3;continue;}
  if(text.startsWith('<![CDATA[',open)){const close=end(']]>',open+9);stack.at(-1)!.children.push(text.slice(open+9,close));at=close+3;continue;}
  if(text.startsWith('<?',open)){at=end('?>',open+2)+2;continue;}
  if(text.startsWith('<!',open)){
   // A DOCTYPE, maybe with an internal subset in [...]: skipped whole, its entities are never defined.
   const bracket=text.indexOf('[',open),close=text.indexOf('>',open);
   at=bracket>=0&&close>=0&&bracket<close?end('>',end(']',bracket))+1:end('>',open)+1;continue;
  }
  if(text[open+1]==='/'){
   const close=end('>',open),name=text.slice(open+2,close).trim();
   // Lenient: closes up to the matching open element (an unmatched close is ignored).
   for(let depth=stack.length-1;depth>0;depth--)if(stack[depth]!.name===name){stack.length=depth;break;}
   at=close+1;continue;
  }
  // A start tag; '>' inside quoted attribute values does not end it.
  let close=open+1,quote='';
  for(;close<text.length;close++){const c=text[close];if(quote){if(c===quote)quote='';}else if(c==='"'||c==="'")quote=c;else if(c==='>')break;}
  if(close>=text.length)throw new AppError('invalid_input','XML 태그가 닫히지 않았습니다(손상된 문서).',422);
  const body=text.slice(open+1,close),selfClosing=body.endsWith('/'),inner=selfClosing?body.slice(0,-1):body;
  const space=inner.search(/[\s]/),name=(space<0?inner:inner.slice(0,space)).trim();
  at=close+1;
  if(!name)continue;
  const attrs:Record<string,string>={};
  if(space>=0){attrPattern.lastIndex=0;for(let match=attrPattern.exec(inner);match;match=attrPattern.exec(inner))attrs[match[1]!]=decodeEntities(match[2]??match[3]??'');}
  const node:XmlNode={name,local:localOf(name),attrs,children:[]};
  stack.at(-1)!.children.push(node);
  if(!selfClosing){
   if(stack.length>maxDepth)throw new AppError('invalid_input','XML이 너무 깊게 중첩되어 읽지 않았습니다.',422);
   stack.push(node);
  }
 }
 return root;
}

export const isNode=(child:XmlChild|undefined):child is XmlNode=>typeof child==='object'&&child!==null;
/** Child elements by local name (any prefix). */
export function kids(node:XmlNode,local?:string):XmlNode[]{return node.children.filter((child):child is XmlNode=>isNode(child)&&(local===undefined||child.local===local));}
export function kid(node:XmlNode,local:string):XmlNode|undefined{return node.children.find((child):child is XmlNode=>isNode(child)&&child.local===local);}
/** The first descendant (depth first) with the local name. */
export function find(node:XmlNode,local:string):XmlNode|undefined{
 const stack=[...kids(node)].reverse();
 while(stack.length){const item=stack.pop()!;if(item.local===local)return item;for(let index=item.children.length-1;index>=0;index--){const child=item.children[index];if(isNode(child))stack.push(child);}}
 return undefined;
}
/** Every descendant with the local name, in document order. */
export function findAll(node:XmlNode,local:string):XmlNode[]{
 const out:XmlNode[]=[],stack=[...kids(node)].reverse();
 while(stack.length){const item=stack.pop()!;if(item.local===local)out.push(item);for(let index=item.children.length-1;index>=0;index--){const child=item.children[index];if(isNode(child))stack.push(child);}}
 return out;
}
/**
 * An attribute: `name` with a prefix (r:id) matches any prefix with that local part, so a document that names its namespaces
 * differently still reads; without one it is the plain attribute, then any prefixed one with that local part.
 */
export function attr(node:XmlNode|undefined,name:string):string|undefined{
 if(!node)return undefined;
 const colon=name.indexOf(':');
 if(colon<0){if(Object.hasOwn(node.attrs,name))return node.attrs[name];}
 const local=colon<0?name:name.slice(colon+1);
 for(const [key,value] of Object.entries(node.attrs))if(key.includes(':')&&localOf(key)===local)return value;
 return undefined;
}
/** All text below the node, as written. */
export function textOf(node:XmlChild):string{
 if(typeof node==='string')return node;
 let out='';for(const child of node.children)out+=textOf(child);return out;
}
