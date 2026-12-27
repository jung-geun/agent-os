import type {SecurityFix,SecurityReviewEstimate,SecurityDetail,SecurityFinding,SecurityTarget,SecurityTargetList} from '@agent-os/contracts/security-check';
import {osvNotice} from '@agent-os/contracts/security-check';

/* Made-up results of the 보안 점검 for the screens: long names, every severity, state and kind. */
const id=(number:number)=>'00000000-0000-4000-8000-'+String(number).padStart(12,'0'),at='2026-12-26T00:00:00.000Z';
const finding=(number:number,change:Partial<SecurityFinding>):SecurityFinding=>({id:id(100+number),targetId:id(1),kind:'package',severity:'high',state:'open',title:'example-package 1.0.0: 예시 문제',explanation:'긴 입력을 받으면 멈출 수 있습니다.',fix:'example-package을(를) 1.0.5 이상으로 올리세요.',
 locations:[{path:'package-lock.json',line:null,version:'1.0.0',direct:true,dev:false}],evidence:null,package:{ecosystem:'npm',name:'example-package',fixedVersion:'1.0.5',fixedVersions:['1.0.5']},ids:['CVE-2026-0001','GHSA-aaaa-bbbb-cccc'],
 links:[{label:'CVE-2026-0001',url:'https://nvd.nist.gov/vuln/detail/CVE-2026-0001'},{label:'GHSA-aaaa-bbbb-cccc',url:'https://github.com/advisories/GHSA-aaaa-bbbb-cccc'}],sources:['osv'],confidence:'high',verified:false,fixAvailable:true,firstSeenAt:at,lastSeenAt:at,fixedAt:null,accepted:null,...change});
export function exampleSecurityTarget():SecurityTarget{
 return {id:id(1),name:'긴 이름을 가진 예시 프로젝트 example-project-with-a-very-long-name-without-spaces',root:'/home/example/code/a-folder-with-a-long-name/example-project-with-a-very-long-name-without-spaces',projectId:null,
  repo:{kind:'github',host:'github.com',path:'example/example-project',public:true},options:{osv:true,github:true},counts:{critical:1,high:1,medium:1,low:0,unknown:1},openTotal:4,createdAt:at,schedule:{enabled:true,autoFix:false,automationId:id(9)},
  lastScan:{id:id(2),targetId:id(1),kind:'scan',state:'partial',trigger:'web',startedAt:at,finishedAt:at,commit:'0'.repeat(40),covered:[{path:'package-lock.json',kind:'package',packages:120}],notCheckedTotal:240,
   notChecked:[{path:'services/legacy/Gemfile.lock',reason:'Ruby 잠금 파일은 아직 읽지 못함',kind:'package'},{path:'a/very/long/path/without/any/spaces/that/has/to/break/somewhere/pnpm-lock.yaml',reason:'읽을 수 없는 파일',kind:'package'}],changes:{new:[id(100)],reopened:[],fixed:[id(104)]},error:null},
  lastReview:{id:id(5),targetId:id(1),kind:'review',state:'partial',trigger:'owner',startedAt:at,finishedAt:at,commit:null,covered:[{path:'src/server.ts',kind:'code'}],notCheckedTotal:1,notChecked:[{path:'그 밖의 코드 파일 420개',reason:'검토 범위에 넣지 않음',kind:'code'}],changes:null,error:null}};
}
export const exampleSecurityList=():SecurityTargetList=>({items:[exampleSecurityTarget(),{...exampleSecurityTarget(),id:id(3),name:'새 폴더',counts:{critical:0,high:0,medium:0,low:0,unknown:0},openTotal:0,lastScan:null}],projects:[{id:'p1',name:'다른 예시 프로젝트',workDir:'/home/example/other'}],notice:osvNotice});
export const exampleSecurityReview=():SecurityReviewEstimate=>({files:38,filesLeft:420,bytes:590_000,tokens:350_000,cost:'large',codeAlerts:2});
const fix=(number:number,change:Partial<SecurityFix>):SecurityFix=>({id:id(200+number),findingId:id(100+number),targetId:id(1),state:'ready',branch:'agentos/security-example-package-with-a-very-long-name-0000000'+number,base:'main',title:'예시',url:null,error:null,publish:false,canPublish:true,sessionId:null,
 tests:{status:'passed',command:'corepack pnpm run test --reporter=a-very-long-option-without-any-spaces-in-it',confirmed:true},files:['package.json','package-lock.json'],insertions:4,deletions:4,resolved:true,createdAt:at,finishedAt:at,...change});
export const exampleSecurityDetail=():SecurityDetail=>({target:exampleSecurityTarget(),fixes:[fix(1,{}),fix(2,{state:'failed',error:'바뀐 것이 없습니다.'})],findings:[
 finding(0,{kind:'workflow',severity:'critical',state:'new',title:'외부 PR의 코드를 비밀값이 있는 권한으로 받음 (job build-and-publish-everything-for-every-platform)',package:null,ids:[],links:[],locations:[{path:'.github/workflows/release-with-a-long-file-name.yml',line:18,version:null,direct:null,dev:null}],evidence:'ref: ${{ github.event.pull_request.head.sha }}',sources:['rule:target-checkout']}),
 finding(1,{}),
 finding(2,{severity:'medium',title:'@scope/another-package-with-a-very-long-name-and-no-spaces 2.3.4-beta.5: 예시',locations:Array.from({length:22},(_,index)=>({path:'packages/part-'+index+'/package-lock.json',line:null,version:'2.3.4',direct:false,dev:true})),fixAvailable:false}),
 finding(3,{severity:'unknown',title:'설명을 읽지 못한 취약점'}),
 finding(4,{state:'fixed',fixedAt:at}),finding(5,{state:'accepted',accepted:{reason:'테스트에서만 씁니다',until:'2027-03-26T00:00:00.000Z',by:'owner'}}),
]});
export const exampleSecurityDiff=()=>({diff:'--- a/package-lock.json\n+++ b/package-lock.json\n@@ -10 +10 @@\n-  "version": "1.0.0"\n+  "version": "1.0.5", "resolved": "https://registry.example.com/example-package-with-a-very-long-name/-/example-package-1.0.5.tgz"',truncated:true});
