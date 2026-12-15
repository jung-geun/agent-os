// PostgreSQL -> SQLite statement translation for the postgres.js-compatible facade.
// Statements are lexed into tokens, rewritten structurally and serialised with `?` placeholders.
// Constructs without an exact SQLite equivalent throw TranslateError (code 0A000) at translate time.

export class TranslateError extends Error {
 readonly code='0A000';readonly query:string;
 constructor(message:string,query:string){super(message+' (SQLite dialect layer)');this.name='TranslateError';this.query=query;}
}

type Kind='ws'|'id'|'num'|'str'|'qid'|'op'|'param'|'list';
interface Token {k:Kind;v:string;p?:number}
/** Decoding class used for result columns without a declared origin type. */
export type DecodeClass='bool'|'bigint'|'int'|'numeric'|'real'|'json'|'ts'|'array'|'bytes'|'raw';
/** Result-column hint: a known class, or a column name resolved later against the schema. */
export type Hint={cls:DecodeClass}|{name:string};
export type AdvisoryFn='pg_advisory_lock'|'pg_advisory_unlock'|'pg_advisory_xact_lock'|'pg_try_advisory_xact_lock'|'pg_try_advisory_lock'|'pg_advisory_unlock_all';
export interface AdvisoryCall {fn:AdvisoryFn;alias:string;arg:string}
export type Part=string|{param:number;list:boolean};
export interface Translation {
 kind:'query'|'noop'|'advisory'|'multi'|'raw';
 parts:Part[];
 /** Hints by output column name (only for columns whose declared type is unknown). */
 hints:Map<string,Hint>;
 advisory?:AdvisoryCall[];
 /** Statement only reads in-memory catalog emulation; may run while another chain holds the transaction. */
 catalog:boolean;
 ddl:boolean;
}

export const SCALAR='\u0001', LIST='\u0002';
const sentinel=/^[\u0001\u0002](\d+)[\u0001\u0002]/;

function lex(text:string,qmark:boolean):Token[] {
 const out:Token[]=[];let i=0,seq=0;const n=text.length;
 while(i<n){
  const c=text[i]!,rest=text.slice(i,i+3);
  if(/\s/.test(c)){let j=i+1;while(j<n&&/\s/.test(text[j]!))j++;out.push({k:'ws',v:text.slice(i,j)});i=j;continue;}
  if(rest.startsWith('--')){let j=text.indexOf('\n',i);if(j<0)j=n;out.push({k:'ws',v:text.slice(i,j)});i=j;continue;}
  if(rest.startsWith('/*')){let j=text.indexOf('*/',i+2);j=j<0?n:j+2;out.push({k:'ws',v:text.slice(i,j)});i=j;continue;}
  if(c===SCALAR||c===LIST){const m=sentinel.exec(text.slice(i))!;out.push({k:c===LIST?'list':'param',v:m[0],p:Number(m[1])});i+=m[0].length;continue;}
  if(c==="'"){let j=i+1;for(;;){if(j>=n)throw new TranslateError('Unterminated string literal',text);if(text[j]==="'"){if(text[j+1]==="'"){j+=2;continue;}break;}j++;}out.push({k:'str',v:text.slice(i,j+1)});i=j+1;continue;}
  if(c==='"'){let j=i+1;for(;;){if(j>=n)throw new TranslateError('Unterminated quoted identifier',text);if(text[j]==='"'){if(text[j+1]==='"'){j+=2;continue;}break;}j++;}out.push({k:'qid',v:text.slice(i,j+1)});i=j+1;continue;}
  if(/[A-Za-z_]/.test(c)){let j=i+1;while(j<n&&/[A-Za-z0-9_$]/.test(text[j]!))j++;out.push({k:'id',v:text.slice(i,j)});i=j;continue;}
  if(/[0-9]/.test(c)||(c==='.'&&/[0-9]/.test(text[i+1]??''))){const m=/^(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?/.exec(text.slice(i))!;out.push({k:'num',v:m[0]});i+=m[0].length;continue;}
  if(qmark&&c==='?'){const m=/^\?(\d*)/.exec(text.slice(i))!;const p=m[1]?Number(m[1])-1:seq;seq=p+1;out.push({k:'param',v:m[0],p});i+=m[0].length;continue;}
  if(qmark&&c==='$'&&/[0-9]/.test(text[i+1]??'')){const m=/^\$(\d+)/.exec(text.slice(i))!;out.push({k:'param',v:m[0],p:Number(m[1])-1});i+=m[0].length;continue;}
  const op=['->>','<=>','#>>','!~*','::','->','<>','!=','<=','>=','||','?|','?&','@>','<@','#>','~*','!~','&&'].find(o=>text.startsWith(o,i));
  if(op){out.push({k:'op',v:op});i+=op.length;continue;}
  out.push({k:'op',v:c});i++;
 }
 return out;
}
const serialize=(t:Token[])=>t.map(x=>x.v).join('');
const up=(t:Token|undefined)=>t&&t.k==='id'?t.v.toUpperCase():'';
const isOp=(t:Token|undefined,v:string)=>!!t&&t.k==='op'&&t.v===v;
function nx(t:Token[],i:number){for(let j=i+1;j<t.length;j++)if(t[j]!.k!=='ws')return j;return -1;}
function pv(t:Token[],i:number){for(let j=i-1;j>=0;j--)if(t[j]!.k!=='ws')return j;return -1;}
function closeOf(t:Token[],i:number,q:string){const open=t[i]!.v,close=open==='('?')':']';let d=0;for(let j=i;j<t.length;j++){if(isOp(t[j],open))d++;else if(isOp(t[j],close)&&--d===0)return j;}throw new TranslateError('Unbalanced '+open,q);}
function openOf(t:Token[],i:number,q:string){const close=t[i]!.v,open=close===')'?'(':'[';let d=0;for(let j=i;j>=0;j--){if(isOp(t[j],close))d++;else if(isOp(t[j],open)&&--d===0)return j;}throw new TranslateError('Unbalanced '+close,q);}
const NOT_FUNCTION=new Set(['AND','OR','NOT','IN','EXISTS','ON','WHERE','VALUES','AS','SELECT','FROM','JOIN','WHEN','THEN','ELSE','CASE','END','IS','NULL','LIKE','ILIKE','BETWEEN','SET','RETURNING','USING','BY','HAVING','LIMIT','OFFSET','UNION','ALL','ANY','DISTINCT','INTO','WITH','RECURSIVE','MATERIALIZED','LATERAL','INTERSECT','EXCEPT','CONFLICT','DO','UPDATE','INSERT','DELETE']);
const PRIMARY=new Set<Kind>(['id','qid','param','list','str','num']);
function dots(t:Token[],s:number){for(;;){const d=pv(t,s);if(d>=0&&isOp(t[d],'.')){const q=pv(t,d);if(q>=0&&(t[q]!.k==='id'||t[q]!.k==='qid')){s=q;continue;}}return s;}}
/** Start index of the primary expression ending at token e (function call, parenthesised expression, dotted name, literal). */
function primaryStart(t:Token[],e:number,q:string):number {
 const tok=t[e]!;
 if(isOp(tok,')')||isOp(tok,']')){
  let o=openOf(t,e,q);const p=pv(t,o);
  if(p>=0&&t[p]!.k==='id'){const name=up(t[p]);
   if(name==='FILTER'||name==='OVER'){const before=pv(t,p);return before>=0&&isOp(t[before],')')?primaryStart(t,before,q):p;}
   if(name==='ARRAY'||!NOT_FUNCTION.has(name))o=dots(t,p);
  }
  return o;
 }
 if(PRIMARY.has(tok.k))return tok.k==='id'||tok.k==='qid'?dots(t,e):e;
 throw new TranslateError('Cannot determine operand before '+JSON.stringify(serialize(t.slice(e,e+4))),q);
}
/** Like primaryStart, but includes left-associative `->` chains (`a->'b'->'c'`). */
function chainStart(t:Token[],e:number,q:string){let s=primaryStart(t,e,q);for(;;){const p=pv(t,s);if(p>=0&&(isOp(t[p],'->')||isOp(t[p],'#>'))){s=primaryStart(t,pv(t,p),q);continue;}return s;}}
/** End index of the primary expression starting at token s. */
function primaryEnd(t:Token[],s:number,q:string):number {
 const tok=t[s]!;
 if(isOp(tok,'('))return closeOf(t,s,q);
 if(tok.k==='id'&&up(tok)==='ARRAY'){const b=nx(t,s);if(b>=0&&isOp(t[b],'['))return closeOf(t,b,q);}
 if(tok.k==='id'||tok.k==='qid'){let e=s;for(;;){const d=nx(t,e);if(d>=0&&isOp(t[d],'.')){e=nx(t,d);continue;}const c=nx(t,e);if(c>=0&&isOp(t[c],'(')&&!NOT_FUNCTION.has(up(t[e])))return closeOf(t,c,q);return e;}}
 if(PRIMARY.has(tok.k))return s;
 throw new TranslateError('Cannot determine operand after '+JSON.stringify(serialize(t.slice(s,s+4))),q);
}
const L=(text:string)=>lex(text,false);
function replace(t:Token[],s:number,e:number,repl:Token[]){t.splice(s,e-s+1,...repl);}

const INTERVAL_UNITS:Record<string,number>={millisecond:1,milliseconds:1,ms:1,second:1000,seconds:1000,sec:1000,secs:1000,s:1000,minute:60000,minutes:60000,min:60000,mins:60000,hour:3600000,hours:3600000,h:3600000,day:86400000,days:86400000,week:604800000,weeks:604800000};
function intervalMs(literal:string,q:string){
 const body=literal.slice(1,-1).replaceAll("''","'").trim().toLowerCase();const re=/(-?\d+(?:\.\d+)?)\s*([a-z]+)/gy;let total=0,m:RegExpExecArray|null,consumed=0;
 while((m=re.exec(body))){const unit=INTERVAL_UNITS[m[2]!];if(unit===undefined)throw new TranslateError('Unsupported interval unit '+m[2],q);total+=Number(m[1])*unit;consumed=re.lastIndex;while(body[re.lastIndex]===' ')re.lastIndex++;}
 if(!body||consumed!==body.length)throw new TranslateError('Unsupported interval literal '+literal,q);
 return total;
}

const CAST_TYPES=new Map<string,'int'|'text'|'real'|'json'|'strip'|'bool'|'ts'>([
 ['int','int'],['integer','int'],['int4','int'],['int2','int'],['smallint','int'],['bigint','int'],['int8','int'],
 ['text','text'],['varchar','text'],['character varying','text'],['char','text'],['name','text'],['citext','text'],
 ['numeric','real'],['decimal','real'],['real','real'],['double precision','real'],['float4','real'],['float8','real'],
 ['jsonb','json'],['json','json'],['uuid','strip'],['boolean','bool'],['bool','bool'],
 ['timestamptz','ts'],['timestamp','ts'],['timestamp with time zone','ts'],['timestamp without time zone','ts'],
]);
function readType(t:Token[],i:number,q:string):{name:string;end:number;array:boolean} {
 let j=nx(t,i);if(j<0||t[j]!.k!=='id')throw new TranslateError('Malformed cast',q);
 let name=t[j]!.v.toLowerCase(),end=j;
 const follow=(words:string[])=>{let k=end;for(const w of words){const m=nx(t,k);if(m<0||t[m]!.v.toLowerCase()!==w)return false;k=m;}end=k;return true;};
 if(name==='double')follow(['precision'])&&(name='double precision');
 else if(name==='character')follow(['varying'])&&(name='character varying');
 else if(name==='timestamp'){if(follow(['with','time','zone']))name='timestamp with time zone';else if(follow(['without','time','zone']))name='timestamp without time zone';}
 let m=nx(t,end);if(m>=0&&isOp(t[m],'(')){end=closeOf(t,m,q);m=nx(t,end);}
 let array=false;while(m>=0&&isOp(t[m],'[')){const c=nx(t,m);if(c<0||!isOp(t[c],']'))break;end=c;array=true;m=nx(t,end);}
 return {name,end,array};
}
const CAST_HINT:Record<string,DecodeClass>={int:'int',text:'raw',real:'numeric',json:'json',strip:'raw',bool:'bool',ts:'ts'};
function castClass(name:string,array:boolean):DecodeClass|undefined{
 if(array)return 'array';const kind=CAST_TYPES.get(name);if(!kind)return undefined;
 if(name==='bigint'||name==='int8')return 'bigint';if(name==='real'||name==='double precision'||name==='float4'||name==='float8')return 'real';return CAST_HINT[kind];
}

const JSON_FUNCTIONS=new Set(['JSONB_BUILD_OBJECT','JSON_BUILD_OBJECT','JSONB_AGG','JSON_AGG','JSON_OBJECT','JSON_ARRAY','JSON_GROUP_ARRAY','JSON_GROUP_OBJECT','JSONB_OBJECT_AGG','JSON_OBJECT_AGG','TO_JSONB','TO_JSON','JSON','JSONB','JSONB_SET','JSON_SET','JSON_PATCH','JSON_QUOTE','ROW_TO_JSON','JSONB_BUILD_ARRAY','JSON_BUILD_ARRAY']);
const BOOL_FUNCTIONS=new Set(['BOOL_OR','BOOL_AND','EVERY','PG_TRY_ADVISORY_XACT_LOCK','PG_TRY_ADVISORY_LOCK','PG_ADVISORY_UNLOCK']);
const TS_FUNCTIONS=new Set(['NOW','CLOCK_TIMESTAMP','STATEMENT_TIMESTAMP','TRANSACTION_TIMESTAMP']);
const FIRST_ARG_FUNCTIONS=new Set(['COALESCE','MAX','MIN','GREATEST','LEAST','NULLIF','FIRST_VALUE','LAST_VALUE','LAG','LEAD','ANY_VALUE']);
const COMPARISON=new Set(['=','<>','!=','<','>','<=','>=','?','?|','?&','@>','<@','~','~*','!~','!~*']);
const BOOL_WORDS=new Set(['IS','IN','LIKE','ILIKE','BETWEEN','AND','OR','NOT','EXISTS']);

function splitTop(t:Token[],s:number,e:number):[number,number][] {
 const out:[number,number][]=[];let d=0,start=s;
 for(let i=s;i<=e;i++){const x=t[i]!;if(isOp(x,'(')||isOp(x,'['))d++;else if(isOp(x,')')||isOp(x,']'))d--;else if(d===0&&isOp(x,',')){out.push([start,i-1]);start=i+1;}}
 out.push([start,e]);return out;
}
function trim(t:Token[],s:number,e:number):[number,number]{while(s<=e&&t[s]!.k==='ws')s++;while(e>=s&&t[e]!.k==='ws')e--;return [s,e];}
/** Infer the PostgreSQL result type of a select-list expression. */
function exprHint(t:Token[],s0:number,e0:number):Hint|undefined {
 let [s,e]=trim(t,s0,e0);if(s>e)return undefined;
 while(isOp(t[s],'(')&&closeOf(t,s,'')===e){const first=nx(t,s);if(up(t[first])==='SELECT')return selectHint(t,first,e-1);[s,e]=trim(t,s+1,e-1);}
 // Top-level scan (outside parentheses and CASE).
 let d=0,cas=0,lastCast:{name:string;array:boolean}|undefined,arrow:string|undefined,interval=false,bool=false;
 for(let i=s;i<=e;i++){const x=t[i]!;
  if(isOp(x,'(')||isOp(x,'['))d++;else if(isOp(x,')')||isOp(x,']'))d--;
  else if(d===0){const w=up(x);
   if(w==='CASE')cas++;else if(w==='END')cas--;
   else if(cas===0){
    if(x.k==='op'&&x.v==='::'){const ty=readType(t,i,'');lastCast={name:ty.name,array:ty.array};i=ty.end;continue;}
    if(x.k==='op'&&COMPARISON.has(x.v))bool=true;
    if(BOOL_WORDS.has(w))bool=true;
    if(x.k==='op'&&(x.v==='->'||x.v==='->>'))arrow=x.v;
    if(w==='INTERVAL')interval=true;
    if(x.k==='op'&&!['->','->>','::','.'].includes(x.v))lastCast=undefined,arrow=arrow&&undefined;
   }
  }
 }
 if(lastCast){const cls=castClass(lastCast.name,lastCast.array);if(cls)return {cls};}
 if(bool)return {cls:'bool'};
 if(arrow)return arrow==='->'?{cls:'json'}:{cls:'raw'};
 if(interval)return {cls:'ts'};
 const w=up(t[s]);
 if(w==='TRUE'||w==='FALSE')return {cls:'bool'};
 if(w==='CASE'){
  let depth=0;for(let i=s;i<=e;i++){const x=t[i]!;if(isOp(x,'('))depth++;else if(isOp(x,')'))depth--;else if(depth===0&&(up(x)==='THEN'||up(x)==='ELSE')){let j=i+1,dd=0;for(;j<=e;j++){const y=t[j]!;if(isOp(y,'('))dd++;else if(isOp(y,')'))dd--;else if(dd===0&&['WHEN','ELSE','END'].includes(up(y)))break;}const h=exprHint(t,i+1,j-1);if(h&&!('cls' in h&&h.cls==='raw'&&up(t[nx(t,i)])==='NULL'))return h;}}
  return undefined;
 }
 if(t[s]!.k==='id'){const open=nx(t,s);
  if(open>=0&&open<=e&&isOp(t[open],'(')){const close=closeOf(t,open,'');let tail=nx(t,close);
   if(tail>=0&&tail<=e&&(up(t[tail])==='FILTER'||up(t[tail])==='OVER')){const o=nx(t,tail);tail=o>=0&&isOp(t[o],'(')?nx(t,closeOf(t,o,'')):tail;}
   if(tail<0||tail>e){
    if(JSON_FUNCTIONS.has(w))return {cls:'json'};if(w==='ARRAY_AGG')return {cls:'array'};if(BOOL_FUNCTIONS.has(w))return {cls:'bool'};if(TS_FUNCTIONS.has(w))return {cls:'ts'};
    if(FIRST_ARG_FUNCTIONS.has(w)){const [a,b]=splitTop(t,open+1,close-1)[0]!;const inner=exprHint(t,a,b);if(inner)return inner;}
    return undefined;
   }
  }
  const end=primaryEnd(t,s,'');if(end===e){let last=e;while(t[last]!.k!=='id'&&t[last]!.k!=='qid'&&last>s)last--;const v=t[last]!.v;return {name:v.startsWith('"')?v.slice(1,-1).replaceAll('""','"'):v};}
 }
 if(t[s]!.k==='num'&&s===e)return undefined;
 return undefined;
}
function selectHint(t:Token[],selectIndex:number,end:number):Hint|undefined{const items=selectItems(t,selectIndex,end);return items[0]?.hint;}
interface Item {name?:string;hint?:Hint;start?:number;end?:number;aliased?:boolean}
function selectItems(t:Token[],start:number,end:number):Item[] {
 // start is the SELECT/RETURNING keyword; list runs until a top-level clause keyword.
 let s=nx(t,start);if(up(t[s])==='DISTINCT'||up(t[s])==='ALL'){s=nx(t,s);if(isOp(t[s],'(')&&up(t[pv(t,s)])!=='ALL')s=nx(t,closeOf(t,s,''));}
 let d=0,e=end;
 for(let i=s;i<=end;i++){const x=t[i]!;if(isOp(x,'(')||isOp(x,'['))d++;else if(isOp(x,')')||isOp(x,']'))d--;else if(d===0&&(['FROM','WHERE','GROUP','ORDER','LIMIT','UNION','INTERSECT','EXCEPT','HAVING','WINDOW','OFFSET','INTO','ON'].includes(up(x))||isOp(x,';'))){e=i-1;break;}if(d<0){e=i-1;break;}}
 return splitTop(t,s,e).map(([a,b])=>{
  [a,b]=trim(t,a,b);if(a>b)return {};
  if(isOp(t[b],'*'))return {};
  let name:string|undefined,exprEnd=b,aliased=false;const last=t[b]!,before=pv(t,b);
  if((last.k==='id'||last.k==='qid')&&before>=a){
   if(up(t[before])==='AS'){name=last.v;exprEnd=pv(t,before);aliased=true;}
   else if(t[before]!.k==='id'||t[before]!.k==='qid'||isOp(t[before],')')||t[before]!.k==='str'||t[before]!.k==='num'||t[before]!.k==='param'){if(!isOp(t[before],'.')&&!NOT_FUNCTION.has(up(last))&&!['TRUE','FALSE'].includes(up(last))){name=last.v;exprEnd=before;aliased=true;}}
  }
  const hint=exprHint(t,a,exprEnd);
  if(!name){const pg=pgName(t,a,exprEnd);if(pg!=='?column?')name=pg;}
  if(name?.startsWith('"'))name=name.slice(1,-1).replaceAll('""','"');
  return {name,hint,start:a,end:b,aliased};
 });
}
const PG_TYPE_NAMES:Record<string,string>={int:'int4',integer:'int4',int4:'int4',bigint:'int8',int8:'int8',smallint:'int2',int2:'int2',boolean:'bool',bool:'bool','double precision':'float8',float8:'float8',real:'float4',float4:'float4','character varying':'varchar',timestamp:'timestamp','timestamp with time zone':'timestamptz','timestamp without time zone':'timestamp'};
/** PostgreSQL's name for an unaliased select-list expression (FigureColname). */
function pgName(t:Token[],s0:number,e0:number):string {
 let [s,e]=trim(t,s0,e0);if(s>e)return '?column?';
 while(isOp(t[s],'(')&&closeOf(t,s,'')===e){const first=nx(t,s);if(up(t[first])==='SELECT'){const items=selectItems(t,first,e-1);return items[0]?.name??'?column?';}[s,e]=trim(t,s+1,e-1);}
 let d=0,cas=0,cast=-1,operator=false;
 for(let i=s;i<=e;i++){const x=t[i]!;
  if(isOp(x,'(')||isOp(x,'['))d++;else if(isOp(x,')')||isOp(x,']'))d--;
  else if(d===0){const w=up(x);if(w==='CASE')cas++;else if(w==='END')cas--;
   else if(cas===0){if(isOp(x,'::')){cast=i;i=readType(t,i,'').end;continue;}if((x.k==='op'&&x.v!=='.')||BOOL_WORDS.has(w)&&w!=='EXISTS'||(w==='EXISTS'&&i!==s))operator=true;}}
 }
 if(cast>=0&&!operator){const inner=pgName(t,s,pv(t,cast));if(inner!=='?column?')return inner;const ty=readType(t,cast,'');return ty.array?'_'+(PG_TYPE_NAMES[ty.name]??ty.name):PG_TYPE_NAMES[ty.name]??ty.name;}
 if(operator)return '?column?';
 const w=up(t[s]);
 if(w==='CASE')return 'case';if(w==='EXISTS')return 'exists';if(w==='ARRAY')return 'array';if(w==='ROW')return 'row';if(w==='TRUE'||w==='FALSE')return 'bool';
 if(t[s]!.k==='id'||t[s]!.k==='qid'){
  const end=primaryEnd(t,s,'');
  if(end===e||((up(t[nx(t,end)])==='FILTER'||up(t[nx(t,end)])==='OVER')&&isOp(t[e],')'))){
   const open=nx(t,s);let last=s;for(let i=s;i<=end&&!isOp(t[i],'(');i++)if(t[i]!.k==='id'||t[i]!.k==='qid')last=i;
   const v=t[last]!.v,unquoted=v.startsWith('"')?v.slice(1,-1).replaceAll('""','"'):v;
   return isOp(t[open],'(')&&open<=end?unquoted.toLowerCase():unquoted;
  }
 }
 return '?column?';
}
/** Alias unaliased select/RETURNING expressions with PostgreSQL's column names (SQLite would use the expression text). */
function pgAliases(t:Token[]) {
 const inserts:[number,string][]=[];
 for(let i=0;i<t.length;i++){const w=up(t[i]);if(w!=='SELECT'&&w!=='RETURNING')continue;
  for(const item of selectItems(t,i,t.length-1)){
   if(item.aliased||!item.name||item.end===undefined||item.start===undefined)continue;
   const plain=serialize(t.slice(item.start,item.end+1)).replace(/\s+/g,'');const lastPart=plain.split('.').at(-1)!;
   if(lastPart===item.name||lastPart==='"'+item.name.replaceAll('"','""')+'"')continue;
   inserts.push([item.end+1,' AS "'+item.name.replaceAll('"','""')+'"']);
  }
 }
 for(const [at,text] of inserts.sort((x,y)=>y[0]-x[0]))t.splice(at,0,...L(text));
}
function outputHints(t:Token[]):Map<string,Hint> {
 const hints=new Map<string,Hint>();let d=0,select=-1,returning=-1;const first=up(t[nx(t,-1)]);
 for(let i=0;i<t.length;i++){const x=t[i]!;if(isOp(x,'('))d++;else if(isOp(x,')'))d--;else if(d===0){const w=up(x);if(w==='SELECT'&&select<0&&first!=='INSERT')select=i;if(w==='RETURNING')returning=i;}}
 const at=returning>=0?returning:select;if(at<0)return hints;
 for(const item of selectItems(t,at,t.length-1))if(item.name&&item.hint)hints.set(item.name,item.hint);
 return hints;
}

const UNSUPPORTED:[RegExp,string][]=[
 [/^(SIMILARITY|WORD_SIMILARITY|UNNEST|TO_CHAR|ROW_TO_JSON|GENERATE_SERIES|REGEXP_REPLACE|REGEXP_MATCH|REGEXP_MATCHES|STRING_TO_ARRAY|ARRAY_LENGTH|CARDINALITY|ARRAY_APPEND|ARRAY_REMOVE|JSONB_OBJECT_KEYS|JSONB_EACH|JSONB_EACH_TEXT|JSONB_STRIP_NULLS|JSONB_PATH_QUERY|DATE_TRUNC|DATE_PART|MAKE_INTERVAL|AGE|TO_TIMESTAMP|SPLIT_PART|POSITION|RIGHT|MD5|DIGEST|ENCODE|DECODE|SET_CONFIG|CURRENT_SETTING|TXID_CURRENT|PG_SLEEP)$/,'function'],
];

/** Translate one PostgreSQL statement (with SCALAR/LIST sentinels or `?`/`$n` placeholders).
 * `jsonColumns`: column names declared jsonb/json/array in any table; `||` on them is rejected, never run as text concatenation. */
export function translate(source:string,qmark=false,jsonColumns:ReadonlySet<string>=new Set()):Translation {
 const t=lex(source,qmark),q=source;
 const first=nx(t,-1),head=up(t[first]);
 const empty={parts:[] as Part[],hints:new Map<string,Hint>(),catalog:false,ddl:false};
 if(first<0)return {kind:'noop',...empty};
 // Multi-statement text is executed verbatim (migration files, operational SQL).
 for(let i=0;i<t.length;i++)if(isOp(t[i],';')&&nx(t,i)>=0)return {kind:'multi',...empty,parts:[source],ddl:true};
 if(['CREATE','ALTER','DROP','PRAGMA','VACUUM','REINDEX','ANALYZE','ATTACH','DETACH','BEGIN','COMMIT','ROLLBACK','SAVEPOINT','RELEASE','END'].includes(head))return {kind:'raw',...empty,parts:partsOf(t),ddl:['CREATE','ALTER','DROP'].includes(head)};
 if(head==='SET'||head==='LOCK'||head==='RESET'||head==='DISCARD')return {kind:'noop',...empty};
 const advisory=advisoryCalls(t,q);
 if(advisory)return {kind:'advisory',...empty,hints:new Map(),advisory};
 pgAliases(t);
 const hints=outputHints(t);
 let catalog=false;

 for(let i=0;i<t.length;i++){
  const x=t[i]!,w=up(x);
  // Row locks are unnecessary: SQLite transactions are fully serialised by the facade.
  if(w==='FOR'){const a=nx(t,i),b=nx(t,a);const aw=up(t[a]),bw=up(t[b]);
   let end=-1;if(aw==='UPDATE'||aw==='SHARE')end=a;else if(aw==='NO'&&bw==='KEY'&&up(t[nx(t,b)])==='UPDATE')end=nx(t,b);else if(aw==='KEY'&&bw==='SHARE')end=b;
   if(end>=0){let m=nx(t,end);if(up(t[m])==='OF'){end=m;for(;;){end=primaryEnd(t,nx(t,end),q);const c=nx(t,end);if(c>=0&&isOp(t[c],',')){end=c;continue;}break;}m=nx(t,end);}
    if(up(t[m])==='NOWAIT')end=m;else if(up(t[m])==='SKIP'&&up(t[nx(t,m)])==='LOCKED')end=nx(t,m);
    const s=pv(t,i)+1;replace(t,s,end,[]);i=s-1;continue;}
  }
 }
 // Casts (bind tighter than every other operator).
 for(let i=0;i<t.length;i++){
  if(!isOp(t[i],'::'))continue;
  const ty=readType(t,i,q),opEnd=pv(t,i),opStart=primaryStart(t,opEnd,q),operand=t.slice(opStart,opEnd+1),lit=operand.length===1&&operand[0]!.k==='str';
  let repl:Token[];
  if(ty.array)repl=operand;
  else {const kind=CAST_TYPES.get(ty.name);
   if(!kind)throw new TranslateError('Unsupported cast ::'+ty.name,q);
   if(kind==='strip')repl=operand;
   else if(kind==='int')repl=[...L('CAST('),...operand,...L(' AS INTEGER)')];
   else if(kind==='text')repl=lit?operand:[...L('CAST('),...operand,...L(' AS TEXT)')];
   else if(kind==='real')repl=[...L('CAST('),...operand,...L(' AS REAL)')];
   else if(kind==='json')repl=lit||operand[0]!.k==='param'&&operand.length===1?[...L('json('),...operand,...L(')')]:operand;
   else if(kind==='bool'){const v=lit?operand[0]!.v.slice(1,-1).toLowerCase():'';repl=lit?L(['t','true','yes','on','1'].includes(v)?'1':'0'):operand;}
   else repl=[...L('aos_timestamptz('),...operand,...L(')')];
  }
  replace(t,opStart,ty.end,repl);i=opStart+repl.length-1;
 }
 for(let i=0;i<t.length;i++){
  const x=t[i]!,w=up(x);
  if(x.k==='id'){
   for(const [re,what] of UNSUPPORTED)if(re.test(w)&&isOp(t[nx(t,i)],'('))throw new TranslateError('Unsupported '+what+' '+x.v+'()',q);
   if(w==='ILIKE'){t[i]={k:'id',v:'LIKE'};continue;}
   if(w==='DISTINCT'&&up(t[nx(t,i)])==='ON')throw new TranslateError('Unsupported DISTINCT ON',q);
   if(w==='IS'){const a=nx(t,i),notTok=up(t[a])==='NOT',b=notTok?nx(t,a):a;if(up(t[b])==='DISTINCT'&&up(t[nx(t,b)])==='FROM'){replace(t,i,nx(t,b),L(notTok?'IS':'IS NOT'));continue;}}
   if(w==='CURRENT_TIMESTAMP'||w==='LOCALTIMESTAMP'){t[i]={k:'id',v:'now()'};continue;}
   if(w==='CURRENT_DATE'||w==='CURRENT_TIME')throw new TranslateError('Unsupported '+x.v,q);
   if(w==='PG_STAT_ACTIVITY'){const alias=nx(t,i),hasAlias=t[alias]?.k==='id'&&!NOT_FUNCTION.has(up(t[alias]))&&!['WHERE','GROUP','ORDER','LIMIT'].includes(up(t[alias]));
    const repl=L("(SELECT json_extract(value,'$.datname') AS datname,json_extract(value,'$.wait_event') AS wait_event,json_extract(value,'$.pid') AS pid FROM json_each(aos_pg_stat_activity()))"+(hasAlias?'':' AS aos_activity'));replace(t,i,i,repl);i+=repl.length-1;catalog=true;continue;}
   const open=nx(t,i);
   if(open>=0&&isOp(t[open],'(')&&!isOp(t[pv(t,i)],'.')){
    const rename:Record<string,string>={BOOL_OR:'max',BOOL_AND:'min',EVERY:'min',JSONB_BUILD_OBJECT:'json_object',JSON_BUILD_OBJECT:'json_object',JSONB_BUILD_ARRAY:'json_array',JSON_BUILD_ARRAY:'json_array',JSONB_AGG:'json_group_array',JSON_AGG:'json_group_array',ARRAY_AGG:'json_group_array',JSONB_OBJECT_AGG:'json_group_object',JSON_OBJECT_AGG:'json_group_object',JSONB_TYPEOF:'json_type',JSON_TYPEOF:'json_type',JSONB_ARRAY_LENGTH:'json_array_length',TO_JSONB:'json_quote',TO_JSON:'json_quote',STRPOS:'instr',STRING_AGG:'group_concat',CHAR_LENGTH:'length',CHARACTER_LENGTH:'length',CLOCK_TIMESTAMP:'aos_clock',STATEMENT_TIMESTAMP:'now',TRANSACTION_TIMESTAMP:'now'};
    if(rename[w]){t[i]={k:'id',v:rename[w]};continue;}
    if(w==='CURRENT_DATABASE'){replace(t,i,closeOf(t,open,q),L("'main'"));catalog=true;continue;}
    if(w==='JSONB_ARRAY_ELEMENTS'||w==='JSONB_ARRAY_ELEMENTS_TEXT'||w==='JSON_ARRAY_ELEMENTS'||w==='JSON_ARRAY_ELEMENTS_TEXT'){
     const before=up(t[pv(t,i)]);if(before!=='FROM'&&before!=='JOIN'&&!isOp(t[pv(t,i)],','))throw new TranslateError('Unsupported set-returning '+x.v+'() outside FROM (use json_each)',q);
     const after=nx(t,closeOf(t,open,q));const alias=up(t[after])==='AS'?nx(t,after):after;if(alias>=0&&t[alias]!.k==='id'&&isOp(t[nx(t,alias)],'('))throw new TranslateError('Unsupported column alias list on '+x.v+'()',q);
     t[i]={k:'id',v:'json_each'};continue;}
    if(w==='JSONB_SET'){const close=closeOf(t,open,q),args=splitTop(t,open+1,close-1);const path=args[1]&&trim(t,args[1][0],args[1][1]);
     if(!path||path[0]!==path[1]||t[path[0]]!.k!=='str')throw new TranslateError('jsonb_set requires a literal path',q);
     const keys=t[path[0]]!.v.slice(1,-1).replace(/^\{|\}$/g,'').split(',').map(k=>k.trim());if(args.length>3)throw new TranslateError('jsonb_set create_missing argument unsupported',q);
     t[path[0]]={k:'str',v:"'$"+keys.map(k=>/^\d+$/.test(k)?'['+k+']':'.'+(/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)?k:'"'+k.replaceAll('"','\\"')+'"')).join('').replaceAll("'","''")+"'"};t[i]={k:'id',v:'json_set'};continue;}
    if(w==='LEFT'){const close=closeOf(t,open,q);if(up(t[pv(t,i)])!=='JOIN'){const args=splitTop(t,open+1,close-1);if(args.length===2){replace(t,i,close,[...L('substr('),...t.slice(args[0]![0],args[0]![1]+1),...L(',1,'),...t.slice(args[1]![0],args[1]![1]+1),...L(')')]);}continue;}}
   }
  }
  if(x.k==='op'){
   if(['<=>','@>','<@','#>','#>>','~*','!~','!~*','&&'].includes(x.v))throw new TranslateError('Unsupported operator '+x.v,q);
   if(x.v==='~'&&pv(t,i)>=0&&!['(',',','='].includes(t[pv(t,i)]!.v))throw new TranslateError('Unsupported regex operator ~',q);
  }
 }
 // LATERAL single-row subqueries -> rowid join.
 for(let i=0;i<t.length;i++){
  if(up(t[i])!=='LATERAL')continue;
  const join=pv(t,i);if(up(t[join])!=='JOIN')throw new TranslateError('Unsupported LATERAL form',q);
  const open=nx(t,i);if(!isOp(t[open],'('))throw new TranslateError('Unsupported LATERAL function',q);
  const close=closeOf(t,open,q),alias=nx(t,close),on=nx(t,alias),tru=nx(t,on);
  if(t[alias]?.k!=='id'||up(t[on])!=='ON'||up(t[tru])!=='TRUE')throw new TranslateError('Unsupported LATERAL join (expected `(...) alias ON true`)',q);
  const inner=t.slice(open+1,close),sel=nx(inner,-1);if(up(inner[sel])!=='SELECT')throw new TranslateError('Unsupported LATERAL body',q);
  let d=0,from=-1,limit=-1;for(let k=0;k<inner.length;k++){const y=inner[k]!;if(isOp(y,'('))d++;else if(isOp(y,')'))d--;else if(d===0){if(up(y)==='FROM'&&from<0)from=k;if(up(y)==='LIMIT')limit=k;if(['JOIN','GROUP','HAVING','UNION','DISTINCT'].includes(up(y))||(from>=0&&isOp(y,',')))throw new TranslateError('Unsupported LATERAL body (single table only)',q);}}
  if(from<0||limit<0||serialize(inner.slice(limit)).replace(/\s+/g,' ').trim().toUpperCase()!=='LIMIT 1')throw new TranslateError('Unsupported LATERAL body (requires FROM table ... LIMIT 1)',q);
  const items=splitTop(inner,sel+1,from-1).map(([a,b])=>serialize(inner.slice(a,b+1)).trim());
  if(!items.every(item=>item==='*'||/^[A-Za-z_][A-Za-z0-9_]*$/.test(item)))throw new TranslateError('Unsupported LATERAL select list (columns or * only)',q);
  const table=nx(inner,from);let innerAlias=nx(inner,table);if(up(inner[innerAlias])==='AS')innerAlias=nx(inner,innerAlias);
  const tableName=inner[table]!.v,qualifier=inner[innerAlias]?.k==='id'&&!['WHERE','ORDER','LIMIT'].includes(up(inner[innerAlias]))?inner[innerAlias]!.v:tableName;
  const repl=L(tableName+' '+t[alias]!.v+' ON '+t[alias]!.v+'.rowid=(SELECT '+qualifier+'.rowid '+serialize(inner.slice(from))+')');
  replace(t,i,tru,repl);
 }
 // Interval arithmetic -> aos_ts_add(timestamp, milliseconds).
 for(let i=0;i<t.length;i++){
  if(up(t[i])!=='INTERVAL'||t[nx(t,i)]?.k!=='str')continue;
  const lit=nx(t,i),ms=intervalMs(t[lit]!.v,q);let p=pv(t,i),factor:Token[]=[];
  if(isOp(t[p],'*')){const fe=pv(t,p),fs=primaryStart(t,fe,q);factor=t.slice(fs,fe+1);p=pv(t,fs);}
  if(!isOp(t[p],'+')&&!isOp(t[p],'-'))throw new TranslateError('Unsupported interval expression',q);
  const le=pv(t,p),ls=primaryStart(t,le,q),sign=t[p]!.v==='-'?'-':'';
  const amount=factor.length?[...L(sign+'('),...factor,...L(')*'+ms)]:L(sign+String(ms));
  const repl=[...L('aos_ts_add('),...t.slice(ls,le+1),...L(','),...amount,...L(')')];replace(t,ls,lit,repl);i=ls+repl.length-1;
 }
 // = ANY(array) / <> ALL(array).
 for(let i=0;i<t.length;i++){
  const w=up(t[i]);if(w!=='ANY'&&w!=='ALL')continue;const open=nx(t,i);if(!isOp(t[open],'('))continue;
  const op=pv(t,i),close=closeOf(t,open,q),opv=t[op]?.v;
  const negate=w==='ALL'&&(opv==='<>'||opv==='!=');if(!(w==='ANY'&&opv==='=')&&!negate)throw new TranslateError('Unsupported '+opv+' '+w+'()',q);
  const [a,b]=trim(t,open+1,close-1);const inner=t.slice(a,b+1);let body:Token[];
  if(inner.length===1&&inner[0]!.k==='param')body=[...L('('),{k:'list',v:inner[0]!.v,p:inner[0]!.p},...L(')')];
  else if(up(inner[0])==='ARRAY'&&isOp(inner[nx(inner,0)],'[')){const ob=nx(inner,0);body=[...L('('),...inner.slice(ob+1,closeOf(inner,ob,q)),...L(')')];}
  else if(up(inner[0])==='SELECT')body=[...L('('),...inner,...L(')')];
  else body=[...L('(SELECT value FROM json_each('),...inner,...L('))')];
  replace(t,op,close,[...L((t[op-1]?.k==='ws'?'':' ')+(negate?'NOT IN ':'IN ')),...body]);i=op;
 }
 // jsonb ->> (PostgreSQL text semantics) and ? / ?| / ?& existence operators.
 for(let i=0;i<t.length;i++){
  const x=t[i]!;if(x.k!=='op')continue;
  if(x.v==='->>'||(!qmark&&(x.v==='?'||x.v==='?|'||x.v==='?&'))){
   const ls=chainStart(t,pv(t,i),q),rs=nx(t,i),re=primaryEnd(t,rs,q);
   let right=t.slice(rs,re+1);
   if(up(right[0])==='ARRAY'){const ob=nx(right,0);right=[...L('json_array('),...right.slice(ob+1,closeOf(right,ob,q)),...L(')')];}
   const fn=x.v==='->>'?'aos_jsonb_text':x.v==='?'?'aos_jsonb_exists':x.v==='?|'?'aos_jsonb_exists_any':'aos_jsonb_exists_all';
   const repl=[...L(fn+'('),...t.slice(ls,pv(t,i)+1),...L(','),...right,...L(')')];replace(t,ls,re,repl);i=ls-1;
  }
 }
 // ARRAY[...] literals outside ANY()/?| have no SQLite equivalent.
 for(let i=0;i<t.length;i++)if(up(t[i])==='ARRAY'&&isOp(t[nx(t,i)],'['))throw new TranslateError('Unsupported ARRAY[] literal',q);
 // jsonb concatenation would silently become text concatenation.
 for(let i=0;i<t.length;i++){
  if(!isOp(t[i],'||'))continue;
  const left=t.slice(chainStart(t,pv(t,i),q),i),rs=nx(t,i),right=t.slice(rs,primaryEnd(t,rs,q)+1);
  const jsonish=(side:Token[])=>{let d=0;for(const y of side){if(isOp(y,'('))d++;else if(isOp(y,')'))d--;else if(d===0&&((y.k==='op'&&y.v==='->')||['JSON_OBJECT','JSON','JSON_SET','JSON_QUOTE','JSON_GROUP_ARRAY','JSON_ARRAY','JSON_PATCH'].includes(up(y))))return true;}
   const ref=side.filter(y=>y.k!=='ws');if(ref.length%2===1&&ref.every((y,k)=>k%2===0?y.k==='id'||y.k==='qid':isOp(y,'.'))){const v=ref.at(-1)!.v;return jsonColumns.has(v.startsWith('"')?v.slice(1,-1).replaceAll('""','"'):v);}
   return false;};
  if(jsonish(left)||jsonish(right))throw new TranslateError('Unsupported jsonb || concatenation',q);
 }
 // UPDATE t alias SET / DELETE FROM t alias -> explicit AS (required by SQLite).
 for(let i=0;i<t.length;i++){
  const w=up(t[i]);let table=-1;if(w==='UPDATE'&&up(t[pv(t,i)])!=='DO'&&up(t[pv(t,i)])!=='FOR')table=nx(t,i);else if(w==='DELETE'&&up(t[nx(t,i)])==='FROM')table=nx(t,nx(t,i));
  if(table<0||t[table]?.k!=='id')continue;const alias=nx(t,table);
  if(t[alias]?.k==='id'&&!['SET','AS','WHERE','RETURNING','USING','OR'].includes(up(t[alias])))t.splice(alias,0,...L('AS '));
  if(w==='DELETE'&&up(t[nx(t,nx(t,table))])==='USING')throw new TranslateError('Unsupported DELETE ... USING',q);
 }
 // INSERT ... SELECT ... FROM ... ON CONFLICT needs a WHERE clause to parse in SQLite.
 if(head==='INSERT'){
  let d=0,select=-1,from=-1,clause=false,conflict=-1;
  for(let i=0;i<t.length;i++){const x=t[i]!,w=up(x);if(isOp(x,'('))d++;else if(isOp(x,')'))d--;else if(d===0){if(w==='SELECT'&&select<0)select=i;else if(select>=0&&w==='FROM'&&from<0)from=i;else if(from>=0&&['WHERE','GROUP','ORDER','LIMIT','HAVING','WINDOW'].includes(w))clause=true;else if(w==='ON'&&up(t[nx(t,i)])==='CONFLICT'){conflict=i;break;}}}
  if(select>=0&&from>=0&&conflict>=0&&!clause)t.splice(conflict,0,...L('WHERE true '));
 }
 return {kind:'query',parts:partsOf(t),hints,catalog,ddl:false};
}
function partsOf(t:Token[]):Part[] {
 const parts:Part[]=[];let text='';
 for(const x of t){if(x.k==='param'||x.k==='list'){parts.push(text);text='';parts.push({param:x.p!,list:x.k==='list'});}else text+=x.v;}
 parts.push(text);return parts;
}
const ADVISORY=new Set(['pg_advisory_lock','pg_advisory_unlock','pg_advisory_xact_lock','pg_try_advisory_xact_lock','pg_try_advisory_lock','pg_advisory_unlock_all']);
function advisoryCalls(t:Token[],q:string):AdvisoryCall[]|undefined {
 if(!t.some(x=>x.k==='id'&&ADVISORY.has(x.v.toLowerCase())))return undefined;
 const s=nx(t,-1);if(up(t[s])!=='SELECT')throw new TranslateError('Advisory locks are supported only as `SELECT pg_*_lock(...)` statements',q);
 let end=t.length-1;while(end>s&&(t[end]!.k==='ws'||isOp(t[end],';')))end--;
 return splitTop(t,nx(t,s),end).map(([a,b])=>{
  [a,b]=trim(t,a,b);const fn=t[a]!.v.toLowerCase();if(!ADVISORY.has(fn)||!isOp(t[nx(t,a)],'('))throw new TranslateError('Advisory lock statements may only call pg_*_lock functions',q);
  const open=nx(t,a),close=closeOf(t,open,q);let alias=fn;const after=nx(t,close);
  if(after>=0&&after<=b){const name=up(t[after])==='AS'?nx(t,after):after;if(name!==b||t[name]!.k!=='id')throw new TranslateError('Malformed advisory lock call',q);alias=t[name]!.v;}
  const inner=t.slice(open+1,close);
  return {fn:fn as AdvisoryFn,alias,arg:serialize(inner)};
 });
}
/** Translate an advisory-lock argument expression (it may contain hashtextextended and parameters). */
export function translateExpression(expr:string,qmark:boolean):Part[]{return partsOf(lex(expr,qmark));}
export {serialize as _serialize, lex as _lex};
