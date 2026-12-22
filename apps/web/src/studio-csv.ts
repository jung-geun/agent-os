import {ImportProblem} from './studio-zip.ts';

/* Delimited text (CSV, and TSV on the clipboard) of the artifact windows. */
type Scalar=string|number|boolean|null|undefined;
/**
 * A text a spreadsheet program would run as a formula when it opens the file (it starts with = + - @, also their full-width forms, or with
 * white space before them) gets an apostrophe, which such programs read as "this is text". Numbers are not text and stay as they are.
 */
export const neutralText=(text:string)=>/^[\s\u0000-\u001f]*[=+\-@\uff1d\uff0b\uff0d\uff20]|^[\t\r]/.test(text)?"'"+text:text;
/** The text without the apostrophe neutralText put in front. */
export const plainText=(text:string)=>text.startsWith("'")&&neutralText(text.slice(1))===text?text.slice(1):text;
const field=(value:Scalar,separator:string)=>{const text=value === null||value === undefined?'':typeof value==='string'?neutralText(value):typeof value==='boolean'?value?'TRUE':'FALSE':String(value);return text.includes(separator)||/["\r\n]/.test(text)?'"'+text.replaceAll('"','""')+'"':text;};
export const delimitedText=(rows:readonly (readonly Scalar[])[],separator=',',lineEnd='\r\n')=>rows.map(row=>row.map(value=>field(value,separator)).join(separator)).join(lineEnd);

const guessSeparator=(text:string)=>{const counts={',':0,';':0,'\t':0} as Record<string,number>;let quoted=false;for(const char of text.slice(0,20_000)){if(char==='"')quoted=!quoted;else if(!quoted){if(char==='\n'&&Object.values(counts).some(Boolean))break;if(char in counts)counts[char]!++;}}return Object.entries(counts).reduce((best,item)=>item[1]>best[1]?item:best)[0];};
/** Rows of fields. `limit`: fields in all; more are refused, never cut off silently. */
export function readDelimited(source:string,{separator,limit=200_000}:{separator?:string;limit?:number}={}):string[][]{
 const text=source.replace(/^\ufeff/,''),by=separator??guessSeparator(text),rows:string[][]=[];
 let row:string[]=[],value='',quoted=false,count=0,from=0;
 const push=()=>{row.push(value);value='';if(++count>limit)throw new ImportProblem('칸이 너무 많습니다 (최대 '+limit.toLocaleString('ko-KR')+'칸).');};
 for(let at=0;at<text.length;at++){
  const char=text[at]!;
  if(quoted){
   const end=text.indexOf('"',at);
   if(end<0){value+=text.slice(at);break;}
   value+=text.slice(at,end);at=end;
   if(text[at+1]==='"'){value+='"';at++;}else quoted=false;
   continue;
  }
  if(char==='"'&&value===''&&at===from){quoted=true;continue;}
  if(char===by){push();from=at+1;continue;}
  if(char==='\n'||char==='\r'){push();rows.push(row);row=[];if(char==='\r'&&text[at+1]==='\n')at++;from=at+1;continue;}
  value+=char;
 }
 if(value!==''||row.length){push();rows.push(row);}
 return rows;
}
