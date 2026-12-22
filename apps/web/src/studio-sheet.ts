import type {StudioSpreadsheet} from '@agent-os/contracts/studio';

/*
 * Formulas of a spreadsheet artifact, for showing them (docs/artifacts.md): our own small parser and evaluator, never code. What it does
 * not know falls back to the value stored beside the formula, else the formula is shown as text. Work is bounded per workbook.
 */
type Scalar=string|number|boolean|null;
export type CellResult={value:Scalar;error?:string;/** `stored`: the formula is not supported, this is the value saved with it. `text`: there is none, so the formula itself. */from?:'stored'|'text'};

export const columnName=(index:number)=>{let name='';for(let left=index+1;left>0;left=Math.floor((left-1)/26))name=String.fromCharCode(65+(left-1)%26)+name;return name;};
export const columnIndex=(name:string)=>[...name.toUpperCase()].reduce((sum,char)=>sum*26+char.charCodeAt(0)-64,0)-1;
/** "B3" → {column:1,row:2}; null for anything else. */
export function cellAt(address:string):{column:number;row:number}|null{const match=/^\$?([A-Z]{1,3})\$?([1-9]\d{0,6})$/i.exec(address);return match?{column:columnIndex(match[1]!),row:Number(match[2])-1}:null;}

type Token={kind:'number'|'text'|'name'|'sheet'|'op';value:string};
const tokenPattern=/\s*(?:(\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|\.\d+)|"((?:[^"]|"")*)"|'((?:[^']|'')+)'!|([\p{L}_][\p{L}\p{N}_.]*)!|(\$?[\p{L}_][\p{L}\p{N}_.$]*)|(#REF!|<=|>=|<>|[-+*/^&%=<>(),:]))/uy;
function tokens(source:string):Token[]|null{
 const out:Token[]=[];tokenPattern.lastIndex=0;
 const text=source.trimEnd();
 while(tokenPattern.lastIndex<text.length){
  const match=tokenPattern.exec(text);if(!match||out.length>2_000)return null;
  const [,number,string,quotedSheet,sheet,name,op]=match;
  out.push(number!== undefined?{kind:'number',value:number}:string!== undefined?{kind:'text',value:string.replaceAll('""','"')}:quotedSheet!== undefined?{kind:'sheet',value:quotedSheet.replaceAll("''","'")}:sheet!== undefined?{kind:'sheet',value:sheet}:name!== undefined?{kind:'name',value:name}:{kind:'op',value:op!});
 }
 return out;
}

class SheetError extends Error{constructor(readonly code:string){super(code);}}
class Unsupported extends Error{}
/** A range keeps its cells' values; a function decides what blanks and text in it mean. */
type Value=Scalar|{cells:Scalar[]};
const one=(value:Value):Scalar=>{if(value!==null&&typeof value==='object'){if(value.cells.length===1)return value.cells[0]!;throw new SheetError('#VALUE!');}return value;};
const number=(value:Value):number=>{
 const scalar=one(value);
 if(typeof scalar==='number')return scalar;
 if(scalar===null||scalar==='')return 0;
 if(typeof scalar==='boolean')return scalar?1:0;
 const parsed=Number(scalar.replaceAll(',',''));
 if(!Number.isFinite(parsed))throw new SheetError('#VALUE!');
 return parsed;
};
const text=(value:Value):string=>{const scalar=one(value);return scalar===null?'':typeof scalar==='boolean'?(scalar?'TRUE':'FALSE'):String(scalar);};
const truth=(value:Value):boolean=>{const scalar=one(value);return typeof scalar==='boolean'?scalar:typeof scalar==='string'?scalar.toUpperCase()==='TRUE':!!scalar;};
/** As spreadsheets count: numbers of a range, and arguments given directly. */
const numbers=(args:readonly Value[])=>args.flatMap(arg=>arg!==null&&typeof arg==='object'?arg.cells.filter((cell):cell is number=>typeof cell==='number'):[number(arg)]);
const all=(args:readonly Value[])=>args.flatMap(arg=>arg!==null&&typeof arg==='object'?arg.cells:[arg]);
const round=(value:number,digits:number)=>{const scale=10**Math.trunc(digits),scaled=Math.abs(value)*scale;return Math.sign(value)*Math.round(scaled+scaled*Number.EPSILON)/scale;};
function compare(a:Scalar,b:Scalar):number{
 if(a===null)a=typeof b==='string'?'':0;
 if(b===null)b=typeof a==='string'?'':0;
 if(typeof a===typeof b)return typeof a==='string'?a.toLowerCase().localeCompare((b as string).toLowerCase()):Number(a)-Number(b);
 const rank=(value:Scalar)=>typeof value==='number'?0:typeof value==='string'?1:2;
 return rank(a)-rank(b);
}
const matches=(cell:Scalar,criterion:Scalar)=>{
 const parsed=typeof criterion==='string'?/^(<=|>=|<>|=|<|>)?(.*)$/s.exec(criterion):null,op=parsed?.[1]??'=',raw=parsed?parsed[2]!:criterion;
 const wanted=typeof raw==='string'&&raw.trim()!==''&&Number.isFinite(Number(raw))?Number(raw):raw;
 if(op!=='='&&op!=='<>'&&typeof cell!==typeof wanted)return false;
 const order=compare(cell,wanted);
 return op==='='?order===0&&(cell!==null||wanted===''):op==='<>'?order!==0:op==='<'?order<0:op==='>'?order>0:op==='<='?order<=0:order>=0;
};
const cellsOf=(value:Value|undefined)=>value!==null&&typeof value==='object'?value.cells:value=== undefined?[]:[value];
const functions:Readonly<Record<string,(args:Value[])=>Scalar>>={
 SUM:args=>numbers(args).reduce((sum,value)=>sum+value,0),
 AVERAGE:args=>{const values=numbers(args);if(!values.length)throw new SheetError('#DIV/0!');return values.reduce((sum,value)=>sum+value,0)/values.length;},
 MIN:args=>numbers(args).reduce((least,value)=>Math.min(least,value),Infinity)===Infinity?0:numbers(args).reduce((least,value)=>Math.min(least,value),Infinity),
 MAX:args=>numbers(args).reduce((most,value)=>Math.max(most,value),-Infinity)===-Infinity?0:numbers(args).reduce((most,value)=>Math.max(most,value),-Infinity),
 COUNT:args=>all(args).filter(value=>typeof value==='number').length,
 COUNTA:args=>all(args).filter(value=>value!==null&&value!=='').length,
 PRODUCT:args=>numbers(args).reduce((product,value)=>product*value,1),
 MEDIAN:args=>{const values=numbers(args).sort((a,b)=>a-b),middle=values.length>>1;if(!values.length)throw new SheetError('#NUM!');return values.length%2?values[middle]!:(values[middle-1]!+values[middle]!)/2;},
 ROUND:args=>round(number(args[0]??0),number(args[1]??0)),
 INT:args=>Math.floor(number(args[0]??0)),ABS:args=>Math.abs(number(args[0]??0)),
 SQRT:args=>{const value=number(args[0]??0);if(value<0)throw new SheetError('#NUM!');return Math.sqrt(value);},
 POWER:args=>number(args[0]??0)**number(args[1]??0),
 MOD:args=>{const by=number(args[1]??0);if(!by)throw new SheetError('#DIV/0!');const value=number(args[0]??0);return value-by*Math.floor(value/by);},
 AND:args=>all(args).every(truth),OR:args=>all(args).some(truth),NOT:args=>!truth(args[0]??null),TRUE:()=>true,FALSE:()=>false,
 CONCAT:args=>all(args).map(text).join(''),CONCATENATE:args=>all(args).map(text).join(''),
 LEN:args=>text(args[0]??null).length,UPPER:args=>text(args[0]??null).toUpperCase(),LOWER:args=>text(args[0]??null).toLowerCase(),TRIM:args=>text(args[0]??null).trim().replace(/ +/g,' '),
 LEFT:args=>text(args[0]??null).slice(0,args[1]=== undefined?1:Math.max(0,number(args[1]))),
 RIGHT:args=>{const value=text(args[0]??null),count=args[1]=== undefined?1:Math.max(0,number(args[1]));return count?value.slice(-count):'';},
 COUNTIF:args=>cellsOf(args[0]).filter(cell=>matches(cell,one(args[1]??null))).length,
 SUMIF:args=>{const range=cellsOf(args[0]),sums=args[2]=== undefined?range:cellsOf(args[2]);return range.reduce<number>((sum,cell,index)=>{const value=sums[index];return matches(cell,one(args[1]??null))&&typeof value==='number'?sum+value:sum;},0);},
};

/**
 * Whether every part of a formula is one this evaluator knows: only such a formula is written to an exported file as a live one. The value
 * alone does not tell: a branch that is not taken, or the rest after an error, is never looked at.
 */
export function knownFormula(formula:string):boolean{
 const list=tokens(formula.slice(1));
 return !!list?.length&&list.every((token,index)=>{
  if(token.kind!=='name')return true;
  const next=list[index+1],id=token.value.toUpperCase();
  if(next?.kind==='op'&&next.value==='(')return id==='IF'||id==='IFERROR'||Object.hasOwn(functions,id);
  return id==='TRUE'||id==='FALSE'||cellAt(token.value)!==null;
 });
}

const limits={steps:400_000,rangeCells:20_000,depth:200} as const;
/** The shown value of every cell of a workbook, computed when asked and kept. */
export function evaluateBook(book:StudioSpreadsheet):(sheet:string,address:string)=>CellResult{
 const sheets=new Map(book.sheets.map(sheet=>[sheet.name.toLowerCase(),sheet])),done=new Map<string,CellResult>(),open=new Set<string>();
 let steps=0,depth=0;
 const step=(count=1)=>{steps+=count;if(steps>limits.steps)throw new Unsupported('too much work');};
 const cell=(sheet:string,address:string):CellResult=>{
  const key=sheet.toLowerCase()+'!'+address,known=done.get(key);
  if(known)return known;
  const source=sheets.get(sheet.toLowerCase())?.cells[address];
  if(!source)return {value:null};
  if(source.formula=== undefined)return {value:source.value??null};
  if(open.has(key))return {value:null,error:'#CIRC!'};
  if(depth>=limits.depth)throw new Unsupported('too deep');
  open.add(key);depth++;
  let result:CellResult;
  try{
   const parsed=tokens(source.formula.slice(1));
   if(!parsed?.length)throw new Unsupported('syntax');
   const value=one(evaluate(parsed,sheet));
   if(typeof value==='number'&&!Number.isFinite(value))throw new SheetError('#NUM!');
   result={value:value??0};
  }catch(error){
   if(error instanceof SheetError)result={value:null,error:error.code};
   else if(error instanceof Unsupported)result=source.value!== undefined&&source.value!==null?{value:source.value,from:'stored'}:{value:source.formula,from:'text'};
   else throw error;
  }finally{open.delete(key);depth--;}
  done.set(key,result);
  return result;
 };
 const read=(sheet:string,address:string):Scalar=>{step();const result=cell(sheet,address);if(result.error)throw new SheetError(result.error);if(result.from==='text')throw new Unsupported('depends on an unsupported formula');return result.value;};
 function evaluate(list:readonly Token[],home:string):Value{
  let at=0;
  const peek=(value:string)=>list[at]?.kind==='op'&&list[at]!.value===value;
  const take=(value:string)=>{if(!peek(value))throw new Unsupported('syntax');at++;};
  const operator=(values:readonly string[])=>{const token=list[at];if(token?.kind==='op'&&values.includes(token.value)){at++;return token.value;}return null;};
  const comparison=():Value=>{let left=joined();for(let op=operator(['=','<>','<','>','<=','>=']);op;op=operator(['=','<>','<','>','<=','>='])){const order=compare(one(left),one(joined()));left=op==='='?order===0:op==='<>'?order!==0:op==='<'?order<0:op==='>'?order>0:op==='<='?order<=0:order>=0;}return left;};
  const joined=():Value=>{let left=sum();while(operator(['&']))left=text(left)+text(sum());return left;};
  const sum=():Value=>{let left=product();for(let op=operator(['+','-']);op;op=operator(['+','-'])){const right=product();left=op==='+'?number(left)+number(right):number(left)-number(right);}return left;};
  const product=():Value=>{let left=power();for(let op=operator(['*','/']);op;op=operator(['*','/'])){const right=number(power());if(op==='/'&&right===0)throw new SheetError('#DIV/0!');left=op==='*'?number(left)*right:number(left)/right;}return left;};
  const power=():Value=>{let left=signed();while(operator(['^']))left=number(left)**number(signed());return left;};
  const signed=():Value=>{step();const op=operator(['+','-']);if(op){const value=signed();return op==='-'?-number(value):value;}let value=primary();while(operator(['%']))value=number(value)/100;return value;};
  const primary=():Value=>{
   const token=list[at++];
   if(!token)throw new Unsupported('syntax');
   if(token.kind==='number')return Number(token.value);
   if(token.kind==='text')return token.value;
   // What a deleted row, column or sheet leaves behind (studio-sheet-edit.ts).
   if(token.kind==='op'&&token.value==='#REF!')throw new SheetError('#REF!');
   if(token.kind==='op'){if(token.value!=='(')throw new Unsupported('syntax');const value=comparison();take(')');return value;}
   let sheet=home,name=token;
   if(token.kind==='sheet'){sheet=token.value;name=list[at++]??token;if(name.kind!=='name'||!sheets.has(sheet.toLowerCase()))throw new SheetError('#REF!');}
   else if(peek('(')){
    at++;const id=token.value.toUpperCase(),args:Value[]=[];
    if(id==='IF'||id==='IFERROR'){
     // Only the branch taken is computed, as in every spreadsheet: the other one is parsed with its errors ignored.
     const quiet=():{value:Value}|{error:unknown}=>{const from=at;try{return {value:comparison()};}catch(error){if(!(error instanceof SheetError))throw error;at=skip(from);return {error};}};
     const branches=[quiet()];while(peek(',')){at++;branches.push(quiet());}
     take(')');
     const pick=(branch:{value:Value}|{error:unknown}|undefined,fallback:Value):Value=>{if(!branch)return fallback;if('error' in branch)throw branch.error;return branch.value;};
     return id==='IFERROR'?'error' in branches[0]!?pick(branches[1],''):branches[0]!.value:truth(pick(branches[0],false))?pick(branches[1],true):pick(branches[2],false);
    }
    if(!peek(')')){args.push(comparison());while(peek(',')){at++;args.push(comparison());}}
    take(')');
    if(!Object.hasOwn(functions,id))throw new Unsupported(id);
    step(args.length);
    return functions[id]!(args);
   }
   const from=cellAt(name.value);
   if(!from){if(/^(?:TRUE|FALSE)$/i.test(name.value))return name.value.toUpperCase()==='TRUE';throw new Unsupported('name');}
   if(!peek(':'))return read(sheet,columnName(from.column)+(from.row+1));
   at++;
   const end=list[at++],to=end?.kind==='name'?cellAt(end.value):null;
   if(!to)throw new Unsupported('range');
   const [left,right]=[Math.min(from.column,to.column),Math.max(from.column,to.column)],[top,bottom]=[Math.min(from.row,to.row),Math.max(from.row,to.row)];
   if((right-left+1)*(bottom-top+1)>limits.rangeCells)throw new Unsupported('range too large');
   const cells:Scalar[]=[];
   for(let row=top;row<=bottom;row++)for(let column=left;column<=right;column++)cells.push(read(sheet,columnName(column)+(row+1)));
   return {cells};
  };
  /** The end of an argument that failed: the comma or bracket that closes it. */
  const skip=(from:number)=>{let level=0,index=from;for(;index<list.length;index++){const token=list[index]!;if(token.kind!=='op')continue;if(token.value==='(')level++;else if(token.value===')'){if(!level)break;level--;}else if(token.value===','&&!level)break;}return index;};
  const value=comparison();
  if(at!==list.length)throw new Unsupported('syntax');
  return value;
 }
 return (sheet,address)=>{try{return cell(sheet,address);}catch(error){if(error instanceof Unsupported||error instanceof RangeError)return {value:'#LIMIT',error:'#LIMIT'};throw error;}};
}

/** The common number formats: thousands, decimals, percent, and text around them ("₩#,##0", "0.0%"). Any other format shows the number as it is. */
export function formatCell(value:Scalar,format?:string):string{
 if(value===null)return '';
 if(typeof value==='boolean')return value?'TRUE':'FALSE';
 if(typeof value==='string')return value;
 const match=format?/^([^#0]{0,16}?)([#0,]*0(?:\.(0+))?|#[#,]*)(%?)([^#0%]{0,16})$/.exec(format.split(';')[0]!):null;
 if(!match)return Number.isInteger(value)?String(value):String(Number(value.toPrecision(12)));
 const [,before,digits,decimals,percent,after]=match,shown=percent?value*100:value,places=decimals?.length??0;
 return (shown<0?'-':'')+before!.replaceAll('"','')+Math.abs(shown).toLocaleString('en-US',{minimumFractionDigits:places,maximumFractionDigits:places,useGrouping:digits!.includes(',')})+percent!+after!.replaceAll('"','');
}

/** The part of a sheet that holds anything: cells may be anywhere up to XFD1048576. */
export function usedRange(sheet:StudioSpreadsheet['sheets'][number]):{rows:number;columns:number}{
 let rows=0,columns=0;
 for(const address of Object.keys(sheet.cells)){const at=cellAt(address);if(at){rows=Math.max(rows,at.row+1);columns=Math.max(columns,at.column+1);}}
 return {rows,columns};
}
