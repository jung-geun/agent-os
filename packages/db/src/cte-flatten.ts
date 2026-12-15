/**
 * SQLite 3.54 (bundled with Node 24.24+) refuses statements whose CTE chain inlines too many levels of views/subqueries
 * ("VIEWs and/or subqueries nested too deep"). Migration 0016 is such a chain (about twenty CTEs feeding one UPDATE) and
 * runs fine on 3.53 (Node 24.22.1, the version AgentOS bundles on macOS). Released migrations must not change, so when a
 * migration fails with that error the runner (sqlite.ts migrate) executes this equivalent form instead: every CTE of a
 * `WITH … <statement>` becomes a TEMP table built in order, the statement runs against those tables (unqualified names
 * resolve to the temp schema first), and the tables are dropped afterwards. Nothing nests any more.
 *
 * Semantics: the same rows, evaluated once each, in dependency order (a CTE may only reference earlier ones, so building
 * them in order is sound). A recursive CTE keeps its own `WITH RECURSIVE` inside its CREATE TABLE. The one difference is
 * that values stored in a table lose SQLite's JSON subtype; 0016 wraps every JSON value it re-embeds in json(), and the
 * equivalence is checked on real documents in tests/integration/sqlite-cte-flatten.test.ts.
 */

const isWord=(char:string|undefined)=>!!char&&/[A-Za-z0-9_]/.test(char);

/** Splits SQL text into statements at top-level semicolons (outside quotes, comments and BEGIN…END trigger bodies). */
export function splitStatements(sql:string):string[]{
 const out:string[]=[];let start=0,depth=0,block=0;
 for(let index=0;index<sql.length;index++){
  const char=sql[index]!;
  if(char==="'"||char==='"'){const close=sql.indexOf(char,index+1);index=close<0?sql.length:close;while(sql[index+1]===char){const next=sql.indexOf(char,index+2);index=next<0?sql.length:next;}continue;}
  if(char==='-'&&sql[index+1]==='-'){const end=sql.indexOf('\n',index);index=end<0?sql.length:end;continue;}
  if(char==='/'&&sql[index+1]==='*'){const end=sql.indexOf('*/',index+2);index=end<0?sql.length:end+1;continue;}
  if(char==='(')depth++;else if(char===')')depth--;
  else if(depth===0&&!isWord(sql[index-1])){
   const word=/^(BEGIN|END|CASE)\b/i.exec(sql.slice(index,index+6))?.[1]?.toUpperCase();
   if(word==='BEGIN'||word==='CASE')block++;else if(word==='END')block=Math.max(0,block-1);
  }
  if(char===';'&&depth===0&&block===0){out.push(sql.slice(start,index+1));start=index+1;}
 }
 if(sql.slice(start).trim())out.push(sql.slice(start));
 return out;
}

/** Skips whitespace and comments from `from`, returning the offset of the next token. */
function firstToken(statement:string,from=0):number{
 let index=from;
 for(;;){
  while(index<statement.length&&/\s/.test(statement[index]!))index++;
  if(statement.startsWith('--',index)){const end=statement.indexOf('\n',index);if(end<0)return statement.length;index=end+1;continue;}
  if(statement.startsWith('/*',index)){const end=statement.indexOf('*/',index+2);if(end<0)return statement.length;index=end+2;continue;}
  return index;
 }
}

/** The index just after the parenthesis that closes the one at `open` (quotes and comments skipped), or -1. */
function closeParen(text:string,open:number):number{
 let depth=0;
 for(let index=open;index<text.length;index++){
  const char=text[index]!;
  if(char==="'"||char==='"'){const close=text.indexOf(char,index+1);if(close<0)return -1;index=close;continue;}
  if(char==='-'&&text[index+1]==='-'){const end=text.indexOf('\n',index);if(end<0)return -1;index=end;continue;}
  if(char==='/'&&text[index+1]==='*'){const end=text.indexOf('*/',index+2);if(end<0)return -1;index=end+1;continue;}
  if(char==='(')depth++;else if(char===')'){depth--;if(depth===0)return index+1;}
 }
 return -1;
}

interface Cte {name:string;columns:string|null;body:string;recursive:boolean}

/** Parses `WITH [RECURSIVE] a AS (…), b(x,y) AS (…) <statement>`; null when the statement does not start with WITH. */
export function parseWith(statement:string):{ctes:Cte[];main:string;recursive:boolean}|null{
 let index=firstToken(statement);
 const head=/^WITH(\s+RECURSIVE)?\s+/i.exec(statement.slice(index));
 if(!head)return null;
 const recursive=!!head[1];index+=head[0].length;
 const ctes:Cte[]=[];
 for(;;){
  const name=/^([A-Za-z_][A-Za-z0-9_]*)/.exec(statement.slice(index));
  if(!name)return null;
  index=firstToken(statement,index+name[0].length);
  let columns:string|null=null;
  if(statement[index]==='('){const end=closeParen(statement,index);if(end<0)return null;columns=statement.slice(index,end);index=firstToken(statement,end);}
  const as=/^AS\s+(?:(?:NOT\s+)?MATERIALIZED\s+)?/i.exec(statement.slice(index));
  if(!as||statement[index+as[0].length]!=='(')return null;
  index+=as[0].length;
  const end=closeParen(statement,index);if(end<0)return null;
  const body=statement.slice(index+1,end-1);
  ctes.push({name:name[1]!,columns,body,recursive:recursive&&new RegExp('\\b'+name[1]+'\\b','i').test(body)});
  index=firstToken(statement,end);
  if(statement[index]===','){index=firstToken(statement,index+1);continue;}
  break;
 }
 return {ctes,main:statement.slice(index),recursive};
}

/** The equivalent statements for one `WITH …` statement: CREATE TEMP TABLE per CTE, the statement, DROP TABLE per CTE. */
export function flattenWithStatement(statement:string):string|null{
 const parsed=parseWith(statement);
 if(!parsed||parsed.ctes.length<2)return null;
 const names=new Set<string>();
 for(const cte of parsed.ctes){if(names.has(cte.name.toLowerCase()))return null;names.add(cte.name.toLowerCase());}
 const lines=parsed.ctes.map(cte=>cte.recursive||cte.columns
  ? `CREATE TEMP TABLE ${cte.name} AS WITH${cte.recursive?' RECURSIVE':''} ${cte.name}${cte.columns??''} AS (${cte.body}) SELECT * FROM ${cte.name};`
  : `CREATE TEMP TABLE ${cte.name} AS ${cte.body};`);
 const main=parsed.main.trim().replace(/;\s*$/,'');
 lines.push(main+';');
 for(const cte of [...parsed.ctes].reverse())lines.push(`DROP TABLE temp.${cte.name};`);
 return lines.join('\n');
}

/** The whole migration with every multi-CTE statement flattened; null when nothing would change. */
export function flattenCteChains(sql:string):string|null{
 let changed=false;
 const out=splitStatements(sql).map(statement=>{const flat=flattenWithStatement(statement);if(flat===null)return statement;changed=true;return '\n'+flat+'\n';});
 return changed?out.join(''):null;
}

/** The SQLite error that the flattened form avoids. */
export const nestedTooDeep=(error:unknown)=>error instanceof Error&&/nested too deep/i.test(error.message);
