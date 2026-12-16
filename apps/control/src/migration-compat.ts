import {readFile} from 'node:fs/promises';
import {join} from 'node:path';

/*
 * Can an older Control keep running on a database a newer migration changed? (docs/zero-downtime-update.md §4)
 *
 * During a zero-downtime update two Control generations share one SQLite database: the new one applies its migrations at start
 * while the old one still finishes its runs. Only additive ("expand") migrations allow that. Every migration from 0042 on states what
 * it is in its first comment line, `-- aos:compat expand` or `-- aos:compat breaking`; the statements are checked as well, so a
 * mislabelled destructive migration still counts as breaking. Anything not understood counts as breaking: the update then falls back
 * to the drain-and-restart path, which is always safe.
 */

export type MigrationCompat='expand'|'breaking';
export interface MigrationVerdict {name:string;marker:MigrationCompat|null;compat:MigrationCompat;reasons:string[]}
/** Migrations before this one were written before the marker existed (all already applied everywhere). */
export const compatMarkerSince='0042';
const markerPattern=/^\s*--\s*aos:compat\s+(expand|breaking)\s*$/m;

/** The statements of a migration without comments, split on semicolons outside quotes. */
export function sqlStatements(text:string):string[]{
 const out:string[]=[];let current='',i=0;
 while(i<text.length){
  const char=text[i]!,next=text[i+1];
  if(char==='-'&&next==='-'){const end=text.indexOf('\n',i);i=end<0?text.length:end+1;current+=' ';continue;}
  if(char==='/'&&next==='*'){const end=text.indexOf('*/',i+2);i=end<0?text.length:end+2;current+=' ';continue;}
  if(char==="'"||char==='"'||char==='`'){
   let j=i+1;
   for(;j<text.length;j++){if(text[j]===char){if(text[j+1]===char){j++;continue;}break;}}
   current+=text.slice(i,j+1);i=j+1;continue;
  }
  if(char===';'){if(current.trim())out.push(current.trim());current='';i++;continue;}
  current+=char;i++;
 }
 if(current.trim())out.push(current.trim());
 return out;
}

const name=(raw:string|undefined)=>(raw??'').replace(/^["`[]|["`\]]$/g,'').toLowerCase();
const ident=String.raw`("[^"]+"|\x60[^\x60]+\x60|\[[^\]]+\]|[A-Za-z_][\w$]*)`;

/** Classifies one migration file by its marker and its statements. */
export function classifyMigration(file:string,text:string):MigrationVerdict{
 const marker=(markerPattern.exec(text.split('\n').slice(0,5).join('\n'))?.[1] as MigrationCompat|undefined)??null;
 const reasons:string[]=[];
 if(!marker)reasons.push('호환 표식(-- aos:compat expand|breaking)이 없음');
 if(marker==='breaking')reasons.push('표식이 breaking');
 const created=new Set<string>();
 for(const statement of sqlStatements(text)){
  const s=statement.replace(/\s+/g,' ').trim(),upper=s.toUpperCase(),short=s.slice(0,80);
  let match:RegExpExecArray|null;
  if((match=new RegExp(String.raw`^CREATE (?:TEMP |TEMPORARY )?TABLE (?:IF NOT EXISTS )?`+ident,'i').exec(s))){created.add(name(match[1]));continue;}
  if(/^CREATE (?:UNIQUE )?INDEX /i.test(s)){
   const unique=/^CREATE UNIQUE INDEX /i.test(s),table=name(new RegExp(String.raw` ON `+ident,'i').exec(s)?.[1]);
   if(unique&&!created.has(table))reasons.push('기존 테이블 '+table+'에 유일 제약 추가: '+short);
   continue;
  }
  if(/^CREATE (?:TEMP |TEMPORARY )?VIEW /i.test(s))continue;
  if(/^CREATE (?:TEMP |TEMPORARY )?TRIGGER /i.test(s)){reasons.push('트리거 생성(옛 코드의 쓰기를 거부할 수 있음): '+short);continue;}
  if(/^DROP /i.test(s)){reasons.push('삭제: '+short);continue;}
  if((match=new RegExp(String.raw`^ALTER TABLE `+ident+String.raw` (.*)$`,'i').exec(s))){
   const rest=match[2]!,table=name(match[1]);
   if(/^RENAME /i.test(rest)){reasons.push('이름 변경: '+short);continue;}
   if(/^DROP /i.test(rest)){reasons.push('컬럼 삭제: '+short);continue;}
   if(/^ADD (?:COLUMN )?/i.test(rest)){
    if(/\bNOT NULL\b/i.test(rest)&&!/\bDEFAULT\b/i.test(rest)&&!created.has(table))reasons.push('DEFAULT 없는 NOT NULL 컬럼 추가: '+short);
    if(/\bUNIQUE\b|\bPRIMARY KEY\b/i.test(rest))reasons.push('유일/기본 키 컬럼 추가: '+short);
    continue;
   }
   reasons.push('알 수 없는 ALTER: '+short);continue;
  }
  if((match=new RegExp(String.raw`^(?:UPDATE|DELETE FROM) (?:OR \w+ )?`+ident,'i').exec(s))){
   if(!created.has(name(match[1])))reasons.push('기존 데이터 재작성: '+short);
   continue;
  }
  if((match=new RegExp(String.raw`^(?:INSERT|REPLACE)(?: OR (\w+))? INTO `+ident,'i').exec(s))){
   const table=name(match[2]),overwrite=/^REPLACE /i.test(s)||/^REPLACE$/i.test(match[1]??'')||/\bDO UPDATE\b/i.test(upper);
   if(overwrite&&!created.has(table))reasons.push('기존 행 덮어쓰기: '+short);
   continue;
  }
  reasons.push('알 수 없는 문장: '+short);
 }
 return {name:file,marker,compat:reasons.length?'breaking':'expand',reasons};
}

/** Classifies the named migrations of `dir` (packages/db/migrations of a release). */
export async function classifyMigrations(dir:string,names:readonly string[]):Promise<MigrationVerdict[]>{
 return Promise.all(names.map(async file=>classifyMigration(file,await readFile(join(dir,file),'utf8'))));
}

/** Whether a set of new migrations allows the old and new Control to share the database, and why not. */
export function migrationsAllowCoexistence(verdicts:readonly MigrationVerdict[]):{ok:boolean;reasons:string[]}{
 const reasons=verdicts.filter(item=>item.compat==='breaking').map(item=>item.name+': '+item.reasons.slice(0,3).join('; '));
 return {ok:!reasons.length,reasons};
}
