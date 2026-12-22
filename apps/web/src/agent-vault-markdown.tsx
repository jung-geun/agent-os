import {Fragment,type ReactNode} from 'react';
import {parseMarkdown,type Block,type Inline} from './agent-chat-model.ts';

/** `[[target]]`, `[[target|label]]`, `[[target#heading]]` and `memory:<id>` inside plain text. */
const reference=/\[\[([^\]\n|#]+)(?:#[^\]\n|]*)?(?:\|([^\]\n]*))?\]\]|(?<![\w:])(memory:\d{1,12})\b/g;

function TextWithLinks({text,onOpen}:{text:string;onOpen?:(target:string)=>void}):ReactNode{
 const parts:ReactNode[]=[];let last=0;
 for(const match of text.matchAll(reference)){
  if(match.index>last)parts.push(text.slice(last,match.index));
  const target=(match[1]??match[3]??'').trim(),label=(match[2]??'').trim()||target;
  parts.push(onOpen?<button key={match.index} type="button" className="vault-wikilink" onClick={()=>onOpen(target)} title={target}>{label}</button>:<span key={match.index} className="vault-wikilink-text">{label}</span>);
  last=match.index+match[0].length;
 }
 if(last<text.length)parts.push(text.slice(last));
 return parts;
}
function Inlines({items,onOpen}:{items:Inline[];onOpen?:((target:string)=>void)|undefined}):ReactNode{
 return items.map((item,index)=>{
  switch(item.type){
   case 'text':return <Fragment key={index}><TextWithLinks text={item.text} {...onOpen?{onOpen}:{}}/></Fragment>;
   case 'code':return <code key={index}>{item.text}</code>;
   case 'strong':return <strong key={index}><Inlines items={item.children} onOpen={onOpen}/></strong>;
   case 'em':return <em key={index}><Inlines items={item.children} onOpen={onOpen}/></em>;
   case 'link':return <a key={index} href={item.href} target="_blank" rel="noopener noreferrer nofollow">{item.text}</a>;
  }
 });
}
function BlockView({block,onOpen}:{block:Block;onOpen?:((target:string)=>void)|undefined}){
 switch(block.type){
  case 'paragraph':return <p><Inlines items={block.inline} onOpen={onOpen}/></p>;
  case 'heading':{const Tag=(['h3','h4','h5','h6'] as const)[block.level-1]!;return <Tag><Inlines items={block.inline} onOpen={onOpen}/></Tag>;}
  case 'list':{const Tag=block.ordered?'ol':'ul';return <Tag>{block.items.map((item,index)=><li key={index}><Inlines items={item} onOpen={onOpen}/></li>)}</Tag>;}
  case 'quote':return <blockquote><Inlines items={block.inline} onOpen={onOpen}/></blockquote>;
  case 'code':return <pre className="vault-code"><code>{block.text}</code></pre>;
  case 'rule':return <hr/>;
 }
}

/**
 * A vault note as readable text. Only plain React elements are produced from the parsed Markdown (headings, lists, quotes, code,
 * bold, http(s) links); nothing from the note is ever HTML, so a note cannot run script or restyle the window. Wikilinks and
 * `memory:<id>` citations become buttons that open the linked entry.
 */
export function VaultMarkdown({text,onOpen}:{text:string;onOpen?:(target:string)=>void}){
 return <div className="vault-markdown">{parseMarkdown(text).map((block,index)=><BlockView key={index} block={block} onOpen={onOpen}/>)}</div>;
}
