import type {Database} from '@agent-os/db';
import type {SecuritySeverity} from '@agent-os/contracts/security-check';
import {compareSemver,pypiName,type Ecosystem} from './security-lockfiles.ts';

/*
 * osv.dev for the 보안 점검 (https://google.github.io/osv.dev/api/): POST /v1/querybatch with package names and versions, then
 * GET /v1/vulns/<id> for each advisory. Only names, ecosystems and versions leave this computer. Answers are untrusted text: ids are
 * checked before they go into an address, sizes and times are bounded, redirects are refused. Cached by package+version (6 hours) and by
 * advisory id + change time.
 */
export const osvBase='https://api.osv.dev';
export const osvLimits={batch:500,pages:20,timeoutMs:30_000,bytes:32*1024*1024,vulns:5000,parallel:8,cacheMs:6*3600_000,keepMs:30*86_400_000} as const;
export interface OsvPackage {ecosystem:Ecosystem;name:string;version:string}
export interface OsvVuln {
 id:string;aliases:string[];summary:string;details:string;modified:string;withdrawn:boolean;
 severity:SecuritySeverity;
 affected:{ecosystem:string;name:string;ranges:{type:string;events:Record<string,string>[]}[]}[];
 links:string[];
}
export const packageKey=(item:OsvPackage)=>item.ecosystem+'|'+item.name+'|'+item.version;
const idShape=/^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$/;
type Rec=Record<string,unknown>;
const isRecord=(value:unknown):value is Rec=>!!value&&typeof value==='object'&&!Array.isArray(value);
const rec=(value:unknown):Rec=>isRecord(value)?value:{};
const arr=(value:unknown):unknown[]=>Array.isArray(value)?value:[];
const str=(value:unknown,max=4000)=>typeof value==='string'?value.slice(0,max):'';

/** Base score of a CVSS 3.x vector (https://www.first.org/cvss/v3.1/specification-document §7.1); null for anything else. */
export function cvss3(vector:string):number|null{
 if(!/^CVSS:3\.[01]\//.test(vector))return null;
 const m=new Map(vector.split('/').slice(1).map(part=>part.split(':') as [string,string]));
 const pick=(key:string,values:Record<string,number>)=>values[m.get(key)??'']??Number.NaN;
 const changed=m.get('S')==='C',cia={H:0.56,L:0.22,N:0};
 const iss=1-(1-pick('C',cia))*(1-pick('I',cia))*(1-pick('A',cia));
 const impact=changed?7.52*(iss-0.029)-3.25*(iss-0.02)**15:6.42*iss;
 const exploit=8.22*pick('AV',{N:0.85,A:0.62,L:0.55,P:0.2})*pick('AC',{L:0.77,H:0.44})*pick('PR',changed?{N:0.85,L:0.68,H:0.5}:{N:0.85,L:0.62,H:0.27})*pick('UI',{N:0.85,R:0.62});
 if(Number.isNaN(impact+exploit))return null;
 if(impact<=0)return 0;
 const roundUp=(value:number)=>{const whole=Math.round(value*100_000);return whole%10_000===0?whole/100_000:(Math.floor(whole/10_000)+1)/10;};
 return roundUp(Math.min((changed?1.08:1)*(impact+exploit),10));
}
const words:Record<string,SecuritySeverity>={CRITICAL:'critical',HIGH:'high',MODERATE:'medium',MEDIUM:'medium',LOW:'low'};
/** The advisory's own word (GitHub's), else its CVSS 3 score. CVSS 4 alone is `unknown`: it is not guessed. */
export function severityOf(vuln:Rec):SecuritySeverity{
 if(str(vuln.id).startsWith('MAL-'))return 'critical';
 const word=words[str(rec(vuln.database_specific).severity).toUpperCase()];
 if(word)return word;
 const vectors=[...arr(vuln.severity),...arr(vuln.affected).flatMap(item=>arr(rec(item).severity))].map(item=>cvss3(str(rec(item).score))).filter(value=>value!==null);
 if(!vectors.length)return 'unknown';
 const score=Math.max(...vectors);
 return score>=9?'critical':score>=7?'high':score>=4?'medium':'low';
}
function readVuln(value:unknown):OsvVuln|null{
 const item=rec(value),id=str(item.id,100);
 if(!idShape.test(id))return null;
 return {
  id,aliases:arr(item.aliases).map(alias=>str(alias,100)).filter(alias=>idShape.test(alias)).slice(0,50),summary:str(item.summary,300),details:str(item.details),modified:str(item.modified,60),withdrawn:!!item.withdrawn,severity:severityOf(item),
  affected:arr(item.affected).slice(0,200).map(raw=>{const entry=rec(raw),pack=rec(entry.package);return {ecosystem:str(pack.ecosystem,60),name:str(pack.name,300),
   ranges:arr(entry.ranges).slice(0,100).map(range=>({type:str(rec(range).type,20),events:arr(rec(range).events).slice(0,200).map(event=>Object.fromEntries(Object.entries(rec(event)).map(([key,version])=>[key.slice(0,20),str(version,100)])))}))};}),
  links:arr(item.references).map(link=>str(rec(link).url,500)).filter(url=>/^https:\/\//.test(url)).slice(0,5),
 };
}

const pypiParts=(version:string)=>{
 const match=/^v?(?:(\d+)!)?(\d+(?:\.\d+)*)(?:[-_.]?(a|b|c|rc|alpha|beta|pre|preview)[-_.]?(\d*))?(?:-(\d+)|[-_.]?(?:post|rev|r)[-_.]?(\d*))?(?:[-_.]?dev[-_.]?(\d*))?(?:\+.*)?$/i.exec(version.trim());
 if(!match)return null;
 const dev=/dev/i.test(version),pre=match[3]?.toLowerCase(),post=match[5]??match[6]??null;
 // dev < alpha < beta < rc < final < post
 const stage=pre?/^a/.test(pre)?1:/^b/.test(pre)?2:3:dev&&post===null?0:4;
 return {epoch:Number(match[1]??0),main:match[2]!.split('.').map(Number),stage,pre:Number(match[4]||0),post:post===null?-1:Number(post||0),dev:dev?Number(match[7]||0):Number.POSITIVE_INFINITY};
};
/** Order of two versions in an ecosystem; null when one cannot be read. */
export function compareVersions(ecosystem:string,a:string,b:string):number|null{
 if(ecosystem!=='PyPI'){
  if(![a,b].every(value=>/^v?\d+(?:\.\d+)*(?:[-+].*)?$/.test(value)))return null;
  return compareSemver(a,b);
 }
 const x=pypiParts(a),y=pypiParts(b);
 if(!x||!y)return null;
 if(x.epoch!==y.epoch)return Math.sign(x.epoch-y.epoch);
 for(let index=0;index<Math.max(x.main.length,y.main.length);index++){const gap=(x.main[index]??0)-(y.main[index]??0);if(gap)return Math.sign(gap);}
 for(const key of ['stage','pre','post','dev'] as const)if(x[key]!==y[key])return x[key]<y[key]?-1:1;
 return 0;
}
const samePackage=(ecosystem:string,name:string,item:{ecosystem:string;name:string})=>item.ecosystem.split(':')[0]===ecosystem&&(ecosystem==='PyPI'?pypiName(item.name)===pypiName(name):item.name===name);
/** The first fixed version above `version` in the range it lies in, and every fixed version the advisory names for the package. */
export function fixedVersions(vuln:Pick<OsvVuln,'affected'>,item:OsvPackage):{next:string|null;all:string[]}{
 const all=new Set<string>(),candidates:string[]=[];
 for(const affected of vuln.affected)if(samePackage(item.ecosystem,item.name,affected))for(const range of affected.ranges){
  if(range.type==='GIT')continue;
  const events=range.events;
  let introduced:string|null=null;
  for(const event of events){
   if(event.introduced)introduced=event.introduced;
   if(!event.fixed)continue;
   all.add(event.fixed);
   const above=compareVersions(item.ecosystem,event.fixed,item.version),from=introduced===null||introduced==='0'?-1:compareVersions(item.ecosystem,introduced,item.version);
   if(above!==null&&above>0&&from!==null&&from<=0)candidates.push(event.fixed);
   introduced=null;
  }
 }
 candidates.sort((a,b)=>compareVersions(item.ecosystem,a,b)??0);
 return {next:candidates[0]??null,all:[...all].slice(0,20)};
}

/** One group of advisories about the same problem: its ids, the name people know it by (CVE, else GHSA) and the worst severity. */
export interface VulnGroup {id:string;ids:string[];vulns:OsvVuln[];severity:SecuritySeverity}
const order:readonly SecuritySeverity[]=['critical','high','medium','low','unknown'];
export const worst=(list:readonly SecuritySeverity[]):SecuritySeverity=>order.find(item=>list.includes(item))??'unknown';
const idOrder=(id:string)=>id.startsWith('CVE-')?0:id.startsWith('GHSA-')?1:2;
/** Merges advisories that name each other (CVE, GHSA, PYSEC, RUSTSEC, GO…) into one. */
export function mergeAliases(vulns:readonly OsvVuln[]):VulnGroup[]{
 const parent=new Map<string,string>();
 const root=(id:string):string=>{let at=id;while(parent.has(at)&&parent.get(at)!==at)at=parent.get(at)!;return at;};
 for(const vuln of vulns)for(const id of [vuln.id,...vuln.aliases]){if(!parent.has(id))parent.set(id,id);const a=root(vuln.id),b=root(id);if(a!==b)parent.set(b,a);}
 const groups=new Map<string,OsvVuln[]>();
 for(const vuln of vulns){const key=root(vuln.id),list=groups.get(key)??[];if(!list.some(item=>item.id===vuln.id))list.push(vuln);groups.set(key,list);}
 return [...groups.values()].map(list=>{
  const ids=[...new Set(list.flatMap(vuln=>[vuln.id,...vuln.aliases]))].sort((a,b)=>idOrder(a)-idOrder(b)||(a<b?-1:1));
  const known=list.filter(vuln=>vuln.severity!=='unknown').map(vuln=>vuln.severity);
  return {id:ids[0]!,ids,vulns:list,severity:known.length?worst(known):'unknown'};
 });
}

export interface OsvResult {
 /** Advisory ids by package key; a package that is missing could not be asked about. */
 found:Map<string,OsvVuln[]>;
 failed:Set<string>;/** Advisories that were named but could not be read: their packages stay unchecked for "fixed". */incomplete:Set<string>;error:string|null;
}
export interface OsvOptions {db:Database;base?:string;fetcher?:typeof fetch;now?:()=>number;timeoutMs?:number;maxBytes?:number;wait?:(ms:number)=>Promise<void>}
export class OsvClient {
 constructor(private readonly options:OsvOptions){}
 private now(){return this.options.now?.()??Date.now();}
 private async request(path:string,body?:string,signal?:AbortSignal):Promise<unknown>{
  const fetcher=this.options.fetcher??fetch,limit=this.options.maxBytes??osvLimits.bytes;
  for(let attempt=0;;attempt++){
   const timeout=AbortSignal.timeout(this.options.timeoutMs??osvLimits.timeoutMs);
   const retry=async()=>{await (this.options.wait??(ms=>new Promise<void>(done=>{setTimeout(done,ms);})))(1000*(attempt+1));};
   let response:Response;
   try{response=await fetcher((this.options.base??osvBase)+path,{method:body?'POST':'GET',redirect:'error',signal:signal?AbortSignal.any([signal,timeout]):timeout,headers:{accept:'application/json','user-agent':'AgentOS-security-check',...body?{'content-type':'application/json'}:{}},...body?{body}:{}});}
   catch(error){signal?.throwIfAborted();if(attempt<2){await retry();continue;}throw new Error(timeout.aborted?'osv.dev가 제때 답하지 않음':'osv.dev에 연결하지 못함',{cause:error});}
   if((response.status===429||response.status>=500)&&attempt<2){await response.body?.cancel();await retry();continue;}
   if(!response.ok){await response.body?.cancel();throw new Error('osv.dev 오류 (HTTP '+response.status+')');}
   const chunks:Uint8Array[]=[];let size=0;
   for await(const chunk of response.body??[]){size+=chunk.length;if(size>limit){throw new Error('osv.dev 응답이 너무 큼');}chunks.push(chunk);}
   try{return JSON.parse(Buffer.concat(chunks).toString('utf8'));}catch{throw new Error('osv.dev 응답을 읽을 수 없음');}
  }
 }
 private async cached(key:string,maxAge:number|null):Promise<unknown>{
  const [row]=await this.options.db.sql`SELECT value,fetched_at FROM security_osv_cache WHERE key=${key}`;
  if(!row||maxAge!==null&&this.now()-Number(row.fetched_at)>maxAge)return null;
  try{return JSON.parse(String(row.value));}catch{return null;}
 }
 private async keep(entries:readonly (readonly [string,unknown])[]){
  if(!entries.length)return;
  await this.options.db.tx(async sql=>{for(const [key,value] of entries)await sql`INSERT INTO security_osv_cache(key,value,fetched_at) VALUES(${key},${JSON.stringify(value)},${this.now()}) ON CONFLICT(key) DO UPDATE SET value=excluded.value,fetched_at=excluded.fetched_at`;});
 }
 async query(packages:readonly OsvPackage[],signal?:AbortSignal):Promise<OsvResult>{
  const result:OsvResult={found:new Map(),failed:new Set(),incomplete:new Set(),error:null},named=new Map<string,{id:string;modified:string}[]>(),ask:OsvPackage[]=[];
  await this.options.db.sql`DELETE FROM security_osv_cache WHERE fetched_at<${this.now()-osvLimits.keepMs}`;
  for(const item of new Map(packages.map(entry=>[packageKey(entry),entry])).values()){
   const hit=await this.cached('q|'+packageKey(item),osvLimits.cacheMs);
   if(Array.isArray(hit))named.set(packageKey(item),hit as {id:string;modified:string}[]);else ask.push(item);
  }
  for(let from=0;from<ask.length;from+=osvLimits.batch){
   const batch=ask.slice(from,from+osvLimits.batch),ids=batch.map(()=>[] as {id:string;modified:string}[]);
   let open=batch.map((item,index)=>({item,index,token:''}));
   try{
    for(let page=0;open.length;page++){
     if(page>=osvLimits.pages)throw new Error('osv.dev 결과가 너무 많음');
     const answer=arr(rec(await this.request('/v1/querybatch',JSON.stringify({queries:open.map(({item,token})=>({package:{name:item.name,ecosystem:item.ecosystem},version:item.version,...token?{page_token:token}:{}}))}),signal)).results);
     if(answer.length!==open.length)throw new Error('osv.dev 응답이 질문 수와 다름');
     const next:typeof open=[];
     answer.forEach((raw,at)=>{
      const entry=open[at]!,value=rec(raw);
      for(const vuln of arr(value.vulns)){const id=str(rec(vuln).id,100);if(idShape.test(id))ids[entry.index]!.push({id,modified:str(rec(vuln).modified,60)});}
      const token=str(value.next_page_token,4000);if(token)next.push({...entry,token});
     });
     open=next;
    }
    batch.forEach((item,index)=>named.set(packageKey(item),ids[index]!));
    await this.keep(batch.map((item,index)=>['q|'+packageKey(item),ids[index]!] as const));
   }catch(error){signal?.throwIfAborted();result.error??=error instanceof Error?error.message:String(error);for(const item of batch)result.failed.add(packageKey(item));}
  }
  const wanted=new Map<string,string>();
  for(const list of named.values())for(const {id,modified} of list)if(wanted.size<osvLimits.vulns)wanted.set(id,modified);
  const vulns=new Map<string,OsvVuln>(),queue=[...wanted],fresh:[string,unknown][]=[];
  await Promise.all(Array.from({length:osvLimits.parallel},async()=>{
   for(let next=queue.shift();next;next=queue.shift()){
    const [id,modified]=next,key='v|'+id+'|'+modified,hit=await this.cached(key,null) as OsvVuln|null;
    if(hit){vulns.set(id,hit);continue;}
    try{const vuln=readVuln(await this.request('/v1/vulns/'+encodeURIComponent(id),'',signal));if(!vuln||vuln.id!==id)throw new Error('osv.dev 응답을 읽을 수 없음');vulns.set(id,vuln);fresh.push([key,vuln]);}
    catch(error){signal?.throwIfAborted();result.error??=error instanceof Error?error.message:String(error);}
   }
  }));
  await this.keep(fresh);
  for(const [key,list] of named){
   // An advisory whose text could not be read is still a finding: its id and package are known.
   result.found.set(key,list.map(({id,modified})=>vulns.get(id)??{id,aliases:[],summary:'',details:'',modified,withdrawn:false,severity:id.startsWith('MAL-')?'critical' as const:'unknown' as const,affected:[],links:[]}).filter(vuln=>!vuln.withdrawn));
   if(list.some(({id})=>!vulns.has(id)))result.incomplete.add(key);
  }
  return result;
 }
}
