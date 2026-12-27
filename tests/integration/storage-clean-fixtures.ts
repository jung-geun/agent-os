import {storageDefaults,type StorageCandidate,type StorageHistoryEntry,type StoragePreview,type StorageView,type StorageWorktrees} from '@agent-os/contracts/storage-clean';

const GIB=1024**3,at=Date.UTC(2026,0,15,12);
const dir='/Users/owner/Library/Application Support/AgentOS/worktrees/project/isolated-worktree';
const worktree:StorageCandidate={id:'worktree-1',area:'worktree',class:'B',label:'project/완료된 격리 워크트리',paths:[dir],bytes:2*GIB,ageDays:12,reason:'변경 없음 · 브랜치 유지 · 14일 안에 복원 가능'};
const modules:StorageCandidate={id:'modules-1',area:'node-modules',class:'A',label:'project/오래된 의존성',paths:[dir+'-2/node_modules'],bytes:GIB,ageDays:1,reason:'실행 종료 · 다시 만들 수 있음'};
const protectedItem:StorageCandidate={id:'vault-1',area:'worktree',class:'C',label:'볼트 데이터',paths:['/AgentOS/private'],bytes:0,ageDays:20,reason:'보호된 볼트',refused:'볼트와 대화 첨부는 보호합니다.'};
export function storageFixtures(now=at){
 const entry:StorageHistoryEntry={id:'history-1',source:'owner',at:now,items:[{id:worktree.id,area:worktree.area,class:'B',label:worktree.label,paths:worktree.paths,bytes:worktree.bytes,status:'removed',restore:{repo:'/owner/project',dir,branch:'agentos/child',ref:'refs/agentos/saved/fixture',until:now+14*86_400_000}}],freeBefore:12*GIB,freeAfter:12*GIB,freed:0,estimated:2*GIB,cancelled:false};
 const view:StorageView={space:{free:12*GIB,total:100*GIB,low:true},settings:structuredClone(storageDefaults),progress:{state:'idle',done:0,total:0,bytes:0,current:null},history:[],last:null,next:now};
 const preview:StoragePreview={id:'preview-1',at:now,space:view.space,items:[worktree,modules],refused:[protectedItem],freeable:3*GIB,byArea:[{area:'worktree',bytes:2*GIB,count:1},{area:'node-modules',bytes:GIB,count:1}]};
 return structuredClone({view,preview,entry});
}
export function exampleStorageWorktrees():StorageWorktrees{return {limit:8,repos:[]};}
export function exampleStorageView():StorageView{const {view,entry}=storageFixtures();return {...view,history:[entry],last:entry.at};}
