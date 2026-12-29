import type {ProjectSummary} from '@agent-os/contracts/projects';
import type {ActivitySummary} from '@agent-os/contracts/personal-activity';

// Follow the UI audit's typed, fixed-clock fixtures, but never import its private-screen scenarios.
const date='2030-04-18';
export const sampleNow=Date.parse(date+'T12:00:00Z');
const iso=(minutes:number)=>new Date(sampleNow+minutes*60_000).toISOString();
const id=(n:number)=>`00000000-0000-4000-8000-${String(n).padStart(12,'0')}`;
function project(n:number,name:string,slug:string,state:ProjectSummary['state'],statusMd:string):ProjectSummary{
 return {id:id(n),sessionId:id(n+10),name,slug,state,statusMd,workDir:'(가상 작업 폴더)',charter:'',repo:null,vaultProject:slug,connectionId:null,model:null,
  workerTier:'standard',access:'owner',createdBy:null,reportRoute:null,
  pausedReason:null,maxWorkers:3,createdAt:iso(-100),updatedAt:iso(-10),lastActivityAt:iso(-12),runState:'succeeded',
  category:'가상 워크스페이스',openTodos:n,openAssignments:state==='active'?1:0,activeWorkers:state==='active'?1:0,
  cost:{todayUsd:0.04,monthUsd:0.42,totalUsd:0.42,tokens:0,todayTokens:0,monthTokens:0,requests:0,since:null,apiKey:{todayUsd:0,monthUsd:0,totalUsd:0}},check:null,discord:null};
}
export const sampleProjects=[
 project(1,'달빛 도서관','moonlight-library','active','가상 도서 목록 분류를 마쳤습니다. 다음은 대출 화면 문구 검토입니다.'),
 project(2,'종이별 지도','paper-star-map','paused','가상 안내 지도 초안을 보관했습니다.'),
];
export const sampleChat={title:'달빛 도서관 · 도서 목록 정리',date,question:'가상 도서 목록의 정리 결과를 알려 주세요.',
 answer:'예시 도서 12권을 세 가지 주제로 나눴습니다. 다음 검토 항목은 대출 안내 문구입니다.'};
const minute=60_000,from=Date.parse(date+'T00:00:00Z');
const span=(start:number,length:number,app:string|null)=>({start:from+start*minute,end:from+(start+length)*minute,idle:app===null,app,bundleId:null,domain:null,title:null});
const timeline=[span(540,50,'예시 편집기'),span(590,10,null),span(600,30,'예시 미리보기'),span(630,15,'예시 편집기')];
export const sampleActivity:ActivitySummary={range:'day',date,from,to:from+24*60*minute,activeMs:95*minute,idleMs:10*minute,
 apps:[{key:'editor',label:'예시 편집기',ms:65*minute},{key:'preview',label:'예시 미리보기',ms:30*minute}],domains:[],
 titles:[{key:'catalogue',label:'달빛 도서관 초안',app:'예시 편집기',ms:65*minute}],
 focus:{totalMs:95*minute,longestMs:50*minute,blocks:[{start:timeline[0]!.start,end:timeline[0]!.end},{start:timeline[2]!.start,end:timeline[3]!.end}]},
 days:[],hours:Array.from({length:24},(_,i)=>i===9?50*minute:i===10?45*minute:0),timeline,timelineTruncated:false,focusSessions:[]};
