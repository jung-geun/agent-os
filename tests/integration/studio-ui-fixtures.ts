// A busy library and one artifact of every kind for the artifact windows (docs/artifacts.md): ui-window-audit-fixtures.ts wires them in,
// studio-viewer-browser.test.ts stores the same contents through the real routes.
import type {Page} from 'playwright';
import {isStructuredKind,StudioCreate,studioContentProblem,studioFilesBytes,studioFrameable,studioHasFrame,type StudioArtifact,type StudioDetail,type StudioKind,type StudioVersionContent} from '@agent-os/contracts/studio';
import {studioSharingLockedMessage,type StudioLogEntry,type StudioShare,type StudioSharingState,type StudioViewerAccount} from '@agent-os/contracts/studio-share';
import {studioFrameHeaders,studioFrameHtml} from '../../apps/control/src/studio-frame.ts';
import {studioQuestion} from '../../apps/web/src/studio-model.ts';

const uuid=(n:number)=>'00000000-0000-4000-8000-'+String(n).padStart(12,'0');
const page=`<!doctype html><html lang="ko"><head><meta charset="utf-8"><title>분기 보고</title><link rel="stylesheet" href="style.css"></head><body>
<header><h1 id="title">2026년 4분기 매출 보고</h1><p class="lead">목표의 104%를 달성했습니다. 구독 매출이 성장의 대부분을 만들었습니다.</p></header>
<main><section class="cards"><article id="total"><h2>총매출</h2><p class="figure">12.4억 원</p><p>전 분기보다 18% 늘었습니다.</p></article><article><h2>신규 고객</h2><p class="figure">1,284곳</p><p>해지율은 1.9%입니다.</p></article><article><h2>이익률</h2><p class="figure">31%</p><p>서버 비용이 7% 줄었습니다.</p></article></section>
<p><button type="button" id="more">자세히</button> <span id="state">접힘</span></p></main><script src="app.js"></script></body></html>`;
const style='body{margin:0;padding:28px;font:16px/1.6 system-ui,sans-serif;color:#1d2733;background:#f7f9fc}\nh1{margin:0;font-size:28px}\n.lead{color:#46586b}\n.cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:16px}\narticle{padding:18px;border-radius:12px;background:#fff;border:1px solid #dde5ed}\nh2{margin:0;font-size:15px;color:#46586b}\n.figure{margin:4px 0;font-size:26px;font-weight:700;color:#1f5fa8}\nbutton{padding:8px 16px;border:0;border-radius:8px;background:#1f5fa8;color:#fff}\n';
const markdown=`# 배포 절차

이 문서는 **배포 순서**와 되돌리는 방법을 정리합니다. 자세한 규칙은 \`docs/release.md\`에 있습니다.

1. 변경 사항을 확인합니다.
2. 새 버전을 옆에 띄우고 상태를 봅니다.
3. 문제가 없으면 요청을 넘깁니다.

\`\`\`mermaid
flowchart LR
  A[빌드] --> B{검사 통과?}
  B -->|예| C[배포]
  B -->|아니요| D[수정]
  D --> A
\`\`\`

| 단계 | 담당 | 시간 |
|:-----|:----:|-----:|
| 빌드 | CI | 4분 |
| 검사 | 에이전트 | 12분 |

\`\`\`ts
export const ready = (state: string): boolean => state === 'ok'; // 상태 확인
\`\`\`

> 되돌리기는 한 번의 명령으로 끝나야 합니다.
`;
export const studioContents:Readonly<Record<StudioKind|'markdown'|'script'|'plantuml'|'python',{title:string;kind:StudioKind;entry:string;files:Record<string,string>}>>={
 web:{title:'2026년 4분기 매출 보고 페이지',kind:'web',entry:'index.html',files:{'index.html':page,'style.css':style,'app.js':"const state=document.getElementById('state');\nconst more=document.getElementById('more');\nmore.addEventListener('click',()=>{state.textContent='펼침';});\nmore.dataset.ready='true';\n"}},
 design:{title:'앱 첫 화면 시안',kind:'design',entry:'index.html',files:{'index.html':'<!doctype html><title>시안</title><style>body{margin:0;font:16px system-ui;background:linear-gradient(#e8f0fb,#fff);min-height:100vh;display:grid;place-items:center}div{padding:32px;border-radius:20px;background:#fff;box-shadow:0 10px 40px #1d27331a}</style><div><h1>안녕하세요</h1><p>오늘 할 일이 3개 있습니다.</p></div>'}},
 code:{title:'주문 처리 순서',kind:'code',entry:'order.mmd',files:{'order.mmd':'sequenceDiagram\n  participant 고객\n  participant 서버\n  고객->>서버: 주문 요청\n  서버-->>고객: 접수 번호\n  Note over 고객,서버: 결제는 따로 처리합니다\n'}},
 markdown:{title:'배포 절차.md',kind:'code',entry:'README.md',files:{'README.md':markdown}},
 script:{title:'합계 계산 스크립트',kind:'code',entry:'sum.js',files:{'sum.js':"// 배열의 합계를 출력합니다.\nconst values = [3, 5, 8];\nconst total = values.reduce((sum, value) => sum + value, 0);\nconsole.log('합계', total);\n"}},
 plantuml:{title:'로그인 흐름 (PlantUML)',kind:'code',entry:'login.puml',files:{'login.puml':'@startuml\nactor 사용자\nparticipant "인증 서버" as Auth\n사용자 -> Auth : 로그인\nalt 성공\n  Auth --> 사용자 : 세션\nelse 실패\n  Auth --> 사용자 : 오류\nend\n@enduml\n'}},
 python:{title:'log_report.py',kind:'code',entry:'log_report.py',files:{'log_report.py':'"""로그에서 오류 수를 셉니다."""\nfrom pathlib import Path\n\n\ndef count_errors(path: Path) -> int:\n    # 한 줄씩 읽어 메모리를 아낍니다.\n    with path.open(encoding="utf-8") as lines:\n        return sum(1 for line in lines if "ERROR" in line)\n\n\nif __name__ == "__main__":\n    print(count_errors(Path("server.log")))\n'}},
 document:{title:'회의록: 신규 기능 우선순위와 일정 조정에 대한 논의 (제목이 두 줄로 넘어가는 긴 예시)',kind:'document',entry:'document.json',files:{'document.json':JSON.stringify({blocks:[{type:'markdown',text:markdown},{id:'next',type:'markdown',text:'## 다음 회의\n\n- 일정 확정\n- 담당자 지정'}]})}},
 slides:{title:'신제품 소개',kind:'slides',entry:'slides.json',files:{'slides.json':JSON.stringify({aspect:'16:9',slides:[
  {layout:'title-content',elements:[{type:'markdown',x:6,y:7,w:88,h:16,text:'# 신제품이 푸는 문제',fontSize:28},{type:'markdown',x:6,y:28,w:40,h:50,text:'- 반복 작업이 많습니다\n- 도구가 흩어져 있습니다\n- 기록이 남지 않습니다'},{type:'chart',x:50,y:24,w:44,h:58,chart:{type:'bar',title:'주당 반복 작업 시간',categories:['영업','지원','개발'],series:[{name:'지금',values:[9,12,6]},{name:'도입 후',values:[4,5,3]}]}},{type:'shape',x:6,y:84,w:30,h:10,shape:'rounded',fill:'#1f5fa8',text:'목표: 절반으로'},{type:'shape',x:38,y:89,w:10,h:0,shape:'arrow',stroke:'#1f5fa8'}],notes:'숫자는 **설문 결과**입니다. 출처를 말합니다.'},
  {layout:'section',background:'#16324f',elements:[{type:'markdown',x:10,y:40,w:80,h:20,align:'center',text:'# 어떻게 다른가'}]},
  {layout:'blank',elements:[]}]})}},
 spreadsheet:{title:'월별 예산',kind:'spreadsheet',entry:'spreadsheet.json',files:{'spreadsheet.json':JSON.stringify({sheets:[{name:'예산',columnWidths:{A:140},cells:{A1:{value:'항목',format:{bold:true}},B1:{value:'계획',format:{bold:true}},C1:{value:'실제',format:{bold:true}},D1:{value:'차이',format:{bold:true}},
  A2:{value:'서버'},B2:{value:1200000,format:{number:'#,##0'}},C2:{value:1115000,format:{number:'#,##0'}},D2:{formula:'=C2-B2',format:{number:'#,##0'}},A3:{value:'인건비'},B3:{value:8400000,format:{number:'#,##0'}},C3:{value:8650000,format:{number:'#,##0'}},D3:{formula:'=C3-B3',format:{number:'#,##0'}},
  A4:{value:'합계',format:{bold:true,fill:'#e6eef8'}},B4:{formula:'=SUM(B2:B3)',format:{number:'#,##0',bold:true}},C4:{formula:'=SUM(C2:C3)',format:{number:'#,##0',bold:true}},D4:{formula:'=IF(C4>B4,"초과","이내")'},A5:{value:'집행률'},B5:{formula:'=C4/B4',format:{number:'0.0%'}},A6:{value:'외부 값'},B6:{formula:'=WEBSERVICE("https://example.invalid")',value:'저장된 값'}}},{name:'메모',cells:{A1:{value:'빈 시트가 아닙니다'}}}]})}},
 data:{title:'지역별 판매',kind:'data',entry:'data.json',files:{'data.json':JSON.stringify({columns:[{key:'month',label:'월',type:'text'},{key:'seoul',label:'서울',type:'number'},{key:'busan',label:'부산',type:'number'},{key:'done',label:'마감',type:'boolean'}],rows:[['7월',320,180,true],['8월',350,175,true],['9월',410,220,true],['10월',390,240,true],['11월',460,265,true],['12월',null,280,false]],charts:[{type:'line',title:'월별 추이',x:'month',y:['seoul','busan']},{type:'pie',title:'부산 월별 비중',x:'month',y:['busan']}]})}},
 whiteboard:{title:'서비스 구조 메모',kind:'whiteboard',entry:'whiteboard.json',files:{'whiteboard.json':JSON.stringify({elements:[{type:'shape',id:'web',x:0,y:0,w:170,h:70,shape:'rounded',text:'웹 콘솔'},{type:'shape',id:'api',x:280,y:0,w:170,h:70,shape:'rect',text:'Control API',fill:'#dff1e4',stroke:'#2f9461'},{type:'shape',id:'ok',x:300,y:140,w:130,h:90,shape:'diamond',text:'허용?',fill:'#fff6e5',stroke:'#cf6a17'},{type:'note',id:'n',x:0,y:130,w:190,h:90,text:'아티팩트 코드는 격리된 화면에서만 실행'},{type:'text',id:'t',x:0,y:250,text:'2026-12 정리',fontSize:16},{type:'arrow',id:'a1',from:{id:'web'},to:{id:'api'},label:'요청'},{type:'arrow',id:'a2',from:{id:'api'},to:{id:'ok'}}]})}},
};
export const studioNames=Object.keys(studioContents) as (keyof typeof studioContents)[];
// A fixture that broke its own kind's rules would show an error screen and pass for a view.
for(const item of Object.values(studioContents)){StudioCreate.parse(item);const wrong=studioContentProblem(item.kind,item.files,item.entry);if(wrong)throw new Error(item.title+': '+wrong);}

const at=(minutesAgo:number)=>new Date(Date.now()-minutesAgo*60_000).toISOString();
export const studioId=(name:keyof typeof studioContents)=>uuid(9000+studioNames.indexOf(name));
const versionCount=(name:keyof typeof studioContents)=>name==='web'?4:1;
const artifactOf=(name:keyof typeof studioContents,index:number):StudioArtifact=>{const {title,kind,entry,files}=studioContents[name];return {id:studioId(name),title,kind,sessionId:null,runId:null,pinned:index<2,archivedAt:null,createdAt:at(9000),updatedAt:at(4+index*190),openedAt:null,currentVersion:versionCount(name),entry,size:studioFilesBytes(files),frameable:studioFrameable(kind,entry)};};
export const studioArtifacts=studioNames.map(artifactOf);
const versionsOf=(name:keyof typeof studioContents):StudioDetail['versions']=>{const count=versionCount(name),{entry,files}=studioContents[name];return Array.from({length:count},(_,index)=>({version:count-index,entry,sha256:'0'.repeat(64),size:studioFilesBytes(files)-index*120,author:index===1?'owner' as const:'agent' as const,note:index===0&&count>1?'제목과 카드 색을 바꾸고 이익률 카드를 더함':null,createdAt:at(10+index*300)}));};

/** The side conversation of the web artifact: one answered question about a part, one still being worked on. */
export const studioSession=uuid(9100);
const sessionDetail=()=>{
 const {title,kind}=studioContents.web,artifact={id:studioId('web'),title,kind},run=(n:number,prompt:string,done:boolean)=>({id:uuid(9110+n),sessionId:studioSession,parentRunId:null,role:'main',prompt,state:done?'succeeded':'running',finalText:done?'총매출은 `app.js`가 아니라 HTML에 직접 적힌 값입니다. 12.4억 원은 **구독 9.1억**과 **일회성 3.3억**을 더한 숫자입니다.':null,errorCode:null,errorMessage:null,model:'model-a',totalTokens:900,turns:1,createdAt:at(6-n),startedAt:at(6-n),finishedAt:done?at(5):null,attachments:[]});
 return {session:{id:studioSession,title:'아티팩트: '+title,channel:'console',externalRef:null,parentSessionId:null,connectionId:null,model:null,createdAt:at(8),updatedAt:at(1)},events:[],lastSeq:0,truncated:false,
  runs:[run(1,studioQuestion(artifact,4,'이 숫자는 어떻게 나온 건가요?',{text:'총매출 12.4억 원 전 분기보다 18% 늘었습니다.',tag:'article',selector:'#total'}),true),run(2,studioQuestion(artifact,4,'카드를 두 줄로 정리해 주세요.',null),false)]};
};

type Answer={status?:number;body:unknown;/** Not JSON: sent as it is with these headers (the sandboxed frame's document). */raw?:Record<string,string>};
// ---- sharing (studio-share.tsx, viewer-app.tsx) ----
const minutesAgo=(minutes:number)=>new Date(Date.UTC(2026,11,22,5,0)-minutes*60_000).toISOString();
const shareViewers:StudioViewerAccount[]=[
 {id:uuid(701),login:'jiwoo.kim@example.com',state:'active',createdAt:minutesAgo(9000),inviteExpiresAt:null,lastSignInAt:minutesAgo(35),sessions:2,shares:3},
 {id:uuid(702),login:'a.very.long.address.for.a.reviewer+quarterly-report@partner-company.example.com',state:'invited',createdAt:minutesAgo(90),inviteExpiresAt:minutesAgo(-4000),lastSignInAt:null,sessions:0,shares:1},
 {id:uuid(703),login:'minseo',state:'invite-expired',createdAt:minutesAgo(9000),inviteExpiresAt:minutesAgo(3000),lastSignInAt:null,sessions:0,shares:0},
 {id:uuid(704),login:'former.colleague@example.com',state:'disabled',createdAt:minutesAgo(90_000),inviteExpiresAt:null,lastSignInAt:minutesAgo(20_000),sessions:0,shares:1},
];
const shareLog:StudioLogEntry[]=[
 {at:minutesAgo(3),type:'opened',viewer:'jiwoo.kim@example.com',artifactId:uuid(1),address:'203.0.113.*'},
 {at:minutesAgo(4),type:'sign-in',viewer:'jiwoo.kim@example.com',artifactId:null,address:'203.0.113.*'},
 {at:minutesAgo(9),type:'sign-in-failed',viewer:null,artifactId:null,address:'2001:db8:1::*'},
 {at:minutesAgo(10),type:'sign-in-locked',viewer:null,artifactId:null,address:'2001:db8:1::*'},
 {at:minutesAgo(300),type:'refused',viewer:'a.very.long.address.for.a.reviewer+quarterly-report@partner-company.example.com',artifactId:null,address:'198.51.100.*'},
 {at:minutesAgo(900),type:'password-set',viewer:'jiwoo.kim@example.com',artifactId:null,address:'이 컴퓨터'},
];
const sharedLink='https://agent.example.com/shared/'+uuid(801);
const sharing=(more:Partial<StudioSharingState>={}):StudioSharingState=>({open:true,reason:null,publicOrigin:'https://agent.example.com',viewers:shareViewers,...more});
const shareOf=(more:Partial<StudioShare>={}):StudioShare=>({id:uuid(801),url:sharedLink,viewerIds:[uuid(701),uuid(702)],expiresAt:minutesAgo(-9000),expired:false,version:null,createdAt:minutesAgo(500),...more});
/** The answers of the sharing routes for one state of the dialog. */
const shareAnswers=(state:StudioSharingState,share:StudioShare|null,log:StudioLogEntry[]=shareLog)=>(_method:string,pathname:string):Answer|null=>
 pathname==='/api/studio/sharing'?{body:state}:pathname==='/api/studio/sharing/log'?{body:{items:log}}:/^\/api\/studio\/artifacts\/[^/]+\/share$/.test(pathname)?{body:{share}}:null;
/** As the source has it today: locked, without a public address. */
const lockedSharing=shareAnswers(sharing({open:false,reason:studioSharingLockedMessage,publicOrigin:null,viewers:[]}),null,[]);
const openShare=(tabName?:string)=>async(tab:Page)=>{await tab.getByRole('button',{name:'공유',exact:true}).click({timeout:5000});await tab.locator('.studio-share-part').first().waitFor({timeout:5000});if(tabName){await tab.getByRole('tab',{name:tabName}).click({timeout:5000});await tab.waitForTimeout(400);}};
const inShare=(steps:(tab:Page)=>Promise<void>,tabName?:string)=>async(tab:Page)=>{await openShare(tabName)(tab);await steps(tab);await tab.waitForTimeout(300);};
/** The viewers' own pages (harness path /__shared…), as somebody signed in and as nobody. */
const viewerAnswers=(name:keyof typeof studioContents|null,signedIn=true)=>(_method:string,pathname:string):Answer|null=>{
 if(!pathname.startsWith('/shared/api/'))return null;
 const refused=(status:number,message:string):Answer=>({status,body:{error:{code:'refused',message}}});
 if(!signedIn)return refused(401,'로그인이 필요합니다.');
 if(pathname==='/shared/api/session')return {body:{login:'jiwoo.kim@example.com',csrfToken:'csrf'}};
 if(!name)return refused(404,'링크를 열 수 없습니다.');
 const {title,kind,files,entry}=studioContents[name];
 return pathname.endsWith('/frame')?{body:studioFrameHtml(files,entry),raw:{...studioFrameHeaders}}:{body:{title,kind,entry,files:studioFrameable(kind,entry)&&kind!=='code'?{}:files,framed:studioHasFrame(kind,entry),revision:'r1'}};
};
export function studioAnswer(method:string,pathname:string,query:URLSearchParams):Answer|null{
 if(method!=='GET')return null;
 const share=lockedSharing(method,pathname);if(share)return share;
 if(pathname==='/api/native-agent/sessions/'+studioSession)return {body:sessionDetail()};
 if(pathname==='/api/studio/artifacts'){
  const search=query.get('search')?.toLowerCase(),kind=query.get('kind'),items=query.get('archived')==='only'?[]:studioArtifacts.filter(item=>(!search||item.title.toLowerCase().includes(search))&&(!kind||item.kind===kind)&&(query.get('pinned')!=='true'||item.pinned));
  return {body:{items,total:items.length}};
 }
 const match=/^\/api\/studio\/artifacts\/([^/]+)(?:\/(frame|versions\/(\d+)))?$/.exec(pathname),name=match?studioNames.find(item=>studioId(item)===match[1]):undefined;
 if(!match)return null;
 if(!name)return {status:404,body:{error:{code:'not_found',message:'아티팩트를 찾을 수 없습니다.'}}};
 const {files,entry}=studioContents[name];
 if(match[2]==='frame')return {body:studioFrameHtml(files,entry),raw:{...studioFrameHeaders}};
 const versions=versionsOf(name);
 if(!match[2])return {body:{artifact:studioArtifacts.find(item=>item.id===match[1]),versions} satisfies {artifact:unknown;versions:unknown}};
 return {body:{...versions.find(item=>item.version===Number(match[3]))??versions[0]!,files} satisfies StudioVersionContent};
}

const press=(name:string|RegExp)=>async(tab:Page)=>{await tab.getByRole('button',{name}).first().click({timeout:5000});await tab.waitForTimeout(400);};
/** Picks the "총매출" card inside the sandboxed page, the way the owner does: a real click in the frame. */
export async function pickInFrame(tab:Page,selector='#total'){
 await tab.getByRole('button',{name:'부분 선택'}).click({timeout:5000});
 // Pick mode reaches the page by message: a click before that is an ordinary click of the page.
 const inner=tab.frameLocator('iframe.studio-frame').frameLocator('iframe'),root=inner.locator('html');
 for(const end=Date.now()+10_000;Date.now()<end&&await root.evaluate(node=>(node as HTMLElement).style.cursor)!=='crosshair';)await tab.waitForTimeout(50);
 // Shortly after the first paint Chromium can still hit-test a pointer against the outer frame, and that click is lost: click again, as a person would.
 const box=tab.locator('.studio-ask-box');
 for(let attempt=1;;attempt++){
  await inner.locator(selector).click({timeout:5000,position:{x:12,y:12}});
  try{await box.waitFor({timeout:attempt<5?1500:5000});if(attempt>1)console.log('pickInFrame: click '+attempt+' was the first to arrive');return;}
  catch(error){if(attempt===5)throw error;}
 }
}
const pickOwn=async(tab:Page)=>{await tab.getByRole('button',{name:'부분 선택'}).click({timeout:5000});await tab.keyboard.press('ArrowDown');await tab.keyboard.press('ArrowDown');await tab.keyboard.press('Enter');await tab.locator('.studio-ask-box').waitFor({timeout:5000});};
const startEdit=async(tab:Page)=>{await tab.getByRole('button',{name:'편집',exact:true}).click({timeout:8000});await tab.locator('.studio-edit-body').waitFor({timeout:15_000});await tab.waitForTimeout(500);};
const typeCell=async(tab:Page)=>{await tab.locator('td[data-at="0,0"]').click({timeout:5000});await tab.keyboard.type('고친 달');await tab.keyboard.press('Enter');};
const web='/studio/'+studioId('web');
const failing=(status:number,only:RegExp):((method:string,pathname:string,query:URLSearchParams)=>Answer|null)=>(_method,pathname)=>only.test(pathname)?{status,body:{error:{code:status===404?'not_found':'service_unavailable',message:status===404?'아티팩트를 찾을 수 없습니다.':'저장소를 읽지 못했습니다.'}}}:null;
const viewerPath='/__shared/'+uuid(801);
const shareWindows=[
 {id:'studio-share-locked',path:web,prepare:openShare()},
 {id:'studio-share-locked-viewers',path:web,prepare:openShare('열람자 계정')},
 {id:'studio-share-off',path:web,answer:shareAnswers(sharing({publicOrigin:null}),null),prepare:openShare()},
 {id:'studio-share-on',path:web,answer:shareAnswers(sharing(),shareOf()),prepare:openShare()},
 {id:'studio-share-expired',path:web,answer:shareAnswers(sharing(),shareOf({expired:true,expiresAt:minutesAgo(60),version:2})),prepare:openShare()},
 {id:'studio-share-revoke',path:web,answer:shareAnswers(sharing(),shareOf()),prepare:inShare(tab=>tab.getByRole('button',{name:'공유 끄기'}).click({timeout:5000}))},
 {id:'studio-share-viewers',path:web,answer:shareAnswers(sharing(),shareOf()),prepare:openShare('열람자 계정')},
 {id:'studio-share-viewer-delete',path:web,answer:shareAnswers(sharing(),shareOf()),prepare:inShare(tab=>tab.getByRole('button',{name:'삭제',exact:true}).last().click({timeout:5000}),'열람자 계정')},
 {id:'studio-share-invite',path:web,answer:shareAnswers(sharing(),null),prepare:inShare(async tab=>{
  await tab.route('**/api/studio/viewers',route=>route.fulfill({status:201,contentType:'application/json',body:JSON.stringify({viewer:shareViewers[1],url:'https://agent.example.com/shared/invite#example-of-an-invite-link-that-is-shown-once-0000000000',expiresAt:minutesAgo(-4000)})}));
  await tab.getByLabel('초대할 사람의 로그인 이름').fill('reviewer@example.com');await tab.getByRole('button',{name:'초대 링크 만들기'}).click({timeout:5000});await tab.locator('.studio-share-invite').waitFor({timeout:5000});
 },'열람자 계정')},
 {id:'studio-share-viewers-empty',path:web,answer:shareAnswers(sharing({viewers:[]}),null),prepare:openShare('열람자 계정')},
 {id:'studio-share-log',path:web,answer:shareAnswers(sharing(),shareOf()),prepare:inShare(tab=>tab.getByRole('button',{name:'모든 접속'}).click({timeout:5000}),'접속 기록')},
 {id:'studio-share-log-empty',path:web,answer:shareAnswers(sharing(),shareOf(),[]),prepare:openShare('접속 기록')},
 {id:'studio-share-error',path:web,answer:failing(503,/^\/api\/studio\/sharing$/),prepare:openShare()},
 {id:'studio-viewer-sign-in',path:viewerPath,answer:viewerAnswers(null,false)},
 {id:'studio-viewer-sign-in-error',path:viewerPath,answer:viewerAnswers(null,false),prepare:async(tab:Page)=>{
  await tab.route('**/shared/api/sign-in',route=>route.fulfill({status:401,contentType:'application/json',body:JSON.stringify({error:{code:'sign_in_failed',message:'로그인 이름 또는 비밀번호가 올바르지 않습니다.'}})}));
  await tab.getByLabel('로그인 이름').fill('jiwoo');await tab.getByLabel('비밀번호').fill('something');await tab.getByRole('button',{name:'로그인'}).click({timeout:5000});await tab.getByRole('alert').waitFor({timeout:5000});}},
 {id:'studio-viewer-invite',path:'/__shared/invite#token',answer:viewerAnswers(null,false)},
 {id:'studio-viewer-home',path:'/__shared',answer:viewerAnswers(null)},
 {id:'studio-viewer-gone',path:viewerPath,answer:viewerAnswers(null)},
 ...(['web','document','code','spreadsheet'] as const).filter(name=>name in studioContents).map(name=>({id:'studio-viewer-'+name,path:viewerPath,answer:viewerAnswers(name),prepare:async(tab:Page)=>{await tab.locator('.viewer-stage').waitFor({timeout:8000});await tab.waitForTimeout(1200);}})),
];

export const studioWindows:{id:string;path:string;prepare?:(tab:Page)=>Promise<void>;answer?:(method:string,pathname:string,query:URLSearchParams)=>Answer|null}[]=[
 {id:'studio-library',path:'/studio'},
 {id:'studio-library-list',path:'/studio',prepare:press('목록')},
 {id:'studio-library-empty',path:'/studio',answer:(_method,pathname)=>pathname==='/api/studio/artifacts'?{body:{items:[],total:0}}:null},
 {id:'studio-library-archived',path:'/studio',prepare:press('보관함')},
 {id:'studio-library-no-match',path:'/studio',prepare:async tab=>{await tab.getByRole('searchbox',{name:'아티팩트 검색'}).fill('없는 제목');await tab.waitForTimeout(700);}},
 {id:'studio-library-error',path:'/studio',answer:failing(503,/^\/api\/studio\/artifacts$/)},
 {id:'studio-library-new-code',path:'/studio',prepare:press('새 코드')},
 {id:'studio-web',path:web},
 {id:'studio-web-code',path:web,prepare:press('코드')},
 {id:'studio-web-edit',path:web,prepare:async tab=>{await press('코드')(tab);await press('편집')(tab);await tab.locator('.studio-editor').fill('<h1>고친 제목</h1>');}},
 {id:'studio-web-question',path:web,prepare:tab=>pickInFrame(tab)},
 {id:'studio-web-ask',path:web,prepare:async tab=>{await tab.evaluate(([key,value])=>localStorage.setItem(key!,value!),['agent-os.studio.conversation.'+studioId('web'),studioSession]);await tab.reload();await tab.getByRole('button',{name:/^질문/}).click({timeout:8000});await tab.locator('.studio-turn').first().waitFor({timeout:8000});}},
 {id:'studio-web-versions',path:web,prepare:async tab=>{await press(/^버전 4/)(tab);await press('버전 2 보기')(tab);}},
 {id:'studio-web-delete',path:web,prepare:press('삭제')},
 {id:'studio-web-rename',path:web,prepare:press('이름 바꾸기')},
 {id:'studio-missing',path:'/studio/'+uuid(9999)},
 {id:'studio-error',path:web,answer:failing(503,/^\/api\/studio\/artifacts\/[^/]+$/)},
 ...studioNames.filter(name=>name!=='web').map(name=>({id:'studio-'+name,path:'/studio/'+studioId(name),...isStructuredKind(studioContents[name].kind)&&name!=='document'?{}:{prepare:async(tab:Page)=>{await tab.waitForTimeout(1500);}}})),
 {id:'studio-document-question',path:'/studio/'+studioId('document'),prepare:pickOwn},
 {id:'studio-sheet-question',path:'/studio/'+studioId('spreadsheet'),prepare:pickOwn},
 // Editing (studio-editor.tsx): each editor as it opens and with something chosen or typed, and what surrounds them.
 ...(['document','slides','spreadsheet','data','whiteboard'] as const).map(name=>({id:'studio-edit-'+name,path:'/studio/'+studioId(name),prepare:startEdit})),
 {id:'studio-edit-document-preview',path:'/studio/'+studioId('document'),prepare:async tab=>{await startEdit(tab);await tab.locator('.studio-edit-tools').getByRole('button',{name:'미리보기'}).click({timeout:5000});await tab.waitForTimeout(1500);}},
 {id:'studio-edit-document-table',path:'/studio/'+studioId('document'),prepare:async tab=>{await startEdit(tab);await tab.getByRole('textbox',{name:'1행 1열'}).click({timeout:5000});}},
 {id:'studio-edit-slides-text',path:'/studio/'+studioId('slides'),prepare:async tab=>{await startEdit(tab);await tab.getByRole('button',{name:/^글: /}).first().focus();await tab.keyboard.press('Enter');}},
 {id:'studio-edit-slides-chart',path:'/studio/'+studioId('slides'),prepare:async tab=>{await startEdit(tab);await tab.getByRole('button',{name:/^차트: /}).first().focus();await tab.keyboard.press('Enter');}},
 {id:'studio-edit-spreadsheet-typing',path:'/studio/'+studioId('spreadsheet'),prepare:async tab=>{await startEdit(tab);await tab.locator('td[data-at="1,0"]').click({timeout:5000});await tab.keyboard.press('Shift+ArrowDown');await tab.keyboard.type('=SUM(B2:B3)');}},
 {id:'studio-edit-whiteboard-shape',path:'/studio/'+studioId('whiteboard'),prepare:async tab=>{await startEdit(tab);await tab.locator('[data-item=ok]').focus();}},
 {id:'studio-edit-whiteboard-arrow',path:'/studio/'+studioId('whiteboard'),prepare:async tab=>{await startEdit(tab);await tab.locator('[data-item=a1]').focus();}},
 {id:'studio-edit-leave',path:'/studio/'+studioId('data'),prepare:async tab=>{await startEdit(tab);await typeCell(tab);await tab.getByRole('button',{name:'편집 끝내기'}).click({timeout:5000});}},
 {id:'studio-edit-conflict',path:'/studio/'+studioId('data'),prepare:async tab=>{
  await tab.route('**/versions',route=>route.request().method()==='POST'?route.fulfill({status:409,contentType:'application/json',body:JSON.stringify({error:{code:'revision_conflict',message:'그 사이 아티팩트가 바뀌었습니다.'}})}):route.fallback());
  await startEdit(tab);await typeCell(tab);await tab.getByRole('button',{name:'새 버전으로 저장'}).click({timeout:5000});await tab.getByRole('button',{name:'새 아티팩트로 저장'}).waitFor({timeout:5000});}},
 {id:'studio-export',path:'/studio/'+studioId('spreadsheet'),prepare:press('내보내기')},
 ...shareWindows,
 {id:'studio-sheet-name',path:'/studio/'+studioId('spreadsheet'),prepare:async tab=>{await startEdit(tab);await tab.getByRole('button',{name:'시트 이름 바꾸기'}).click({timeout:5000});}},
];