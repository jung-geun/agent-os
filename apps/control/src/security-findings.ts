import {createHash,randomUUID} from 'node:crypto';
import {AppError} from '@agent-os/contracts';
import {findingRank,SecurityFinding,type SecurityChanges,type SecurityCounts,type SecurityKind,type SecurityLocation,type SecuritySeverity} from '@agent-os/contracts/security-check';
import type {Database,Sql} from '@agent-os/db';
import {redactSecretText} from './secret-patterns.ts';

/*
 * Findings of the 보안 점검 between scans. A finding keeps its fingerprint (what is wrong and where, never a line number or a version), so
 * a later scan recognises it and reports only what changed:
 *   new → open (seen again) → fixed (gone, and every file it was in was covered by the scan) → new (back again)
 *   accepted (with a reason, until a day) → open when that day has passed.
 * What a scan did not cover stays as it was.
 */
export interface FindingInput {
 kind:SecurityKind;fingerprint:string;
 /** Other names of the same finding (an advisory's aliases): an older fingerprint under one of them is the same finding. */
 same?:string[];
 severity:SecuritySeverity;title:string;explanation:string;fix:string;locations:SecurityLocation[];evidence?:string|null;
 package?:{ecosystem:string;name:string;fixedVersion:string|null;fixedVersions:string[]}|null;
 ids?:string[];links?:{label:string;url:string}[];sources:string[];confidence?:'high'|'medium'|'low'|null;fixAvailable:boolean;
 /** Keys a scan must have covered for this finding to count as fixed when it is gone. One per location, in the same order, or shared ones. */
 coverage:string[];
}
type Row=Record<string,unknown>;
const text=(value:unknown)=>value===null||typeof value==='undefined'?null:value instanceof Date?value.toISOString():String(value);
const read=<T>(value:unknown,fallback:T):T=>{try{return typeof value==='string'?JSON.parse(value) as T:value===null||typeof value==='undefined'?fallback:value as T;}catch{return fallback;}};
export const fingerprint=(...parts:string[])=>createHash('sha256').update(parts.join('\0')).digest('hex');
/** The key of a file for one kind of check. */
export const coverKey=(kind:SecurityKind,path:string)=>kind+':'+path;
/** Text kept in the database: secrets masked, no control characters a terminal would obey. */
const mask=(value:string,max:number)=>{const clean=redactSecretText(value.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g,'\ufffd'));return clean.length>max?clean.slice(0,max-1)+'…':clean;};

interface Detail {title:string;explanation:string;fix:string;locations:SecurityLocation[];evidence:string|null;package:FindingInput['package'];ids:string[];links:{label:string;url:string}[];sources:string[];confidence:'high'|'medium'|'low'|null;verified:boolean;fixAvailable:boolean;same:string[];keys:string[]}
export function findingView(row:Row):SecurityFinding{
 const detail=read<Partial<Detail>>(row.detail,{});
 return SecurityFinding.parse({
  id:row.id,targetId:row.target_id,kind:row.kind,severity:row.severity,state:row.state,title:detail.title??'',explanation:detail.explanation??'',fix:detail.fix??'',locations:detail.locations??[],evidence:detail.evidence??null,
  package:detail.package??null,ids:detail.ids??[],links:detail.links??[],sources:detail.sources??[],confidence:detail.confidence??null,verified:detail.verified??false,fixAvailable:detail.fixAvailable??false,
  firstSeenAt:text(row.first_seen_at),lastSeenAt:text(row.last_seen_at),fixedAt:text(row.fixed_at),
  accepted:row.accepted_until?{reason:text(row.accepted_reason)??'',until:text(row.accepted_until)!,by:text(row.accepted_by)??''}:null,
 });
}

export class FindingStore {
 constructor(private readonly db:Database){}
 async list(targetId:string):Promise<SecurityFinding[]>{
  const rows=await this.db.sql`SELECT * FROM security_findings WHERE target_id=${targetId}`;
  return rows.map(findingView).sort((a,b)=>findingRank(b)-findingRank(a)||a.title.localeCompare(b.title));
 }
 async get(id:string):Promise<SecurityFinding>{
  const [row]=await this.db.sql`SELECT * FROM security_findings WHERE id=${id}`;
  if(!row)throw new AppError('not_found','발견 항목을 찾을 수 없습니다.',404);
  return findingView(row);
 }
 async counts(targetId:string):Promise<{counts:SecurityCounts;total:number}>{
  const counts:SecurityCounts={critical:0,high:0,medium:0,low:0,unknown:0};let total=0;
  for(const row of await this.db.sql`SELECT severity,count(*) AS n FROM security_findings WHERE target_id=${targetId} AND state IN ('new','open') GROUP BY severity`){
   const key=String(row.severity) as SecuritySeverity;if(key in counts)counts[key]=Number(row.n);total+=Number(row.n);
  }
  return {counts,total};
 }
 async accept(id:string,input:{reason:string;until:string;by:string}):Promise<SecurityFinding>{
  const finding=await this.get(id);
  if(finding.state==='fixed')throw new AppError('conflict','이미 고쳐진 항목입니다.',409);
  await this.db.sql`UPDATE security_findings SET state='accepted',accepted_reason=${mask(input.reason,500)},accepted_until=${input.until},accepted_by=${input.by} WHERE id=${id}`;
  return this.get(id);
 }
 async reopen(id:string):Promise<SecurityFinding>{
  await this.db.sql`UPDATE security_findings SET state='open',accepted_reason=NULL,accepted_until=NULL,accepted_by=NULL WHERE id=${id} AND state='accepted'`;
  return this.get(id);
 }
 /** Records what one scan found and returns what changed. `covered` says whether the scan really looked at a key. */
 async apply(sql:Sql,input:{targetId:string;scanId:string;found:readonly FindingInput[];covered:(key:string)=>boolean;at:string;/** Which check this is: a scan and a code review leave each other's `new` alone. */only?:'review'}):Promise<SecurityChanges>{
  const {targetId,scanId,at}=input,changes:SecurityChanges={new:[],reopened:[],fixed:[]};
  const rows=await sql`SELECT * FROM security_findings WHERE target_id=${targetId}`,byName=new Map<string,Row>(),seen=new Set<string>(),made=new Set<string>();
  for(const row of rows){byName.set(String(row.fingerprint),row);for(const name of read<Partial<Detail>>(row.detail,{}).same??[])if(!byName.has(name))byName.set(name,row);}
  const expired=(row:Row)=>row.state==='accepted'&&String(text(row.accepted_until))<=at;
  for(const item of input.found){
   if(made.has(item.fingerprint))continue;
   const row=[item.fingerprint,...item.same??[]].map(name=>byName.get(name)).find(value=>value&&!seen.has(String(value.id)));
   const before=row?read<Partial<Detail>>(row.detail,{}):null;
   let {locations,coverage}=item,keys=item.coverage;
   if(before&&before.keys?.length===before.locations?.length)before.keys!.forEach((key,index)=>{
    // A place this scan did not look at keeps the finding there.
    if(!input.covered(key)&&!keys.includes(key)){locations=[...locations,before.locations![index]!];keys=[...keys,key];coverage=[...coverage,key];}
   });
   const detail:Detail={
    title:mask(item.title,300),explanation:mask(item.explanation,4000),fix:mask(item.fix,2000),locations,evidence:item.evidence?mask(item.evidence,4000):null,package:item.package??null,ids:item.ids??[],links:item.links??[],
    sources:[...new Set(item.sources)],confidence:item.confidence??null,verified:before?.verified??false,fixAvailable:item.fixAvailable,same:[...new Set([...item.same??[],...before?.same??[]])],keys,
   };
   if(!row){
    const id=randomUUID();
    await sql`INSERT INTO security_findings(id,target_id,fingerprint,kind,severity,state,detail,coverage,first_seen_at,last_seen_at,last_scan_id) VALUES(${id},${targetId},${item.fingerprint},${item.kind},${item.severity},'new',${JSON.stringify(detail)},${JSON.stringify(coverage)},${at},${at},${scanId})`;
    changes.new.push(id);seen.add(id);made.add(item.fingerprint);continue;
   }
   const id=String(row.id);made.add(String(row.fingerprint));
   const back=row.state==='fixed'||expired(row),state=row.state==='fixed'?'new':row.state==='accepted'&&!back?'accepted':'open';
   seen.add(id);if(back)changes.reopened.push(id);
   await sql`UPDATE security_findings SET severity=${item.severity},state=${state},detail=${JSON.stringify(detail)},coverage=${JSON.stringify(coverage)},last_seen_at=${at},fixed_at=NULL,last_scan_id=${scanId} WHERE id=${id}`;
   if(state!=='accepted')await sql`UPDATE security_findings SET accepted_reason=NULL,accepted_until=NULL,accepted_by=NULL WHERE id=${id}`;
  }
  for(const row of rows){
   const id=String(row.id),coverage=read<string[]>(row.coverage,[]);
   if(seen.has(id)||row.state==='fixed')continue;
   if(coverage.length&&coverage.every(input.covered)){
    await sql`UPDATE security_findings SET state='fixed',fixed_at=${at},last_scan_id=${scanId} WHERE id=${id}`;
    changes.fixed.push(id);
   }else if(expired(row)){
    await sql`UPDATE security_findings SET state='open',accepted_reason=NULL,accepted_until=NULL,accepted_by=NULL WHERE id=${id}`;
    changes.reopened.push(id);
   // Not seen, but not looked at either: it stays, and is not news any more.
   }else if(row.state==='new'&&(input.only==='review')===coverage.some(key=>key.startsWith('review:')))await sql`UPDATE security_findings SET state='open' WHERE id=${id}`;
  }
  return changes;
 }
}
