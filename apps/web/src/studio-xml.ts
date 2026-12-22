import {ImportProblem} from './studio-zip.ts';

/*
 * XML for the Office files the artifact windows write and read. Writing: every text goes through xmlText. Reading: a small reader of
 * elements, attributes and text that knows no document type and no entity but the five of XML itself, so there is nothing to expand or load.
 */
const marks:Readonly<Record<string,string>>={'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'};
/** Text for an element or a quoted attribute; characters XML does not allow are left out. */
export const xmlText=(value:string):string=>value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]|\p{Surrogate}/gu,'').replace(/[&<>"']/g,mark=>marks[mark]!);
export const xmlHead='<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';

const entities:Readonly<Record<string,string>>={amp:'&',lt:'<',gt:'>',quot:'"',apos:"'"};
const bad=(message:string):never=>{throw new ImportProblem('XML을 읽을 수 없습니다: '+message);};
const decode=(text:string)=>text.includes('&')?text.replace(/&([^;&]{0,12});?/g,(whole,name:string)=>{
 if(Object.hasOwn(entities,name)&&whole.endsWith(';'))return entities[name]!;
 const number=/^#(?:x([0-9a-f]{1,6})|(\d{1,7}))$/i.exec(name),code=number?number[1]?parseInt(number[1],16):Number(number[2]):-1;
 return whole.endsWith(';')&&code>0&&code<=0x10ffff?String.fromCodePoint(code):bad('알 수 없는 엔터티입니다.');
}):text;
export interface XmlHandler {open?(name:string,attributes:Readonly<Record<string,string>>):void;text?(text:string):void;close?(name:string):void}
/** Element names come without their namespace prefix; attributes keep theirs. */
export function readXml(source:string,handler:XmlHandler,limits={depth:64,tags:3_000_000}):void{
 const open:string[]=[],tag=/<(\/?)([\p{L}_][\p{L}\p{N}_.:-]*)((?:\s+[\p{L}_][\p{L}\p{N}_.:-]*\s*=\s*(?:"[^"<]*"|'[^'<]*'))*)\s*(\/?)>/uy,attribute=/([\p{L}_][\p{L}\p{N}_.:-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/gu;
 let at=source.startsWith('\ufeff')?1:0,tags=0;
 while(at<source.length){
  const next=source.indexOf('<',at),until=next<0?source.length:next;
  if(until>at&&open.length)handler.text?.(decode(source.slice(at,until)));
  if(next<0)break;
  at=next;
  const skip=(mark:string)=>{const end=source.indexOf(mark,at);if(end<0)bad('닫히지 않은 표시가 있습니다.');at=end+mark.length;};
  if(source.startsWith('<?',at)){skip('?>');continue;}
  if(source.startsWith('<!--',at)){skip('-->');continue;}
  if(source.startsWith('<![CDATA[',at)){const from=at+9;skip(']]>');handler.text?.(source.slice(from,at-3));continue;}
  if(source.startsWith('<!',at))bad('문서 형식 선언(DOCTYPE, ENTITY)은 허용하지 않습니다.');
  tag.lastIndex=at;
  const match=tag.exec(source);
  if(!match)return bad('태그가 올바르지 않습니다.');
  if(++tags>limits.tags)bad('요소가 너무 많습니다.');
  at=tag.lastIndex;
  const [,closing,full,rest,empty]=match,name=full!.slice(full!.indexOf(':')+1);
  if(closing){if(open.pop()!==full)bad('태그의 짝이 맞지 않습니다.');handler.close?.(name);continue;}
  const attributes:Record<string,string>=Object.create(null) as Record<string,string>;
  if(rest)for(const [,key,double,single] of rest.matchAll(attribute))attributes[key!]=decode(double??single??'');
  handler.open?.(name,attributes);
  if(empty)handler.close?.(name);
  else{open.push(full!);if(open.length>limits.depth)bad('요소가 너무 깊이 겹쳐 있습니다.');}
 }
 if(open.length)bad('닫히지 않은 태그가 있습니다.');
}
