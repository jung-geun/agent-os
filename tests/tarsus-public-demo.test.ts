import {mkdtempSync,readdirSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {ActivitySummary} from '@agent-os/contracts/personal-activity';
import {ProjectSummary} from '@agent-os/contracts/projects';
import {afterEach,describe,expect,it,vi} from 'vitest';
import {buildDemo} from '../apps/demo/src/build.ts';
import {readDemoBundle,scanDemoBundle,type DemoBundle} from '../apps/demo/src/bundle.ts';
import {sampleActivity,sampleProjects} from '../apps/demo/src/fixtures.ts';
import {demoResponse} from '../apps/demo/src/server.ts';

const dirs:string[]=[];
function fixture(){
 const dir=mkdtempSync(join(tmpdir(),'agentos-screen-demo-'));
 dirs.push(dir);
 return {dir,bundle:buildDemo(dir)};
}
afterEach(()=>{vi.unstubAllGlobals();for(const dir of dirs.splice(0))rmSync(dir,{force:true,recursive:true});});

describe('public demo — static console snapshots',()=>{
 it('builds only static files with typed synthetic examples; no fetch, script, submission or editable control',()=>{
  const fetch=vi.fn(()=>{throw new Error('Network access is forbidden');});
  vi.stubGlobal('fetch',fetch);
  const {dir,bundle}=fixture(),html=bundle['index.html'];
  expect(readdirSync(dir).sort()).toEqual(['demo.css','index.html']);
  expect(readDemoBundle(dir)).toEqual(bundle);
  for(const project of sampleProjects)expect(ProjectSummary.safeParse(project).success).toBe(true);
  expect(ActivitySummary.safeParse(sampleActivity).success).toBe(true);
  for(const text of ['달빛 도서관','태스크 콘솔','예시 에이전트','앱별 사용 시간','데모입니다'])expect(html).toContain(text);
  expect(html).not.toMatch(/<(?:script|form|iframe)\b/i);
  expect(html.match(/<main\b/g)).toHaveLength(1);
  const controls=html.match(/<(?:button|input|textarea|select)\b[^>]*>/g)??[];
  expect(controls.length).toBeGreaterThan(5);
  for(const control of controls){expect(control).toContain('disabled=""');expect(control).toContain('aria-describedby="demo-notice"');}
  expect([...html.matchAll(/\bhref="([^"]+)"/g)].map(match=>match[1])).toEqual(['/demo.css','#projects','#task-console','#activity','#task-console','#task-console']);
  expect(fetch).not.toHaveBeenCalled();
 });

 it('returns only the two static resources; no API, fallback, upgrade, or path resolution',()=>{
  const {bundle}=fixture(),respond=(method:string,path:string)=>demoResponse(bundle,method,path);
  for(const [path,name,mime] of [['/','index.html','text/html'],['/demo.css','demo.css','text/css']] as const){
   const res=respond('GET',path);
   expect(res.status).toBe(200);
   expect(res.body).toBe(bundle[name]);
   expect(res.headers['content-type']).toBe(mime+'; charset=utf-8');
   expect(res.headers['content-security-policy']).toMatch(/default-src 'none';.*connect-src 'none'; form-action 'none'/);
   expect(res.headers).not.toHaveProperty('set-cookie');
   expect(respond('HEAD',path)).toEqual({...res,body:''});
   for(const method of ['POST','DELETE','OPTIONS'])expect(respond(method,path)).toMatchObject({status:405,headers:{allow:'GET, HEAD'}});
  }
  for(const path of ['/api','/api/chat','/api/native-agent/sessions','/shared/api','/index.html','/main.ts','/.env','/%2e%2e/demo.css','//demo.css','/demo.css?x=1']){
   for(const method of ['GET','HEAD','POST','PUT'])expect(respond(method,path).status).toBe(404);
  }
 });

 it.each([
  ['<script>fetch("/anything")</script>','markup'],['<form></form>','markup'],['<button>실행</button>','control'],
  ['<link rel="preload" href="/extra"/>','resource'],['<a href="//example.invalid">링크</a>','local link'],
  ['fixture-box.example.invalid','host'],['192.0.2.20','IP'],['2001:db8::34','IP'],['/Users/fixture-owner/private','path'],
  ['sk-'+'sample-not-a-real-secret','text'],['/api/chat','API'],
 ])('rejects an unsafe HTML fixture (%s)',(injection,reason)=>{
  const {bundle}=fixture();
  expect(()=>scanDemoBundle({...bundle,'index.html':bundle['index.html'].replace('</body>',injection+'</body>')})).toThrow(reason);
 });

 it('rejects CSS subrequests and extra output files',()=>{
  const {bundle,dir}=fixture();
  const changed:DemoBundle={...bundle,'demo.css':bundle['demo.css']+'\na{background:url(//image.invalid/a.png)}'};
  expect(()=>scanDemoBundle(changed)).toThrow('CSS resource');
  writeFileSync(join(dir,'extra.js'),'');
  expect(()=>readDemoBundle(dir)).toThrow('Expected only');
 });
});
