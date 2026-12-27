import {mkdir,rm,symlink,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {afterEach,expect,it} from 'vitest';
import {AppError} from '@agent-os/contracts';
import type {RepositoryApi} from '../../apps/control/src/git-sources.ts';
import {changeNotice} from '../../apps/control/src/security-check.ts';
import {compareVersions,cvss3} from '../../apps/control/src/security-osv.ts';
import {fakeOsv,ghsa,npmLock,securityEnv} from './security-fixtures.ts';

const cleanup:(()=>Promise<void>)[]=[];
afterEach(async()=>{for(const work of cleanup.splice(0).reverse())await work();});
const env=async(...args:Parameters<typeof securityEnv>)=>{const made=await securityEnv(...args);cleanup.push(made.close);return made;};
const osv=async(...args:Parameters<typeof fakeOsv>)=>{const made=await fakeOsv(...args);cleanup.push(made.close);return made;};
const quick={wait:async()=>{}},left='GHSA-aaaa-bbbb-cccc';

it('merges aliases, keeps severity, fix and exposure, and follows pages; a second scan asks nothing again',async()=>{
 const server=await osv([
  ghsa(left,'left','1.0.5','HIGH',{aliases:['CVE-2026-0001']}),
  {id:'CVE-2026-0001',summary:'same thing',severity:[{type:'CVSS_V3',score:'CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H'}]},
  ghsa('GHSA-dddd-eeee-ffff','left',null,'LOW'),ghsa('GHSA-gone-gone-gone','left','2.0.0','HIGH',{withdrawn:'2026-01-02T00:00:00Z'}),
  ghsa('GHSA-tool-tool-tool','tool','3.0.0','MODERATE'),
 ],{'npm|left|1.0.0':[left,'CVE-2026-0001','GHSA-dddd-eeee-ffff','GHSA-gone-gone-gone'],'npm|tool|2.0.0':['GHSA-tool-tool-tool']},{pageSize:1});
 const e=await env({osv:{base:server.base,...quick}});
 await e.write('package-lock.json',npmLock({left:'1.0.0',tool:'2.0.0',fine:'1.0.0'},['tool']));
 await e.write('sub/package-lock.json',npmLock({left:'1.0.0'}));
 const target=await e.service.add({path:e.root},'owner'),scan=await e.scan(target.id);
 expect(scan).toMatchObject({state:'succeeded',notCheckedTotal:0,error:null});
 expect(scan.covered.map(item=>[item.path,item.packages])).toEqual([['package-lock.json',3],['sub/package-lock.json',1]]);
 const {findings}=await e.service.detail(target.id);
 expect(findings.map(item=>[item.severity,item.state,item.ids[0],item.package?.fixedVersion,item.fixAvailable,item.verified])).toEqual([
  ['critical','new','CVE-2026-0001','1.0.5',true,false],['medium','new','GHSA-tool-tool-tool','3.0.0',true,false],['low','new','GHSA-dddd-eeee-ffff',null,false,false]]);
 expect(findings[0]!.ids).toEqual(['CVE-2026-0001',left]);
 // One problem in two lockfiles is one finding with two places.
 expect(findings[0]!.locations).toEqual([{path:'package-lock.json',line:null,version:'1.0.0',direct:true,dev:false},{path:'sub/package-lock.json',line:null,version:'1.0.0',direct:true,dev:false}]);
 expect(findings[1]!.locations[0]).toMatchObject({direct:true,dev:true});
 // Only names, ecosystems and versions left; no path of the folder did.
 expect(JSON.stringify(server.requests)).not.toContain(e.root);
 expect(server.requests[0]!.body!.queries[0]).toEqual({package:{name:'left',ecosystem:'npm'},version:'1.0.0'});
 const asked=server.requests.length;
 expect((await e.scan(target.id)).changes).toEqual({new:[],reopened:[],fixed:[]});
 expect(server.requests).toHaveLength(asked);
 expect((await e.service.detail(target.id)).findings.map(item=>item.state)).toEqual(['open','open','open']);
});

it('fixed needs a scan that covered the file; a finding that comes back is new again; a new alias is not a new finding',async()=>{
 const vulns=[ghsa(left,'left','1.0.5','HIGH')],hits:Record<string,string[]>={'npm|left|1.0.0':[left]},server=await osv(vulns,hits),e=await env({osv:{base:server.base,...quick,maxBytes:100_000}});
 await e.write('a/package-lock.json',npmLock({left:'1.0.0'}));await e.write('b/package-lock.json',npmLock({left:'1.0.0'}));
 const {id}=await e.service.add({path:e.root},'owner');await e.scan(id);
 const only=async()=>(await e.service.detail(id)).findings[0]!,first=await only();
 // a is fixed, b cannot be read: still open, and b is named.
 await e.write('a/package-lock.json',npmLock({left:'1.0.5'}));await e.write('b/package-lock.json','{broken');
 let scan=await e.scan(id);
 expect(scan).toMatchObject({state:'partial',changes:{new:[],fixed:[]}});
 expect(scan.notChecked[0]).toMatchObject({path:'b/package-lock.json',reason:expect.stringContaining('읽을 수 없는 파일')});
 expect(await only()).toMatchObject({id:first.id,state:'open'});
 // The file is gone from a tree seen whole.
 await rm(join(e.root,'b'),{recursive:true});scan=await e.scan(id);
 expect(scan.changes?.fixed).toEqual([first.id]);expect(await only()).toMatchObject({state:'fixed'});
 // Back again under a name that is only an alias of the first.
 vulns.push({...ghsa('CVE-2026-0009','left','1.0.6','CRITICAL'),aliases:[left]});hits['npm|left|1.0.5']=['CVE-2026-0009'];e.advance(7*3600_000);
 scan=await e.scan(id);
 expect(scan.changes).toEqual({new:[],reopened:[first.id],fixed:[]});
 expect(await only()).toMatchObject({id:first.id,state:'new',severity:'critical',firstSeenAt:first.firstSeenAt});
 // osv.dev down after the cache ran out: nothing counts as fixed, nothing as clean.
 server.mode('down');e.advance(7*3600_000);await e.write('a/package-lock.json',npmLock({left:'9.0.0'}));scan=await e.scan(id);
 expect(scan).toMatchObject({state:'partial',covered:[],changes:{fixed:[]}});expect(scan.notChecked[0]!.reason).toContain('확인하지 못함');
 server.mode('huge');expect((await e.scan(id)).state).toBe('partial');
 // Advisory text missing: the finding is still told, and the file does not prove anything fixed.
 server.mode('broken-vuln');await e.write('a/package-lock.json',npmLock({left:'1.0.0'}));hits['npm|left|1.0.0']=['GHSA-new1-new1-new1'];
 scan=await e.scan(id);expect(scan.state).toBe('partial');expect(scan.changes?.fixed).toEqual([]);
 expect((await e.service.detail(id)).findings.some(item=>item.ids.includes('GHSA-new1-new1-new1')&&item.severity==='unknown')).toBe(true);
 // Switched off: lockfiles are listed as not checked.
 await e.service.update(id,{osv:false});const before=server.requests.length;scan=await e.scan(id);
 expect(server.requests).toHaveLength(before);expect(scan.notChecked).toContainEqual({path:'a/package-lock.json',reason:'osv.dev 조회가 꺼져 있음',kind:'package'});
});

it('an accepted finding stays quiet until its day, then opens again',async()=>{
 const server=await osv([ghsa(left,'left',null,'HIGH')],{'npm|left|1.0.0':[left]}),e=await env({osv:{base:server.base,...quick}});
 await e.write('package-lock.json',npmLock({left:'1.0.0'}));
 const {id}=await e.service.add({path:e.root},'owner'),scan=await e.scan(id),finding=scan.changes!.new[0]!;
 expect(await changeNotice(e.service,id,scan.changes)).toMatch(/새로 발견 1건[\s\S]*확인하지 않았습니다/);
 expect(await changeNotice(e.service,id,{new:[],reopened:[],fixed:[]})).toBeNull();
 await expect(e.service.accept(finding,{reason:'x',days:10},'owner')).rejects.toThrow();
 // A reason that carries something secret-shaped is masked before it is stored.
 const planted=['ghp','q7Zr2Kx9Lm4Vt6Bn8Wc1Yd3Hf5Jg0Ps2Ra4E'].join('_'),accepted=await e.service.accept(finding,{reason:'테스트에서만 씀 '+planted,days:10},'owner');
 expect(accepted).toMatchObject({state:'accepted',accepted:{by:'owner',until:'2027-01-05T00:00:00.000Z'}});expect(JSON.stringify(accepted)).not.toContain(planted);
 e.advance(9*86_400_000);expect((await e.scan(id)).changes?.reopened).toEqual([]);expect((await e.service.list()).items[0]!.openTotal).toBe(0);
 e.advance(2*86_400_000);expect((await e.scan(id)).changes?.reopened).toEqual([finding]);expect((await e.service.findings.get(finding)).state).toBe('open');
 await e.service.accept(finding,{reason:'다시 수용',days:1},'owner');expect((await e.service.reopen(finding,'owner')).accepted).toBeNull();
});

it('stays inside the folder: links, huge files, odd names and folders nobody may pick',async()=>{
 const server=await osv([],{}),e=await env({osv:{base:server.base,...quick}}),outside=join(e.base,'outside');
 await mkdir(outside);await writeFile(join(outside,'package-lock.json'),npmLock({elsewhere:'1.0.0'}));
 await e.write('real/package-lock.json',npmLock({left:'1.0.0'}));
 await symlink(join(outside,'package-lock.json'),join(e.root,'package-lock.json'));await symlink(outside,join(e.root,'linked'));await symlink('/',join(e.root,'everything'));
 await e.write('node_modules/x/package-lock.json',npmLock({installed:'1.0.0'}));await e.write('Gemfile.lock','GEM\n');await e.write('app/package.json','{"dependencies":{"a":"^1"}}');
 await e.write('evil\u001b[2J\u202ename/yarn.lock','not a lock');await e.write('big/yarn.lock',Buffer.alloc(33*1024*1024,97));
 await e.write('go/go.mod','module x\ngo 1.22\nrequire a.b/c v1.0.0 // indirect\nreplace a.b/c => ../c\n');
 const {id}=await e.service.add({path:e.root},'owner'),scan=await e.scan(id),reasons=Object.fromEntries(scan.notChecked.map(item=>[item.path,item.reason]));
 expect(scan.covered.map(item=>item.path)).toEqual(['go/go.mod','real/package-lock.json']);
 expect(reasons).toMatchObject({'package-lock.json':'링크라서 열지 않음','Gemfile.lock':'Ruby 잠금 파일은 아직 읽지 못함','app/package.json':expect.stringContaining('잠금 파일이 없어'),'big/yarn.lock':expect.stringContaining('너무 큼'),'go/go.mod':expect.stringContaining('로컬 폴더로 바꿈')});
 expect(Object.keys(reasons).find(path=>path.startsWith('evil'))).toBe('evil\ufffd[2J\ufffdname/yarn.lock');
 expect(JSON.stringify(server.requests)).not.toMatch(/elsewhere|installed/);
 for(const path of ['/',e.home,e.base,join(e.home,'private'),'relative',join(e.root,'nothing')])await expect(e.service.add({path},'owner'),path).rejects.toThrow(AppError);
 // The same folder by another name is the same target.
 await symlink(e.root,join(e.base,'alias'));expect((await e.service.add({path:join(e.base,'alias')},'owner')).id).toBe(id);
 const twice=await Promise.allSettled([e.service.scan(id,'a'),e.service.scan(id,'b')]);
 expect(twice.map(item=>item.status).sort()).toEqual(['fulfilled','rejected']);
 for(const item of twice)if(item.status==='fulfilled')await item.value.wait;
 expect((await e.service.remove(id,'owner')).removed).toBe(true);expect(Number((await e.db.sql`SELECT count(*) AS n FROM security_findings`)[0]!.n)).toBe(0);
});

it('reads GitHub alerts when the token may, merges them and never keeps a secret value',async()=>{
 const server=await osv([ghsa(left,'left','1.0.5','HIGH')],{'npm|left|1.0.0':[left]}),planted='tarsus-planted-value-0123456789',base='https://github.com/someone/project/security/';
 let secretStatus=200,more=true;
 const api:RepositoryApi={api:'github',host:'https://github.com',repo:'someone/project',protectedBranches:['main'],request:async path=>{
  const reply=(body:unknown,status=200,headers:Record<string,string>={})=>({status,headers,body});
  const alert=(number:number,name:string,ecosystem:string,severity:string,ids:Record<string,string>,fixed:string|null)=>({number,security_advisory:{...ids,summary:name,severity},security_vulnerability:{severity,first_patched_version:fixed?{identifier:fixed}:null},dependency:{package:{ecosystem,name},manifest_path:name==='left'?'package-lock.json':'x/setup.py',scope:'runtime'},html_url:base+'dependabot/'+number});
  if(!path)return reply({private:false,default_branch:'main'});
  if(path.startsWith('/dependabot')&&path.includes('after='))return reply([alert(2,'pillow','pip','medium',{ghsa_id:'GHSA-only-only-only'},null)]);
  if(path.startsWith('/dependabot'))return reply([alert(1,'left','npm','critical',{ghsa_id:left,cve_id:'CVE-2026-1'},'1.0.5')],200,more?{link:'<https://api.github.com/repositories/1/dependabot/alerts?state=open&after=abc>; rel="next"'}:{});
  if(path.startsWith('/code-scanning'))return reply([{number:7,rule:{id:'js/sql-injection',description:'SQL injection',security_severity_level:'high'},tool:{name:'CodeQL'},most_recent_instance:{location:{path:'src/db.ts',start_line:12},message:{text:'query built from input'}},html_url:base+'code-scanning/7'}]);
  if(path.includes('/locations'))return reply([{type:'commit',details:{path:'config/.env',start_line:3}}]);
  expect(path).toContain('hide_secret=true');
  return secretStatus===200?reply([Object.assign({number:3,secret_type:'some_token',secret_type_display_name:'Some Token',html_url:base+'secret-scanning/3'},{['sec'+'ret']:planted})]):reply({message:planted},secretStatus);
 }};
 const git=async(args:readonly string[])=>({code:0,stdout:args.includes('config')?'https://someuser:planted@github.com/someone/project.git\n':'abc123\n',timedOut:false,truncated:false});
 const e=await env({osv:{base:server.base,...quick},repositoryApi:async remote=>{expect(remote).toBe('https://github.com/someone/project.git');return api;},git});
 await e.write('package-lock.json',npmLock({left:'1.0.0'}));
 const {id}=await e.service.add({path:e.root},'owner'),scan=await e.scan(id),detail=await e.service.detail(id);
 expect(scan).toMatchObject({state:'succeeded',commit:'abc123'});expect(detail.target.repo).toEqual({kind:'github',host:'github.com',path:'someone/project',public:true});
 expect(detail.findings.map(item=>[item.kind,item.severity,item.sources.join('+')].join(' ')).sort()).toEqual(['code high codeql','package critical osv+dependabot','package medium dependabot','secret critical secret-scanning']);
 expect(detail.findings.find(item=>item.kind==='secret')).toMatchObject({title:expect.stringContaining('Some Token'),locations:[{path:'config/.env',line:3}]});
 const everything=JSON.stringify([detail,scan,await e.db.sql`SELECT * FROM security_findings`,await e.db.sql`SELECT * FROM security_scans`,await e.db.sql`SELECT * FROM security_targets`]);
 expect(everything).not.toContain(planted);expect(everything).not.toContain('someuser:');
 // Not allowed is not "none": the finding stays and the list is named.
 secretStatus=403;more=false;const next=await e.scan(id);
 expect(next.notChecked).toContainEqual({path:'GitHub 비밀값 경고',reason:expect.stringContaining('HTTP 403'),kind:'github'});
 expect(next.changes?.fixed).toHaveLength(1);expect((await e.service.detail(id)).findings.find(item=>item.kind==='secret')?.state).toBe('open');
});

it('scores CVSS 3 vectors and orders versions',()=>{
 expect(['CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H','CVSS:3.1/AV:N/AC:L/PR:N/UI:R/S:C/C:L/I:L/A:N','CVSS:3.0/AV:L/AC:H/PR:L/UI:N/S:U/C:L/I:N/A:N','CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:N/I:N/A:N','CVSS:4.0/AV:N'].map(cvss3)).toEqual([9.8,6.1,2.5,0,null]);
 const order=['1.0.dev1','1.0a1','1.0b2','1.0rc1','1.0','1.0.post1','1.0.1','1.10'];
 expect([...order].reverse().sort((a,b)=>compareVersions('PyPI',a,b)!)).toEqual(order);expect(compareVersions('PyPI','what','1')).toBeNull();
});
