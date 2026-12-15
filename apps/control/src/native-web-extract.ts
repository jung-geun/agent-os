/*
 * HTML → readable markdown-ish text without dependencies: scripts, styles, navigation and other chrome are dropped; headings,
 * links, lists, code and quotes survive. Good for articles and docs, not a full renderer.
 */
const entities:Record<string,string>={amp:'&',lt:'<',gt:'>',quot:'"',apos:"'",nbsp:' ',ndash:'–',mdash:'—',hellip:'…',lsquo:'‘',rsquo:'’',ldquo:'“',rdquo:'”',copy:'©',reg:'®',middot:'·',bull:'•',laquo:'«',raquo:'»',times:'×'};
export function decodeEntities(text:string):string{
 return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]*);/gi,(whole,name:string)=>{
  if(name[0]==='#'){
   const code=name[1]==='x'||name[1]==='X'?parseInt(name.slice(2),16):parseInt(name.slice(1),10);
   try{return code>0&&code<=0x10ffff?String.fromCodePoint(code):whole;}catch{return whole;}
  }
  return entities[name.toLowerCase()]??whole;
 });
}
const attr=(tag:string,name:string)=>{
 const match=new RegExp('\\s'+name+'\\s*=\\s*(?:"([^"]*)"|\'([^\']*)\'|([^\\s>]+))','i').exec(tag);
 return match?decodeEntities(match[1]??match[2]??match[3]??''):'';
};
const drop=['script','style','noscript','svg','template','iframe','object','embed','canvas','nav','head','select','button','dialog'];

export interface ExtractedPage {title:string;text:string;links:{url:string;title:string}[]}
export function htmlToText(html:string,baseUrl:string):ExtractedPage{
 const title=decodeEntities(/<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1]??'').replace(/\s+/g,' ').trim();
 let body=html.replace(/<!--[\s\S]*?-->/g,'');
 for(const tag of drop)body=body.replace(new RegExp('<'+tag+'\\b[\\s\\S]*?</'+tag+'\\s*>','gi'),' ');
 // Footers and sidebars are chrome too, unless that is all there is (checked below).
 const trimmed=body.replace(/<(footer|aside)\b[\s\S]*?<\/\1\s*>/gi,' ');
 const main=/<(main|article)\b[^>]*>([\s\S]*)<\/\1\s*>/i.exec(trimmed);
 body=main&&main[2]!.replace(/<[^>]*>/g,'').trim().length>200?main[2]!:trimmed;
 const links:{url:string;title:string}[]=[],seen=new Set<string>();
 const absolute=(href:string)=>{try{const url=new URL(href,baseUrl);if(url.protocol!=='http:'&&url.protocol!=='https:')return null;url.hash='';return url.href;}catch{return null;}};
 // Code blocks keep their whitespace: they are parked behind placeholders while the rest is collapsed.
 const blocks:string[]=[];
 body=body.replace(/<pre\b[^>]*>([\s\S]*?)<\/pre\s*>/gi,(_,code:string)=>{blocks.push('```\n'+decodeEntities(code.replace(/<br\s*\/?>/gi,'\n').replace(/<[^>]*>/g,'')).replace(/\n+$/,'')+'\n```');return '\n\n\u0000'+(blocks.length-1)+'\u0000\n\n';});
 body=body.replace(/<a\b([^>]*)>([\s\S]*?)<\/a\s*>/gi,(_,attrs:string,inner:string)=>{
  const label=inner.replace(/<[^>]*>/g,' ').replace(/\s+/g,' ').trim(),url=absolute(attr(' '+attrs,'href'));
  if(!url||!label)return inner;
  if(!seen.has(url)&&links.length<200){seen.add(url);links.push({url,title:decodeEntities(label)});}
  return '['+label+']('+url+')';
 });
 body=body
  .replace(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1\s*>/gi,(_,level:string,inner:string)=>'\n\n'+'#'.repeat(Number(level))+' '+inner.replace(/<[^>]*>/g,' ').replace(/\s+/g,' ').trim()+'\n\n')
  .replace(/<li\b[^>]*>/gi,'\n- ')
  .replace(/<blockquote\b[^>]*>/gi,'\n\n> ')
  .replace(/<(strong|b)\b[^>]*>([\s\S]*?)<\/\1\s*>/gi,'**$2**')
  .replace(/<code\b[^>]*>([\s\S]*?)<\/code\s*>/gi,'`$1`')
  .replace(/<img\b([^>]*)>/gi,(_,attrs:string)=>{const alt=attr(' '+attrs,'alt');return alt?' [이미지: '+alt+'] ':'';})
  .replace(/<br\s*\/?>/gi,'\n')
  .replace(/<\/(p|div|section|tr|table|ul|ol|dl|dt|dd|figure|figcaption|header|form|h[1-6]|blockquote)\s*>/gi,'\n\n')
  .replace(/<\/t[dh]\s*>/gi,' | ')
  .replace(/<[^>]*>/g,'');
 const text=decodeEntities(body)
  .replace(/[ \t\f\v\u00a0]+/g,' ')
  .replace(/ *\n */g,'\n')
  .replace(/\n{3,}/g,'\n\n')
  .replace(/\u0000(\d+)\u0000/g,(_,index:string)=>blocks[Number(index)]??'')
  .trim();
 return {title,text,links};
}
