/*
 * PlantUML shown without PlantUML (a Java program, never installed or called over the network): the common part of its sequence, class and
 * state diagrams is written as Mermaid and drawn by the same sandboxed renderer (studio-diagram.ts). A line outside that part is not
 * guessed at: the caller shows which line it was, with the source.
 */
export type PlantUmlResult={mermaid:string}|{problem:string;line:number};

const sequenceArrow=/^("[^"]+"|[\p{L}\p{N}_.@]+)\s*([-<>.x\\/]{2,6})\s*("[^"]+"|[\p{L}\p{N}_.@]+)\s*(?:(\+\+|--)\s*)?(?::\s*(.*))?$/u;
const classRelation=/^("[^"]+"|[\p{L}\p{N}_.]+)\s*(?:"([^"]*)"\s*)?((?:<\||[<*o])?(?:-{1,3}|\.{1,3})(?:left|right|up|down|[lrud])?(?:-{0,3}|\.{0,3})(?:\|>|[>*o])?)\s*(?:"([^"]*)"\s*)?("[^"]+"|[\p{L}\p{N}_.]+)\s*(?::\s*(.*))?$/u;
const stateArrow=/^(\[\*\]|[\p{L}\p{N}_]+)\s*-{1,2}(?:left|right|up|down)?-{0,2}>\s*(\[\*\]|[\p{L}\p{N}_]+)\s*(?::\s*(.*))?$/u;
/** Characters Mermaid gives a meaning are written as its own entity codes. */
const words=(text:string)=>text.replace(/<[^>]*>/g,'').replaceAll('\\n',' ').replace(/[#;"<>{}`]/g,char=>'#'+char.charCodeAt(0)+';').trim();

export function plantUmlToMermaid(source:string):PlantUmlResult{
 const raw=source.replace(/\r\n?/g,'\n').split('\n'),lines:{text:string;line:number}[]=[];
 let comment=false,style=false;
 for(const [index,original] of raw.entries()){
  const text=original.trim();
  if(comment){if(text.includes("'/"))comment=false;continue;}
  if(style){if(text==='}'||text==='</style>')style=false;continue;}
  if(text.startsWith("/'")){comment=!text.includes("'/");continue;}
  if(!text||text.startsWith("'")||/^@(?:start|end)uml\b/.test(text)||/^(?:hide|show|scale|skin|left to right|top to bottom|header|footer|caption)\b/i.test(text))continue;
  if(/^skinparam\b.*\{$/.test(text)||text==='<style>'){style=true;continue;}
  if(/^skinparam\b/.test(text))continue;
  lines.push({text,line:index+1});
 }
 if(!lines.length)return {problem:'그릴 내용이 없습니다.',line:1};
 const has=(pattern:RegExp)=>lines.some(item=>pattern.test(item.text));
 const directive=lines.find(item=>/^[!]/.test(item.text));
 if(directive)return {problem:'전처리 지시문(!include 등)은 지원하지 않습니다.',line:directive.line};
 if(has(/^(?:abstract\s+class|abstract|class|interface|enum|annotation)\s/))return classes(lines);
 if(has(/^\[\*\]|^state\s|>\s*\[\*\]/))return states(lines);
 return sequence(lines);
}

/** PlantUML names may hold any text; Mermaid gets a plain id and the name as its label. */
function names(){
 const ids=new Map<string,string>();
 const id=(name:string)=>{const key=name.replace(/^"|"$/g,'');let known=ids.get(key);if(!known)ids.set(key,known='p'+(ids.size+1));return known;};
 return {ids,id,alias:(name:string,label:string)=>{const known=id(name);ids.set(label.replace(/^"|"$/g,''),known);return known;}};
}
type Lines=readonly {text:string;line:number}[];

function sequence(lines:Lines):PlantUmlResult{
 const {id,ids,alias}=names(),head:string[]=[],body:string[]=[],declared=new Set<string>();
 const declare=(name:string,label=name,actor=false)=>{const known=ids.has(name.replace(/^"|"$/g,''))?id(name):alias(name,label);if(!declared.has(known)){declared.add(known);head.push((actor?'actor ':'participant ')+known+' as '+words(label.replace(/^"|"$/g,'')));}return known;};
 let level=0,note:{at:string;text:string[]}|null=null;
 for(const {text,line} of lines){
  if(note){if(/^end\s*note$/i.test(text)){body.push('Note '+note.at+': '+note.text.map(words).join('<br/>'));note=null;}else note.text.push(text);continue;}
  let match=/^(participant|actor|boundary|control|entity|database|collections|queue)\s+("[^"]+"|[\p{L}\p{N}_.@]+)(?:\s+as\s+("[^"]+"|[\p{L}\p{N}_.@]+))?(?:\s+(?:order\s+\d+|#\w+|<<.*>>))*$/u.exec(text);
  if(match){const [,kind,first,second]=match,quotedFirst=first!.startsWith('"');declare(second?(quotedFirst?second:second.startsWith('"')?first!:second):first!,second?(quotedFirst||!second.startsWith('"')?first!:second):first!,kind==='actor');continue;}
  match=sequenceArrow.exec(text);
  if(match&&/[<>x]/.test(match[2]!)){
   const [,left,arrow,right,mark,label]=match,back=arrow!.startsWith('<'),from=declare(back?right!:left!),to=declare(back?left!:right!);
   if(back&&arrow!.endsWith('>')){body.push(from+(arrow!.includes('--')?'<<-->>':'<<->>')+to+': '+(words(label??'')||' '));continue;}
   const dashed=arrow!.includes('--')||arrow!.includes('.'),lost=arrow!.includes('x'),open=/>>|<</.test(arrow!);
   body.push(from+(dashed?'--':'-')+(lost?'x':open?')':'>>')+(mark==='++'?'+':mark==='--'?'-':'')+to+': '+(words(label??'')||' '));continue;
  }
  match=/^(?:note|hnote|rnote)\s+(left|right|over)(?:\s+of)?\s*([^:#]*?)(?:\s*#\w+)?\s*(?::\s*(.*))?$/i.exec(text);
  if(match){
   const people=match[2]!.split(',').map(part=>part.trim()).filter(Boolean),side=match[1]!.toLowerCase();
   if(!people.length&&!declared.size)return {problem:'대상이 없는 노트입니다.',line};
   const targets=(people.length?people.slice(0,2).map(name=>declare(name)):[[...declared].at(-1)!]).join(','),at=side==='over'?'over '+targets:side+' of '+targets.split(',')[0];
   if(match[3]!== undefined)body.push('Note '+at+': '+(words(match[3])||' '));else note={at,text:[]};
   continue;
  }
  match=/^(alt|else|opt|loop|par|break|critical|group)\b\s*(.*)$/i.exec(text);
  if(match){
   const word=match[1]!.toLowerCase();
   if(word==='else'){if(!level)return {problem:'짝이 없는 else입니다.',line};body.push('else '+words(match[2]!));continue;}
   level++;body.push((word==='group'?'opt':word)+' '+words(match[2]!));continue;
  }
  if(/^end$/i.test(text)){if(!level)return {problem:'짝이 없는 end입니다.',line};level--;body.push('end');continue;}
  match=/^(activate|deactivate)\s+("[^"]+"|[\p{L}\p{N}_.@]+)/u.exec(text);
  if(match){body.push(match[1]+' '+declare(match[2]!));continue;}
  match=/^==+\s*(.*?)\s*==+$/.exec(text);
  if(match&&declared.size){const people=[...declared];body.push('Note over '+people[0]+(people.length>1?','+people.at(-1):'')+': '+words(match[1]!));continue;}
  match=/^title\s+(.+)$/i.exec(text);
  if(match){head.unshift('title '+words(match[1]!));continue;}
  if(/^autonumber\b/i.test(text)){head.unshift('autonumber');continue;}
  if(/^(?:\|\|\d*\|*\||\.\.\..*)$/.test(text))continue;
  return {problem:'지원하지 않는 줄입니다: '+text.slice(0,80),line};
 }
 if(level||note)return {problem:'닫히지 않은 블록이 있습니다.',line:lines.at(-1)!.line};
 return {mermaid:['sequenceDiagram',...head,...body].map((text,index)=>index?'  '+text:text).join('\n')};
}

function classes(lines:Lines):PlantUmlResult{
 const {id,ids,alias}=names(),body:string[]=[],declared=new Set<string>();
 const declare=(name:string,label=name)=>{const known=ids.has(name.replace(/^"|"$/g,''))?id(name):alias(name,label);if(!declared.has(known)){declared.add(known);body.push('class '+known+'["'+words(label.replace(/^"|"$/g,''))+'"]');}return known;};
 let current:string|null=null,packages=0;
 const member=(known:string,text:string)=>{if(!/^[-=._]{2,}$/.test(text))body.push(known+' : '+words(text.replace(/^\{(?:field|method|static|abstract)\}\s*/,'')));};
 for(const {text,line} of lines){
  if(current){if(text==='}')current=null;else member(current,text);continue;}
  let match=/^(abstract\s+class|abstract|class|interface|enum|annotation)\s+("[^"]+"|[\p{L}\p{N}_.]+)(?:<[^>]*>)?(?:\s+as\s+("[^"]+"|[\p{L}\p{N}_.]+))?(?:\s*<<\s*([^>]+?)\s*>>)?(?:\s+(extends|implements)\s+([\p{L}\p{N}_., ]+?))?(?:\s*#\w+)?\s*(\{\s*\}?)?$/u.exec(text);
  if(match){
   const [,kind,first,second,stereotype,,parents,brace]=match,known=second?declare(first!.startsWith('"')?second:first!,first!.startsWith('"')?first!:second):declare(first!);
   if(kind!=='class')body.push('<<'+(kind!.startsWith('abstract')?'abstract':kind)+'>> '+known);else if(stereotype)body.push('<<'+stereotype.replace(/[^\p{L}\p{N}_ -]/gu,'')+'>> '+known);
   for(const parent of parents?.split(',').map(part=>part.trim()).filter(Boolean)??[])body.push(declare(parent)+' <|-- '+known);
   if(brace&&!brace.includes('}'))current=known;
   continue;
  }
  if(/^(?:package|namespace)\b.*\{$/.test(text)){packages++;continue;}
  if(text==='}'&&packages){packages--;continue;}
  match=classRelation.exec(text);
  if(match){
   const [,left,leftCount,arrow,rightCount,right,label]=match,line=arrow!.includes('.')?'..':'--';
   const start=arrow!.startsWith('<|')?'<|':/^[<*o]/.test(arrow!)?arrow![0]!:'',end=arrow!.endsWith('|>')?'|>':/[>*o]$/.test(arrow!)?arrow!.at(-1)!:'';
   const name=(label??'').replace(/^[<>]\s*|\s*[<>]$/g,'');
   body.push(declare(left!)+(leftCount?' "'+words(leftCount)+'"':'')+' '+start+line+end+(rightCount?' "'+words(rightCount)+'"':'')+' '+declare(right!)+(name?' : '+words(name):''));continue;
  }
  match=/^("[^"]+"|[\p{L}\p{N}_.]+)\s*:\s*(.+)$/u.exec(text);
  if(match){member(declare(match[1]!),match[2]!);continue;}
  if(/^title\s/i.test(text))continue;
  return {problem:'지원하지 않는 줄입니다: '+text.slice(0,80),line};
 }
 if(current)return {problem:'닫히지 않은 클래스가 있습니다.',line:lines.at(-1)!.line};
 return {mermaid:['classDiagram',...body].map((text,index)=>index?'  '+text:text).join('\n')};
}

function states(lines:Lines):PlantUmlResult{
 const {id}=names(),head:string[]=[],body:string[]=[],declared=new Set<string>();
 const state=(name:string,label=name)=>{if(name==='[*]')return name;const known=id(name);if(!declared.has(known)){declared.add(known);head.push('state "'+words(label)+'" as '+known);}return known;};
 let level=0;
 for(const {text,line} of lines){
  let match=stateArrow.exec(text);
  if(match){const label=words(match[3]??'');body.push(state(match[1]!)+' --> '+state(match[2]!)+(label?' : '+label:''));continue;}
  match=/^state\s+(?:"([^"]+)"\s+as\s+([\p{L}\p{N}_]+)|([\p{L}\p{N}_]+))\s*(\{)?$/u.exec(text);
  if(match){const known=state(match[2]??match[3]!,match[1]??match[3]!);if(match[4]){level++;body.push('state '+known+' {');}continue;}
  match=/^([\p{L}\p{N}_]+)\s*:\s*(.+)$/u.exec(text);
  if(match){body.push(state(match[1]!)+' : '+words(match[2]!));continue;}
  if(text==='}'&&level){level--;body.push('}');continue;}
  if(/^title\s/i.test(text))continue;
  return {problem:'지원하지 않는 줄입니다: '+text.slice(0,80),line};
 }
 if(level)return {problem:'닫히지 않은 상태가 있습니다.',line:lines.at(-1)!.line};
 return {mermaid:['stateDiagram-v2',...head,...body].map((text,index)=>index?'  '+text:text).join('\n')};
}
