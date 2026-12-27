import type {SecuritySeverity} from '@agent-os/contracts/security-check';
import type {GitHttpReply} from './git-sources-http.ts';
import type {RepositoryApi} from './git-sources.ts';
import {shownPath,type NotChecked} from './security-snapshot.ts';

/*
 * Alerts GitHub already has for the repository (Dependabot, code scanning, secret scanning), read with the owner's registered Git source
 * when its token may. A secret's value is asked not to be sent (hide_secret) and is never copied from an answer: only its type and place.
 */
export interface DependabotAlert {ids:string[];ecosystem:string;name:string;path:string;severity:SecuritySeverity;summary:string;fixedVersion:string|null;dev:boolean|null;url:string}
export interface CodeAlert {number:number;rule:string;tool:string;title:string;message:string;path:string;line:number|null;severity:SecuritySeverity;url:string}
export interface SecretAlert {number:number;type:string;path:string|null;line:number|null;url:string}
export interface RepositoryAlerts {
 public:boolean|null;defaultBranch:string|null;
 /** null: could not be read (see notChecked), which is not the same as none. */
 dependabot:DependabotAlert[]|null;code:CodeAlert[]|null;secrets:SecretAlert[]|null;notChecked:NotChecked[];
}
type Rec=Record<string,unknown>;
const rec=(value:unknown):Rec=>value!==null&&typeof value==='object'&&!Array.isArray(value)?value as Rec:{};
const str=(value:unknown,max=300)=>typeof value==='string'?value.slice(0,max):'';
const words:Record<string,SecuritySeverity>={critical:'critical',high:'high',error:'high',medium:'medium',moderate:'medium',warning:'medium',low:'low',note:'low'};
const severity=(...values:unknown[]):SecuritySeverity=>{for(const value of values){const word=words[str(value).toLowerCase()];if(word)return word;}return 'unknown';};
const ecosystems:Record<string,string>={npm:'npm',pip:'PyPI',rust:'crates.io',go:'Go',rubygems:'RubyGems',composer:'Packagist',maven:'Maven',nuget:'NuGet',pub:'Pub',erlang:'Hex',actions:'GitHub Actions',swift:'SwiftURL'};
const link=(value:unknown)=>/^https:\/\//.test(str(value))?str(value,500):'';
export const alertPages=40;

/** Every page of a list, by the `next` link GitHub gives (its query only: the address stays ours). A string is why it stopped. */
async function pages(api:RepositoryApi,path:string,signal?:AbortSignal):Promise<Rec[]|string>{
 const items:Rec[]=[];let at:string|null=path;
 for(let page=0;at;page++){
  if(page>=alertPages)return '경고가 너무 많아 다 읽지 못함';
  const reply:GitHttpReply|null=await api.request(at,signal?{signal}:{}).catch(()=>null);
  signal?.throwIfAborted();
  if(!reply)return '연결하지 못함';
  if(reply.status===403||reply.status===404||reply.status===410)return '기능이 꺼져 있거나 토큰에 읽기 권한이 없음 (HTTP '+reply.status+')';
  if(reply.status>=300)return 'GitHub 오류 (HTTP '+reply.status+')';
  if(!Array.isArray(reply.body))return '응답을 읽을 수 없음';
  items.push(...reply.body.map(rec));
  const next:string|undefined=/<([^>]+)>;\s*rel="next"/.exec(reply.headers.link??'')?.[1];
  at=null;
  if(next){try{at=path.split('?')[0]!+new URL(next).search;}catch{return '다음 쪽을 읽을 수 없음';}}
 }
 return items;
}
export async function readRepositoryAlerts(api:RepositoryApi,signal?:AbortSignal):Promise<RepositoryAlerts>{
 const out:RepositoryAlerts={public:null,defaultBranch:null,dependabot:null,code:null,secrets:null,notChecked:[]};
 const about=await api.request('',signal?{signal}:{}).catch(()=>null),info=rec(about?.body);
 if(about&&about.status<300){
  out.public=typeof info.private==='boolean'?!info.private:typeof info.visibility==='string'?info.visibility==='public':null;
  out.defaultBranch=str(info.default_branch,200)||null;
 }
 if(api.api!=='github')return out;
 const miss=(name:string,reason:string)=>{out.notChecked.push({path:'GitHub '+name,reason,kind:'github'});};
 const packages=await pages(api,'/dependabot/alerts?state=open&per_page=50',signal);
 if(typeof packages==='string')miss('패키지 경고',packages);
 else out.dependabot=packages.map(alert=>{
  const advisory=rec(alert.security_advisory),dependency=rec(alert.dependency),pack=rec(dependency.package),vulnerable=rec(alert.security_vulnerability);
  return {ids:[str(advisory.cve_id,60),str(advisory.ghsa_id,60)].filter(Boolean),ecosystem:ecosystems[str(pack.ecosystem).toLowerCase()]??str(pack.ecosystem,40),name:str(pack.name),path:shownPath(str(dependency.manifest_path)),
   severity:severity(vulnerable.severity,advisory.severity),summary:str(advisory.summary),fixedVersion:str(rec(vulnerable.first_patched_version).identifier,100)||null,dev:dependency.scope==='development'?true:dependency.scope==='runtime'?false:null,url:link(alert.html_url)};
 }).filter(alert=>alert.name&&alert.ids.length);
 const code=await pages(api,'/code-scanning/alerts?state=open&per_page=50',signal);
 if(typeof code==='string')miss('코드 검사 경고',code);
 else out.code=code.map(alert=>{
  const rule=rec(alert.rule),place=rec(rec(alert.most_recent_instance).location),line=Number(place.start_line);
  return {number:Number(alert.number),rule:str(rule.id,200),tool:str(rec(alert.tool).name,60)||'code scanning',title:str(rule.description)||str(rule.name)||str(rule.id,200),message:str(rec(rec(alert.most_recent_instance).message).text,2000),
   path:shownPath(str(place.path,1000)),line:Number.isInteger(line)&&line>0?line:null,severity:severity(rule.security_severity_level,rule.severity),url:link(alert.html_url)};
 }).filter(alert=>alert.rule);
 const secrets=await pages(api,'/secret-scanning/alerts?state=open&hide_secret=true&per_page=50',signal);
 if(typeof secrets==='string')miss('비밀값 경고',secrets);
 else{
  out.secrets=[];
  for(const alert of secrets){
   const number=Number(alert.number);if(!Number.isInteger(number))continue;
   // Only these three fields are read from the alert; a value GitHub may still send is dropped here.
   const item:SecretAlert={number,type:str(alert.secret_type_display_name,120)||str(alert.secret_type,120),path:null,line:null,url:link(alert.html_url)};
   if(out.secrets.length<100){
    const reply=await api.request('/secret-scanning/alerts/'+number+'/locations?per_page=1',signal?{signal}:{}).catch(()=>null),details=rec(rec(Array.isArray(reply?.body)?reply.body[0]:null).details),line=Number(details.start_line);
    if(str(details.path))item.path=shownPath(str(details.path,1000));
    if(Number.isInteger(line)&&line>0)item.line=line;
   }
   out.secrets.push(item);
  }
 }
 return out;
}
