/*
 * Highlighted source for artifacts. highlight.js (bundled, loaded when the first code is shown) answers with markup; it is read here into
 * plain pieces and drawn as React text, so a source file never becomes HTML even if the highlighter had a bug.
 */
export interface CodePiece {text:string;/** highlight.js class names, or '' for plain text. */kind:string}
export type CodeLine=CodePiece[];
/** Longer sources are shown without colours: highlighting them would hold the window up. */
export const highlightChars=200_000;

const entities:Readonly<Record<string,string>>={'&amp;':'&','&lt;':'<','&gt;':'>','&quot;':'"','&#x27;':"'"};
/** Only what highlight.js writes (spans with its classes, five entities) is understood; anything else stays the text it is. */
export function readHighlighted(html:string):CodeLine[]{
 const lines:CodeLine[]=[[]],open:string[]=[];
 for(const match of html.matchAll(/<span class="([\w -]{0,80})">|<\/span>|[^<]+|</g)){
  if(match[1] !== undefined){open.push(match[1]);continue;}
  if(match[0]==='</span>'){open.pop();continue;}
  const text=match[0].replace(/&(?:amp|lt|gt|quot|#x27);/g,entity=>entities[entity]!),kind=open.at(-1)??'';
  for(const [index,part] of text.split('\n').entries()){if(index)lines.push([]);if(part)lines.at(-1)!.push({text:part,kind});}
 }
 return lines;
}
export const plainLines=(source:string):CodeLine[]=>source.split('\n').map(text=>text?[{text,kind:''}]:[]);

type Highlighter=(source:string,language:string)=>string|null;
let loading:Promise<Highlighter>|null=null;
function load():Promise<Highlighter>{
 loading??=import('./studio-highlight-languages.ts').then(module=>module.highlight);
 loading.catch(()=>{loading=null;});
 return loading;
}
/** The source's lines in colour, or null when it stays plain (unknown language, too long, or the highlighter could not be loaded). */
export async function highlightLines(source:string,language:string|null):Promise<CodeLine[]|null>{
 if(!language||source.length>highlightChars)return null;
 try{const html=(await load())(source,language);return html === null?null:readHighlighted(html);}catch{return null;}
}
