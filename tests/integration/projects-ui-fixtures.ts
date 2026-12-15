// Busy-install answers of the 프로젝트 app (projects.tsx) for ui-window-audit: long names and paths, every state and a long status.
import {ProjectList} from '@agent-os/contracts/projects';

const at=(minutesAgo:number)=>new Date(Date.parse('2026-12-09T09:30:00.000Z')-minutesAgo*60_000).toISOString();
const id=(n:number)=>'5'+String(n).padStart(7,'0')+'-0000-4000-8000-'+String(n).padStart(12,'0');
const base={charter:'',repo:null,connectionId:null,model:null,workerTier:'standard' as const,maxWorkers:8,access:'managers' as const,createdBy:{kind:'owner' as const},createdAt:at(9000)};
const items=[
 {...base,id:id(1),slug:'payments-revamp',name:'결제 모듈 개편 — 정기 결제·환불·영수증 흐름 전체를 새 API로 옮기는 장기 프로젝트',workDir:'/Users/owner/code/company/monorepo/services/payments-and-billing-platform-v2',vaultProject:'proj-payments-revamp',sessionId:id(11),
  state:'active' as const,pausedReason:null,statusMd:'## 현재 상태\n환불 API 이전 완료, 영수증 PDF 생성은 작업자 2개가 진행 중이며 통합 테스트 37개 중 35개가 통과했습니다. 남은 2개는 시간대 처리 문제로 보입니다.',updatedAt:at(3),
  lastActivityAt:at(3),runState:'running',openAssignments:2,activeWorkers:3,cost:{todayUsd:4.27,monthUsd:182.4,totalUsd:182.4,tokens:12_400_000},
  // Step O5: linked to a Discord channel with its task forum.
  discord:{guildId:'3131313131313131313',channelId:'1449000000000000001',forumId:'1449000000000000002',forumProblem:null}},
 {...base,id:id(2),slug:'docs-site',name:'문서 사이트',workDir:'/Users/owner/code/docs',vaultProject:'proj-docs-site',sessionId:id(12),state:'paused' as const,pausedReason:'owner' as const,statusMd:'',updatedAt:at(600),
  lastActivityAt:at(2000),runState:'succeeded',openAssignments:0,activeWorkers:0,cost:{todayUsd:0,monthUsd:3.1,totalUsd:12.75,tokens:880_000}},
 {...base,id:id(3),slug:'infra-migration-to-new-cluster-2027',name:'infra migration',workDir:'/srv/infra',vaultProject:'proj-infra-migration-to-new-cluster-2027',sessionId:id(13),state:'active' as const,pausedReason:null,statusMd:'대기 중: 소유자 결정(클러스터 지역) 필요',updatedAt:at(60),
  lastActivityAt:at(60),runState:'failed',openAssignments:1,activeWorkers:0,cost:{todayUsd:0.004,monthUsd:0.9,totalUsd:0.9,tokens:51_000},
  discord:{guildId:'3131313131313131313',channelId:'1449000000000000003',forumId:null,forumProblem:'denied' as const}},
 {...base,id:id(4),slug:'old-landing',name:'예전 랜딩 페이지',workDir:'/Users/owner/code/landing',vaultProject:'proj-old-landing',sessionId:id(14),state:'archived' as const,pausedReason:null,statusMd:'완료',updatedAt:at(20000),
  lastActivityAt:at(20000),runState:'succeeded',openAssignments:0,activeWorkers:0,cost:{todayUsd:0,monthUsd:0,totalUsd:0,tokens:0}},
];
export const projectList=ProjectList.parse({items,settings:{enabled:true,maxWorkers:8,tier:'heavy',mainTier:'heavy'}});
