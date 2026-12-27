import {worst,compareVersions,fixedVersions,mergeAliases,packageKey,type OsvPackage,type OsvResult,type OsvVuln} from './security-osv.ts';
import {coverKey,fingerprint,type FindingInput} from './security-findings.ts';
import type {CodeAlert,DependabotAlert,SecretAlert} from './security-github.ts';
import {lockfileKind,manifestNames,type LockedPackage,type ParseOutcome} from './security-lockfiles.ts';
import {shownPath,type NotChecked,type Snapshot} from './security-snapshot.ts';

/** Turns what the package check, GitHub's alerts and the lockfiles say into findings, and says which files were really covered. */

const advisoryLink=(id:string)=>id.startsWith('CVE-')?'https://nvd.nist.gov/vuln/detail/'+id:id.startsWith('GHSA-')?'https://github.com/advisories/'+id:'https://osv.dev/vulnerability/'+encodeURIComponent(id);
const packageName=(ecosystem:string,name:string,id:string)=>fingerprint('package',ecosystem,name,id);
const updateHint:Record<string,(name:string,version:string)=>string>={
 npm:(name,version)=>name+'을(를) '+version+' 이상으로 올리세요.',PyPI:(name,version)=>name+'을(를) '+version+' 이상으로 올리고 잠금 파일을 다시 만드세요.',
};
export function fixText(ecosystem:string,name:string,version:string|null,direct:boolean):string{
 if(!version)return '아직 고쳐진 버전이 없습니다. 이 기능을 쓰지 않거나 다른 패키지로 바꿀 수 있는지 살펴보세요.';
 return (updateHint[ecosystem]?.(name,version)??name+'을(를) '+version+' 이상으로 올리세요.')+(direct?'':' 직접 쓰는 패키지가 아니므로, 이것을 가져오는 상위 패키지를 먼저 올려야 할 수 있습니다.');
}

/** Lockfile packages + osv.dev's answer → findings, one per package and problem, whatever number of files has it. */
export function packageFindings(parsed:ParseOutcome,osv:OsvResult):FindingInput[]{
 const byPackage=new Map<string,{item:LockedPackage;places:{path:string;pack:LockedPackage;vulns:OsvVuln[]}[]}>();
 for(const file of parsed.files)for(const pack of file.packages){
  const vulns=osv.found.get(packageKey(pack));if(!vulns?.length)continue;
  const key=pack.ecosystem+'|'+pack.name,entry=byPackage.get(key)??{item:pack,places:[]};
  entry.places.push({path:file.path,pack,vulns});byPackage.set(key,entry);
 }
 const out:FindingInput[]=[];
 for(const {item,places} of byPackage.values())for(const group of mergeAliases(places.flatMap(place=>place.vulns))){
  const ids=new Set(group.ids),hit=places.filter(place=>place.vulns.some(vuln=>ids.has(vuln.id)));
  const fixes=hit.map(({pack})=>{
   const found=group.vulns.map(vuln=>fixedVersions(vuln,pack));
   // Advisories of one group describe the same problem; the highest "next fixed" is safe for all of them.
   const next=found.map(value=>value.next).filter(value=>value!==null).sort((a,b)=>compareVersions(pack.ecosystem,b,a)??0)[0]??null;
   return {next,all:found.flatMap(value=>value.all)};
  });
  const next=fixes.every(value=>value.next)?fixes.map(value=>value.next!).sort((a,b)=>compareVersions(item.ecosystem,b,a)??0)[0]!:null;
  const text=group.vulns.find(vuln=>vuln.summary)??group.vulns.find(vuln=>vuln.details)??group.vulns[0]!,direct=hit.some(place=>place.pack.direct===true);
  const problem=text.summary||text.details.split('\n').find(line=>line.trim())?.trim().slice(0,200)||'세부 정보를 읽지 못한 알려진 취약점입니다.';
  out.push({
   kind:'package',fingerprint:packageName(item.ecosystem,item.name,group.id),same:group.ids.map(id=>packageName(item.ecosystem,item.name,id)),severity:group.severity,
   title:item.name+' '+[...new Set(hit.map(place=>place.pack.version))].slice(0,3).join(', ')+': '+problem,explanation:problem,
   fix:group.id.startsWith('MAL-')?'악성으로 신고된 패키지입니다. 바로 지우고, 설치된 컴퓨터의 비밀값을 바꾸세요.':fixText(item.ecosystem,item.name,next,direct),
   locations:hit.map(place=>({path:shownPath(place.path),line:null,version:place.pack.version,direct:place.pack.direct,dev:place.pack.dev})),coverage:hit.map(place=>coverKey('package',place.path)),
   evidence:null,package:{ecosystem:item.ecosystem,name:item.name,fixedVersion:next,fixedVersions:[...new Set(fixes.flatMap(value=>value.all))].slice(0,20)},
   ids:group.ids,links:[...group.ids.slice(0,4).map(id=>({label:id,url:advisoryLink(id)})),...text.links.slice(0,2).map(url=>({label:new URL(url).hostname,url}))],sources:['osv'],confidence:'high',fixAvailable:next!==null,
  });
 }
 return out;
}

/** Adds what Dependabot knows: a matching finding gets the source, an alert nobody else had becomes a finding of its own. */
export function mergeDependabot(found:FindingInput[],alerts:readonly DependabotAlert[]):FindingInput[]{
 const out=[...found];
 for(const alert of alerts){
  const names=alert.ids.map(id=>packageName(alert.ecosystem,alert.name,id)),known=out.find(item=>item.kind==='package'&&names.some(name=>name===item.fingerprint||item.same?.includes(name)));
  if(known){
   if(!known.sources.includes('dependabot')){known.sources.push('dependabot');if(alert.url)known.links=[{label:'Dependabot',url:alert.url},...known.links??[]];}
   known.severity=worst([known.severity,alert.severity]);
   // The same alert for another file of the repository that no lockfile here has.
   if(known.coverage.every(key=>key==='@github/dependabot')&&!known.locations.some(place=>place.path===alert.path)){known.locations.push({path:alert.path,line:null,version:null,direct:null,dev:alert.dev});known.coverage.push('@github/dependabot');}
   continue;
  }
  out.push({kind:'package',fingerprint:names[0]!,same:names,severity:alert.severity,title:alert.name+': '+alert.summary,explanation:alert.summary,fix:fixText(alert.ecosystem,alert.name,alert.fixedVersion,true),
   locations:[{path:alert.path,line:null,version:null,direct:null,dev:alert.dev}],coverage:['@github/dependabot'],package:{ecosystem:alert.ecosystem,name:alert.name,fixedVersion:alert.fixedVersion,fixedVersions:alert.fixedVersion?[alert.fixedVersion]:[]},
   ids:alert.ids,links:[...alert.url?[{label:'Dependabot',url:alert.url}]:[],...alert.ids.map(id=>({label:id,url:advisoryLink(id)}))],sources:['dependabot'],confidence:'high',fixAvailable:!!alert.fixedVersion});
 }
 return out;
}
export const codeAlertFindings=(alerts:readonly CodeAlert[]):FindingInput[]=>alerts.map(alert=>({
 kind:'code' as const,fingerprint:fingerprint('codeql',alert.tool,String(alert.number)),severity:alert.severity,title:alert.title,explanation:alert.message||alert.title,fix:'GitHub 경고의 권장 수정을 따르세요.',
 locations:[{path:alert.path,line:alert.line,version:null,direct:null,dev:null}],coverage:['@github/code'],ids:[alert.rule],links:alert.url?[{label:alert.tool+' #'+alert.number,url:alert.url}]:[],sources:['codeql'],confidence:'medium' as const,fixAvailable:false,
}));
export const secretAlertFindings=(alerts:readonly SecretAlert[]):FindingInput[]=>alerts.map(alert=>({
 kind:'secret' as const,fingerprint:fingerprint('secret-scanning',String(alert.number)),severity:'critical' as const,title:'저장소에 비밀값이 있음: '+alert.type,
 explanation:'커밋 기록에 '+alert.type+' 종류의 비밀값이 들어 있습니다. 값은 여기에 저장하거나 보여 주지 않습니다.',fix:'발급한 곳에서 이 비밀값을 폐기하고 새로 만드세요. 파일에서 지우는 것만으로는 기록에 남습니다.',
 locations:[{path:alert.path??'(위치를 읽지 못함)',line:alert.line,version:null,direct:null,dev:null}],coverage:['@github/secrets'],links:alert.url?[{label:'GitHub 경고 #'+alert.number,url:alert.url}]:[],sources:['secret-scanning'],confidence:'medium' as const,fixAvailable:true,
}));

/** Projects that ask for packages without any lockfile a version could be read from. */
export function missingLockfiles(snapshot:Snapshot):NotChecked[]{
 const folder=(path:string)=>path.includes('/')?path.slice(0,path.lastIndexOf('/')):'',names:Record<string,readonly string[]>={
  'package.json':['package-lock.json','npm-shrinkwrap.json','pnpm-lock.yaml','yarn.lock','bun.lock','bun.lockb','deno.lock'],'pyproject.toml':['uv.lock','poetry.lock','pdm.lock','Pipfile.lock','requirements.txt'],'Cargo.toml':['Cargo.lock'],
 };
 const asks:Record<string,RegExp>={'package.json':/"(?:dependencies|devDependencies|optionalDependencies)"\s*:\s*\{\s*"/,'pyproject.toml':/^\s*dependencies\s*=\s*\[\s*["']|^\[tool\.poetry\.dependencies\]/m,'Cargo.toml':/^\[(?:[a-z-]+\.)*dependencies/m};
 return snapshot.files.filter(file=>file.kind==='manifest').flatMap(file=>{
  const name=file.path.slice(file.path.lastIndexOf('/')+1),locks=names[name];
  if(!locks||!asks[name]!.test(file.text)||!(manifestNames as readonly string[]).includes(name))return [];
  for(let at=folder(file.path);;at=folder(at)){
   if(locks.some(lock=>snapshot.paths.has((at?at+'/':'')+lock))||snapshot.files.some(other=>folder(other.path)===at&&name==='pyproject.toml'&&lockfileKind(other.path)==='requirements.txt'))return [];
   if(!at)return [{path:shownPath(file.path),reason:'잠금 파일이 없어 설치되는 버전을 알 수 없음',kind:'package'}];
  }
 });
}
/** What the package check could not look at, per file. */
export function packageGaps(parsed:ParseOutcome,osv:OsvResult|null):{covered:{path:string;kind:string;packages:number}[];coveredPaths:Set<string>;notChecked:NotChecked[]}{
 const notChecked:NotChecked[]=parsed.failed.map(file=>({path:shownPath(file.path),reason:file.reason,kind:'package'})),covered:{path:string;kind:string;packages:number}[]=[],coveredPaths=new Set<string>();
 for(const file of parsed.files){
  const path=shownPath(file.path);
  if(!osv){notChecked.push({path,reason:'osv.dev 조회가 꺼져 있음',kind:'package'});continue;}
  const keys=file.packages.map(item=>packageKey(item as OsvPackage)),failed=keys.filter(key=>osv.failed.has(key)),incomplete=keys.filter(key=>osv.incomplete.has(key));
  if(failed.length)notChecked.push({path,reason:'패키지 '+failed.length+'개를 확인하지 못함'+(osv.error?': '+osv.error:''),kind:'package'});
  if(incomplete.length)notChecked.push({path,reason:'패키지 '+incomplete.length+'개의 취약점 설명을 읽지 못함',kind:'package'});
  const reasons=new Map<string,string[]>();
  for(const item of file.skipped)reasons.set(item.reason,[...reasons.get(item.reason)??[],item.name]);
  for(const [reason,list] of reasons)notChecked.push({path,reason:reason+': '+shownPath(list.slice(0,3).join(', '))+(list.length>3?' 외 '+(list.length-3)+'개':''),kind:'package'});
  if(failed.length)continue;
  covered.push({path,kind:'package',packages:file.packages.length});
  if(!incomplete.length)coveredPaths.add(file.path);
 }
 return {covered,coveredPaths,notChecked};
}
