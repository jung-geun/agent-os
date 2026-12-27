/*
 * A small TOML reader for lockfiles and manifests (uv.lock, poetry.lock, Cargo.lock, pyproject.toml, Cargo.toml). Strict on purpose:
 * anything it does not understand throws, and the file is then listed as not checked instead of being half read. Numbers and dates
 * stay text. Tables have no prototype, so a key such as `__proto__` is only a key.
 */
export type TomlValue=string|boolean|TomlValue[]|TomlTable;
export interface TomlTable {[key:string]:TomlValue}
const table=():TomlTable=>Object.create(null) as TomlTable;
export const isTable=(value:unknown):value is TomlTable=>!!value&&typeof value==='object'&&!Array.isArray(value);
const maxDepth=64;

export function parseToml(text:string):TomlTable{
 let at=0;const root=table();let current=root;
 const fail=(why:string):never=>{throw new Error('TOML '+(text.slice(0,at).split('\n').length)+'행: '+why);};
 const blanks=()=>{while(text[at]===' '||text[at]==='\t')at++;};
 const comment=()=>{if(text[at]==='#')while(at<text.length&&text[at]!=='\n')at++;};
 const skip=()=>{for(;;){const before=at;while(at<text.length&&/\s/.test(text[at]!))at++;comment();if(at===before)return;}};
 const lineEnd=()=>{blanks();comment();if(at<text.length&&text[at]!=='\n'&&text[at]!=='\r')fail('줄 끝이 아닙니다');};
 const escapes:Record<string,string>={b:'\b',t:'\t',n:'\n',f:'\f',r:'\r',e:'\u001b','"':'"','\\':'\\'};
 const basic=(multi:boolean):string=>{
  let out='';
  for(;;){
   if(at>=text.length)fail('따옴표가 닫히지 않았습니다');
   const char=text[at]!;
   if(multi?text.startsWith('"""',at):char==='"'){
    if(multi){at+=3;while(text[at]==='"'){out+='"';at++;}}else at++;
    return out;
   }
   if(char==='\n'&&!multi)fail('문자열이 줄을 넘습니다');
   if(char!=='\\'){out+=char;at++;continue;}
   const next=text[at+1]!;
   if(next==='u'||next==='U'||next==='x'){
    const size=next==='u'?4:next==='U'?8:2,hex=text.slice(at+2,at+2+size);
    if(!/^[0-9a-fA-F]+$/.test(hex)||hex.length!==size||Number.parseInt(hex,16)>0x10ffff)fail('잘못된 문자 코드');
    out+=String.fromCodePoint(Number.parseInt(hex,16));at+=2+size;continue;
   }
   if(multi&&next!==undefined&&/\s/.test(next)){at++;while(at<text.length&&/\s/.test(text[at]!))at++;continue;}
   const plain=escapes[next];if(plain===undefined)fail('알 수 없는 이스케이프');
   out+=plain;at+=2;
  }
 };
 const quoted=():string=>{
  if(text.startsWith('"""',at)){at+=3;if(text[at]==='\r')at++;if(text[at]==='\n')at++;return basic(true);}
  if(text.startsWith("'''",at)){
   at+=3;if(text[at]==='\r')at++;if(text[at]==='\n')at++;
   const end=text.indexOf("'''",at);if(end<0)fail('따옴표가 닫히지 않았습니다');
   const out=text.slice(at,end);at=end+3;return out;
  }
  if(text[at]==='"'){at++;return basic(false);}
  at++;const end=text.indexOf("'",at),line=text.indexOf('\n',at);
  if(end<0||line>=0&&line<end)fail('따옴표가 닫히지 않았습니다');
  const out=text.slice(at,end);at=end+1;return out;
 };
 const key=():string[]=>{
  const parts:string[]=[];
  for(;;){
   blanks();
   if(text[at]==='"'||text[at]==="'")parts.push(quoted());
   else{const bare=/[A-Za-z0-9_-]+/y;bare.lastIndex=at;const match=bare.exec(text);if(!match)fail('키가 필요합니다');parts.push(match![0]);at+=match![0].length;}
   blanks();if(text[at]!=='.')return parts;at++;
  }
 };
 const value=(depth:number):TomlValue=>{
  if(depth>maxDepth)fail('너무 깊습니다');
  const char=text[at];
  if(char==='"'||char==="'")return quoted();
  if(char==='['){
   at++;const list:TomlValue[]=[];
   for(;;){skip();if(text[at]===']'){at++;return list;}list.push(value(depth+1));skip();if(text[at]===','){at++;continue;}if(text[at]===']'){at++;return list;}fail('배열이 닫히지 않았습니다');}
  }
  if(char==='{'){
   at++;const out=table();
   for(;;){skip();if(text[at]==='}'){at++;return out;}const name=key();blanks();if(text[at]!=='=')fail('= 가 필요합니다');at++;blanks();assign(out,name,value(depth+1));skip();if(text[at]===','){at++;continue;}if(text[at]==='}'){at++;return out;}fail('인라인 표가 닫히지 않았습니다');}
  }
  const bare=/[A-Za-z0-9_+.:-]+(?: [0-9][0-9:.+Z-]*)?/y;bare.lastIndex=at;const match=bare.exec(text);
  if(!match)fail('값이 필요합니다');
  at+=match![0].length;
  return match![0]==='true'?true:match![0]==='false'?false:match![0];
 };
 const descend=(from:TomlTable,parts:readonly string[]):TomlTable=>{
  let into=from;
  for(const part of parts){
   let next=into[part];
   if(next===undefined)next=into[part]=table();
   if(Array.isArray(next))next=next.at(-1)!;
   if(!isTable(next))fail('표가 아닌 키를 표로 씁니다');
   into=next as TomlTable;
  }
  return into;
 };
 const assign=(into:TomlTable,parts:readonly string[],item:TomlValue)=>{
  const last=parts.at(-1)!,holder=descend(into,parts.slice(0,-1));
  if(last in holder)fail('같은 키가 두 번 나옵니다');
  holder[last]=item;
 };
 if(text.charCodeAt(0)===0xfeff)at=1;
 for(;;){
  skip();if(at>=text.length)return root;
  if(text[at]==='['){
   const list=text[at+1]==='[';at+=list?2:1;const name=key();
   if(!text.startsWith(list?']]':']',at))fail('표 이름이 닫히지 않았습니다');
   at+=list?2:1;lineEnd();
   if(!list){current=descend(root,name);continue;}
   const holder=descend(root,name.slice(0,-1)),last=name.at(-1)!,items=holder[last]??=[];
   if(!Array.isArray(items))fail('배열이 아닌 키를 배열로 씁니다');
   current=table();(items as TomlValue[]).push(current);continue;
  }
  const name=key();if(text[at]!=='=')fail('= 가 필요합니다');
  at++;blanks();assign(current,name,value(0));lineEnd();
 }
}
