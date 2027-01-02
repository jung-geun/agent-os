/*
 * Shell structure for the delete guard only (tool-permissions.ts deleteImpactPlan). The strict parser refuses whole commands with
 * `$(…)`, loops, groups or heredocs, which is right for allow rules but made the guard ask about commands that only read. Here such a
 * command becomes flat pieces – the line itself and what its substitutions run – that are judged one by one. Whatever is not read with
 * certainty gives null, and the guard then asks as before. Nothing read here ever allows a call by a rule.
 */
const maxLength=20_000,maxDepth=6,placeholder='$__SUB';

/** The index of the `)` that closes the `(` at `open`, quotes and nested parentheses respected; -1 when unsure. */
function closing(text:string,open:number):number{
 let depth=0;
 for(let i=open;i<text.length;i++){
  const char=text[i]!;
  if(char==='\\'){i++;continue;}
  if(char==="'"){i=text.indexOf("'",i+1);if(i<0)return -1;continue;}
  if(char==='"'){i=quoteEnd(text,i);if(i<0)return -1;continue;}
  if(char==='`'){i=text.indexOf('`',i+1);if(i<0)return -1;continue;}
  if(char==='(')depth++;
  else if(char===')'&&--depth===0)return i;
 }
 return -1;
}
function quoteEnd(text:string,start:number):number{
 for(let i=start+1;i<text.length;i++){
  const char=text[i]!;
  if(char==='\\'){i++;continue;}
  if(char==='"')return i;
  if(char==='$'&&text[i+1]==='('){i=closing(text,i+1);if(i<0)return -1;}
 }
 return -1;
}
/** A body whose end cannot be told from its parentheses alone: case patterns, heredocs and comments may hold unpaired ones. */
const unsure=(body:string)=>/\bcase\b|<<|(?:^|\s)#/.test(body);

/** A `$(…)`, `$((…))` or backtick at `index`: where it ends; its command goes to `inner`. Null: not one, or not understood (`bad`). */
function substitution(text:string,index:number,inner:string[]):{end:number}|'bad'|null{
 if(text[index]==='`'){
  let end=index+1;
  while(end<text.length&&text[end]!=='`')end+=text[end]==='\\'?2:1;
  if(end>=text.length)return 'bad';
  inner.push(text.slice(index+1,end).replace(/\\([`\\$])/g,'$1'));
  return {end};
 }
 if(text[index]!=='$'||text[index+1]!=='(')return null;
 const end=closing(text,index+1);
 if(end<0)return 'bad';
 const body=text.slice(index+2,end);
 if(unsure(body))return 'bad';
 if(body.startsWith('(')&&body.endsWith(')')&&closing(body,0)===body.length-1)return /\$\(|`/.test(body)?'bad':{end};
 inner.push(body);
 return {end};
}
/** Text that only expands (a double-quoted string, an unquoted heredoc): its substitutions replaced; null when not understood. */
function expanding(text:string,inner:string[]):string|null{
 let out='';
 for(let i=0;i<text.length;i++){
  if(text[i]==='\\'){out+=text.slice(i,i+2);i++;continue;}
  const found=substitution(text,i,inner);
  if(found==='bad')return null;
  if(found){out+=placeholder;i=found.end;continue;}
  out+=text[i];
 }
 return out;
}

/** One level: the command without its structure, and the commands its substitutions run. */
function flatten(text:string):{flat:string;inner:string[]}|null{
 const inner:string[]=[],heredocs:{word:string;tabs:boolean;literal:boolean}[]=[];
 let out='',groups=0;
 for(let i=0;i<text.length;i++){
  const char=text[i]!,next=text[i+1];
  if(char==='\\'){out+=text.slice(i,i+2);i++;continue;}
  if(char==="'"){const end=text.indexOf("'",i+1);if(end<0)return null;out+=text.slice(i,end+1);i=end;continue;}
  if(char==='"'){
   const end=quoteEnd(text,i);if(end<0)return null;
   const body=expanding(text.slice(i+1,end),inner);if(body===null)return null;
   out+='"'+body+'"';i=end;continue;
  }
  const found=substitution(text,i,inner);
  if(found==='bad')return null;
  if(found){out+=placeholder;i=found.end;continue;}
  if(char==='#'&&/(?:^|[\s;|&(])$/.test(out)){const end=text.indexOf('\n',i);if(end<0)break;i=end-1;continue;}
  if(char==='<'&&next==='<'){
   if(text[i+2]==='<'){out+='<<<';i+=2;continue;}
   const head=/^<<(-?)[ \t]*(?:'([^'\n]+)'|"([^"\n$`\\]+)"|\\?([\w.-]+))/.exec(text.slice(i,i+200));
   if(!head)return null;
   heredocs.push({word:(head[2]??head[3]??head[4])!,tabs:head[1]==='-',literal:head[4]===undefined||head[0].includes('\\')});
   out+=' <<< __HEREDOC ';i+=head[0].length-1;continue;
  }
  if(char==='\n'&&heredocs.length){
   let at=i+1;
   for(const doc of heredocs.splice(0)){
    let body='',closed=false;
    while(at<=text.length&&!closed){
     const end=text.indexOf('\n',at),line=text.slice(at,end<0?text.length:end);
     at=end<0?text.length+1:end+1;
     if((doc.tabs?line.replace(/^\t+/,''):line)===doc.word)closed=true;else body+=line+'\n';
     if(end<0)break;
    }
    if(!closed||!doc.literal&&expanding(body,inner)===null)return null;
   }
   out+='\n';i=at-2;continue;
  }
  if((char==='<'||char==='>')&&next==='('){
   const end=closing(text,i+1);if(end<0)return null;
   const body=text.slice(i+2,end);if(unsure(body))return null;
   inner.push(body);out+=' '+placeholder+' ';i=end;continue;
  }
  if(char==='('){
   if(next===')'){out+=';';i++;continue;} // f() { …: the name stands alone, the body is judged as it is written.
   if(/=$/.test(out)||next==='('){
    const end=closing(text,i);if(end<0)return null;
    const body=text.slice(i+1,end),arithmetic=next==='('&&body.endsWith(')')&&closing(body,0)===body.length-1;
    if(/=$/.test(out)||arithmetic){if(expanding(body,inner)===null)return null;out+=arithmetic?' true ':'__ARRAY';i=end;continue;}
   }
   groups++;out+=' ';continue;
  }
  if(char===')'){
   // No group is open: the end of a case pattern. One with wildcards (`*)`) is no command named by a glob.
   if(groups)groups--;else out=out.replace(/(^|[;\n]|\bin\s)(\s*)[^\s;'"$\\]*[*?[][^\s;'"$\\]*$/,'$1$2');
   out+=/^\s*(?:[&|;<>)\n]|\d*[<>]|$)/.test(text.slice(i+1))?' ;true ':' ;true; ';continue;}
  if(char===';'&&(next===';'||next==='&')){while(text[i+1]===';'||text[i+1]==='&')i++;out+=';';continue;}
  out+=char;
 }
 return heredocs.length?null:{flat:out,inner};
}

/** The command as flat pieces, the line itself first; null when a part is not understood. */
export function unfoldShell(command:string):string[]|null{
 if(command.length>maxLength)return null;
 const pieces:string[]=[];
 const visit=(text:string,depth:number):boolean=>{
  if(depth>maxDepth||pieces.length>200)return false;
  const level=flatten(text);
  if(!level)return false;
  pieces.push(level.flat);
  return level.inner.every(item=>visit(item,depth+1));
 };
 return visit(command,0)?pieces:null;
}
