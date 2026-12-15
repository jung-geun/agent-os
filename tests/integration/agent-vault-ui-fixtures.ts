// API answers and a fake local folder for the Agent Vault 그래프 and 외부 Vault 가져오기 views: used by the real-Chrome UI test
// (agent-vault-graph-ui.test.ts) and the ui-window-audit fixtures, with long titles, long paths and every edge type and action.
import {mkdir,mkdtemp,truncate,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

const titles=[
 '소유자는 릴리스 노트를 한국어로, 표에는 항상 단위를 붙여 받기를 원한다','Docker VM 메모리는 16 GiB 이하로 유지한다','Docker VM 크기 조정',
 'Release process for AgentOS desktop builds with signing and notarization','빌드 서버 build-01에서 통합 테스트를 먼저 돌린다','배포 절차 정리 및 해시 검증',
 'Discord 채널 연결 재시도 로직','ui-window-audit 0 findings 확인','브라우저 샌드박스 메모리 압박','macOS VM 기본 이미지 갱신 절차','토큰 한도는 cacheRead를 빼고 센다',
 'Agent Vault 스킬 설치 위치','ssh-agent 소켓은 /private/var/run 아래에 있다','Gemini는 API 키로만 연결한다','https://github.com/example-organization/agent-os-private-repository-with-a-long-name/pull/1234 검토 보류',
];
const kinds=['knowledge','knowledge','note','note','knowledge','log','log','log','knowledge','note','knowledge','note','knowledge','knowledge','knowledge'] as const;
const refOf=(index:number)=>kinds[index]==='note'?'projects/agentos-agent/wiki/'+['docker-vm-크기-조정','release-process','macos-vm-image','vault-install'][[2,3,9,11].indexOf(index)]+'.md':'memory:'+(1200-index);
export const vaultGraphNodes=Array.from({length:36},(_,index)=>{
 const base=index%titles.length,kind=index<titles.length?kinds[index]!:(['knowledge','note','log'] as const)[index%3]!;
 const id=index<titles.length?refOf(index):kind==='note'?'projects/release-automation-tools-with-a-long-project-name/wiki/note-'+index+'.md':'memory:'+(900-index);
 return {id,title:index<titles.length?titles[index]!:titles[base]!+' ('+index+')',kind,space:index===4?'global':'project',project:index===4?null:index>=titles.length&&index%2?'release-automation-tools-with-a-long-project-name':'agentos-agent',
  date:'2026-12-'+String(1+index%9).padStart(2,'0'),tags:index%4===0?['infrastructure']:[],status:index===14?'superseded':'active',degree:0,cluster:(index>=titles.length&&index%2?'release-automation-tools-with-a-long-project-name':index===4?'global':'agentos-agent')+':'+kind};
});
const edge=(a:number,b:number,type:'link'|'replaces'|'tag'|'similar',weight:number,label:string|null=null)=>({source:vaultGraphNodes[a]!.id,target:vaultGraphNodes[b]!.id,type,weight,label});
export const vaultGraphEdges=[
 edge(1,2,'link',1),edge(2,3,'link',1,'related'),edge(2,1,'link',1),edge(10,14,'replaces',1,'superseded'),edge(0,7,'similar',0.42),edge(1,8,'similar',0.61),edge(5,6,'tag',0.38,'deploy'),
 edge(3,5,'link',1),edge(4,7,'tag',0.3,'testing'),edge(9,2,'link',1),edge(11,12,'similar',0.27),edge(12,13,'tag',0.22,'connection'),edge(0,3,'similar',0.33),
 ...Array.from({length:20},(_,n)=>edge(15+n,15+((n*7+3)%21),n%3===0?'link':n%3===1?'similar':'tag',n%3===0?1:0.2+(n%5)/10,n%3===2?'release':null)).filter(item=>item.source!==item.target),
 ...Array.from({length:8},(_,n)=>edge(n,15+n*2,'similar',0.25+n/40)),
];
for(const node of vaultGraphNodes)node.degree=vaultGraphEdges.filter(item=>item.source===node.id||item.target===node.id).length;
export const vaultGraph=(query:URLSearchParams)=>{
 const focus=query.get('focus');
 const nodes=focus?vaultGraphNodes.filter(node=>node.id===focus||vaultGraphEdges.some(item=>item.source===focus&&item.target===node.id||item.target===focus&&item.source===node.id)):vaultGraphNodes;
 const keep=new Set(nodes.map(node=>node.id));
 return {nodes,edges:vaultGraphEdges.filter(item=>keep.has(item.source)&&keep.has(item.target)),totals:{nodes:1204+128,edges:3410,matched:focus?nodes.length:612},truncated:!focus,
  warnings:focus?[]:['조건에 맞는 항목이 612개라 연결이 많은 300개만 그립니다. 프로젝트·종류로 거르거나 한 항목에 초점을 맞추세요.'],builtAt:'2026-12-09T09:20:00.000Z',
  projects:['agentos-agent','release-automation-tools-with-a-long-project-name'],focus,maxNodes:500};
};

const limits={fileBytes:5*1024*1024,databaseBytes:64*1024*1024,totalBytes:200*1024*1024,files:20_000,chunkBytes:512*1024,batchItems:500,batchBytes:2*1024*1024,batchBodyBytes:4*1024*1024};
export const vaultUploadSession={id:'a1b2c3d4e5f60718',name:'external-agent-vault-from-laptop',createdAt:'2026-12-09T09:25:00.000Z',expiresAt:'2026-12-09T11:25:00.000Z',state:'uploading',
 expected:{files:6,bytes:4096},received:{files:6,bytes:4096,complete:6},limits};
const planItem=(path:string,kind:'note'|'knowledge'|'log'|'meta',action:string,target:string|null,title:string|null,reason:string|null=null)=>({path,kind,title,target,action,reason,bytes:1200});
const planItems=[
 planItem('projects/agentos-agent/wiki/release-process-for-agentos-desktop-builds-with-signing-and-notarization.md','note','create','projects/agentos-agent/wiki/release-process-for-agentos-desktop-builds-with-signing-and-notarization.md','Release process for AgentOS desktop builds with signing and notarization'),
 planItem('projects/agentos-agent/wiki/docker-vm.md','note','conflict','projects/agentos-agent/wiki/docker-vm.md','Docker VM 크기 조정','같은 경로에 내용이 다른 문서가 있어 건너뜁니다 (충돌 정책: 건너뛰기).'),
 planItem('shared/knowledge/same.md','note','duplicate','shared/knowledge/same.md','Same','같은 경로에 같은 내용의 문서가 이미 있습니다.'),
 planItem('user/keys.md','note','credential','user/keys.md','Keys','자격 증명으로 보이는 내용(API key)이 있어 가져오지 않습니다.'),
 planItem('projects/demo/wiki/broken.md','note','invalid',null,null,'UTF-8 텍스트가 아닙니다.'),
 planItem('_meta/projects-index.md','meta','skipped',null,null,'vault 메타 파일(프로젝트 목록·설정)은 가져오지 않습니다.'),
 planItem('.agent-vault/memory.db#41','knowledge','create','projects/agentos-agent','빌드 캐시는 /tmp/build-cache 에 둔다'),
 planItem('.agent-vault/memory.db#42','log','create','projects/agentos-agent','외부 점검 기록'),
];
const count=(actions:string[],items:{action:string}[])=>Object.fromEntries(actions.map(action=>[action,items.filter(item=>item.action===action).length]));
/** Many new projects with long names: the preview folds them into one line (새 프로젝트 N개 · 보기). */
const newProjects=['demo',...Array.from({length:14},(_,index)=>'release-automation-tools-with-a-long-project-name-'+index)];
const groupOf=(action:string,reason:string,count:number,examples:string[])=>({action,reason,count,examples});
export const vaultUploadPlan={planId:'0f1e2d3c4b5a6978',sessionId:vaultUploadSession.id,generatedAt:'2026-12-09T09:26:00.000Z',layout:'agent-vault',
 detected:{projects:['agentos-agent','demo'],shared:1,user:1,meta:1,notes:5,memories:12,journal:3,legacy:0,json:1,database:true},
 options:{projectMode:'keep',conflict:'skip'},targetProjects:['agentos-agent',...newProjects],newProjects,
 counts:count(['create','duplicate','conflict','replace','keep-both','append','credential','invalid','skipped'],planItems),items:planItems,itemsTotal:planItems.length,
 warnings:['Agent Vault에 없는 프로젝트 '+newProjects.length+'개를 새로 만듭니다.'],
 conflicts:[
  {path:'projects/agentos-agent/wiki/docker-vm.md',title:'Docker VM 크기 조정',target:'projects/agentos-agent/wiki/docker-vm.md',reason:'같은 경로에 내용이 다른 문서가 있습니다.',existingUpdated:'2026-11-20',uploadedUpdated:'2026-12-01',choices:['replace','keep-both','skip'],alternative:'projects/agentos-agent/wiki/docker-vm-imported-1a2b3c4d.md',append:false},
 ],conflictsTotal:1,
 groups:[
  groupOf('duplicate','같은 경로에 같은 내용의 문서가 이미 있습니다.',1,['shared/knowledge/same.md']),
  groupOf('skipped','vault 메타 파일은 가져오지 않습니다.',1,['_meta/projects-index.md']),
  groupOf('duplicate','같은 기록의 이전 형식 Markdown 파일로 가져옵니다.',4300,['.agent-vault/memory.db#12','.agent-vault/memory.db#13','.agent-vault/memory.db#14']),
  groupOf('credential','자격 증명으로 보이는 내용이 있어 가져오지 않습니다.',1,['user/keys.md']),
  groupOf('invalid','UTF-8 텍스트가 아닙니다.',1,['projects/demo/wiki/broken.md']),
  groupOf('conflict','같은 경로에 내용이 다른 문서가 있어 건너뜁니다.',1,['projects/agentos-agent/wiki/docker-vm.md']),
 ]};
const outcome=(action:string)=>action==='create'?'created':action;
export const vaultUploadResult={planId:vaultUploadPlan.planId,backup:'/Users/owner/Library/Application Support/AgentOS/native-agent/vault-backups/2026-12-09T09-27-00-000Z-0f1e2d3c4b5a6978',
 counts:{created:3,duplicate:1,replaced:0,'kept-both':0,appended:0,conflict:1,credential:1,invalid:1,skipped:1,failed:0},
 items:planItems.map(item=>({...item,outcome:outcome(item.action),ref:item.action==='create'?(item.target?.endsWith('.md')?item.target:'memory:1301'):null,error:null})),itemsTotal:planItems.length,
 linkCheck:{total:412,broken:3,orphans:17},createdProjects:newProjects,warnings:[]};
/** The background apply: finished (with the result), and running (writing, after the backup). */
export const vaultUploadJob={id:vaultUploadSession.id,name:vaultUploadSession.name,planId:vaultUploadPlan.planId,state:'done',phase:'done',done:1,total:1,bytes:{done:251_904,total:251_904},
 counts:{written:3,keptBoth:0,skipped:4,failed:0},startedAt:'2026-12-09T09:27:00.000Z',updatedAt:'2026-12-09T09:31:12.000Z',finishedAt:'2026-12-09T09:31:12.000Z',backup:vaultUploadResult.backup,result:vaultUploadResult,error:null};
export const vaultUploadJobRunning={...vaultUploadJob,state:'running',phase:'write',done:3120,total:6791,counts:{written:3050,keptBoth:2,skipped:68,failed:0},updatedAt:'2026-12-09T09:29:40.000Z',finishedAt:null,result:null};
/** An archive upload: the session, and what unpacking it found. */
export const vaultArchiveSession={...vaultUploadSession,archive:{format:'tar.gz',bytes:8_123_456,extracted:false}};
export const vaultArchiveScan={session:{...vaultUploadSession,archive:{format:'tar.gz',bytes:8_123_456,extracted:true}},root:'external-agent-vault-from-laptop',scanned:12_330,uploaded:12_243,bytes:41_500_000,database:'copied',databaseNote:null,
 skipped:[{reason:'Markdown·JSON이 아닌 파일',count:61,examples:['assets/diagram.png','assets/recording-of-the-whole-release-process-on-the-build-server.mov']},{reason:'심볼릭 링크(따라가지 않음)',count:2,examples:['projects/agentos-agent/wiki/latest.md','shared/knowledge/current.md']},{reason:'macOS 압축 부산물(__MACOSX)',count:24,examples:['__MACOSX/projects/._a.md']}]};

/** What reading /Users/owner/.vault on the AgentOS computer reports (the owner's case: ~12k files, a live database). */
export const vaultFolderScan={session:{...vaultUploadSession,id:'b1c2d3e4f5a60718',name:'.vault',expected:{files:12_245,bytes:41_500_000},received:{files:12_245,bytes:41_500_000,complete:12_245}},
 root:'/Users/owner/.vault',scanned:12_329,uploaded:12_245,bytes:41_500_000,database:'copied',databaseNote:null,
 skipped:[{reason:'SQLite 보조 파일(-wal·-shm·-journal)',count:2,examples:['.agent-vault/memory.db-wal','.agent-vault/memory.db-shm']},{reason:'숨김 파일·폴더',count:61,examples:['.git/','.obsidian/','projects/release-automation-tools-with-a-long-project-name/.trash/']},{reason:'Markdown·JSON이 아닌 파일',count:21,examples:['assets/diagram.png','assets/recording-of-the-whole-release-process-on-the-build-server.mov']}]};
/** Agent Vault answers for the 그래프 and 외부 Vault 가져오기 views (GET and POST/DELETE). */
export function vaultGraphUploadAnswer(method:string,pathname:string,query:URLSearchParams):unknown{
 if(pathname==='/api/agent-vault/graph')return vaultGraph(query);
 if(pathname==='/api/agent-vault/uploads'&&method==='POST')return vaultUploadSession;
 if(pathname==='/api/agent-vault/uploads/from-path'&&method==='POST')return vaultFolderScan;
 if(/^\/api\/agent-vault\/uploads\/[a-f0-9]{16}\/skipped$/.test(pathname))return vaultUploadSession;
 if(/^\/api\/agent-vault\/uploads\/[a-f0-9]{16}\/(?:chunks|batch)$/.test(pathname))return vaultUploadSession;
 if(/^\/api\/agent-vault\/uploads\/[a-f0-9]{16}\/plan$/.test(pathname))return vaultUploadPlan;
 if(/^\/api\/agent-vault\/uploads\/[a-f0-9]{16}\/apply$/.test(pathname))return vaultUploadResult;
 if(pathname==='/api/agent-vault/uploads/archive'&&method==='POST')return vaultArchiveSession;
 if(/^\/api\/agent-vault\/uploads\/[a-f0-9]{16}\/archive$/.test(pathname))return vaultArchiveSession;
 if(/^\/api\/agent-vault\/uploads\/[a-f0-9]{16}\/extract$/.test(pathname))return vaultArchiveScan;
 if(/^\/api\/agent-vault\/uploads\/[a-f0-9]{16}\/job$/.test(pathname))return vaultUploadJob;
 if(pathname==='/api/agent-vault/uploads/jobs'&&method==='GET')return {jobs:[]};
 if(/^\/api\/agent-vault\/uploads\/[a-f0-9]{16}$/.test(pathname)&&method==='DELETE')return {id:vaultUploadSession.id,removed:true};
 return undefined;
}

/**
 * A folder on "the owner's computer" for the folder picker: an Agent Vault with notes, a database, and files the browser must leave
 * out (hidden folders, node_modules, an image, a file over 5MB).
 */
/** A second fake folder whose database and one note the test removes after the pick: reading them fails like a file changed after the selection. */
export async function fakeVanishingVaultFolder():Promise<string>{
 const root=await makeFakeVaultFolder();
 await writeFile(join(root,'projects/demo/wiki/vanishing-note-with-a-fairly-long-file-name-for-wrapping.md'),'# soon gone\n');
 return root;
}
let folder:Promise<string>|undefined;
export function fakeVaultFolder():Promise<string>{return folder??=makeFakeVaultFolder();}
async function makeFakeVaultFolder():Promise<string>{
 const root=join(await mkdtemp(join(tmpdir(),'aos-fake-vault-')),'external-agent-vault-from-laptop');
 const file=async(path:string,data:string|Buffer)=>{await mkdir(join(root,path,'..'),{recursive:true});await writeFile(join(root,path),data);};
 await file('projects/agentos-agent/wiki/release-process.md','# Release process\n\nSee [[Docker VM 크기 조정]].\n');
 await file('projects/demo/wiki/intro.md','# Demo\n\nintro\n');
 await file('shared/knowledge/same.md','# Same\n\n같은 내용\n');
 await file('user/profile.md','# Profile\n');
 await file('_meta/projects-index.md','# registry\n');
 await file('.agent-vault/memory.db',Buffer.alloc(4096,1));
 await file('.git/config','[core]\n');
 await file('.obsidian/app.json','{}');
 await file('node_modules/pkg/index.md','# not uploaded\n');
 await file('assets/diagram.png',Buffer.alloc(64,7));
 // Over the 5MB limit without writing 5MB (a sparse file).
 await file('projects/demo/wiki/huge.md','');await truncate(join(root,'projects/demo/wiki/huge.md'),5*1024*1024+10);
 return root;
}

/** A folder with many small notes (enough that the browser packs it into one tar.gz by default) and a ZIP of two notes. */
export async function fakeManyFilesFolder(count=250):Promise<string>{
 const root=join(await mkdtemp(join(tmpdir(),'aos-fake-many-')),'many-notes-vault');
 for(let index=0;index<count;index++){
  const path=join(root,'projects','demo','wiki','group-'+index%10,'노트-'+index+'.md');
  await mkdir(join(path,'..'),{recursive:true});
  await writeFile(path,'# 노트 '+index+'\n\n본문 '+index+' '+'내용 '.repeat(index%40)+'\n');
 }
 await mkdir(join(root,'.git'),{recursive:true});await writeFile(join(root,'.git','config'),'[core]\n');
 return root;
}
