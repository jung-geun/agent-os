/** Answers of the remote repository routes (remote-git-routes.ts) for the browser tests: a long path, every badge, a changed branch. */
const host='https://gitlab.tarsus.example',path='tarsus-group/platform-services/billing-and-payments-reconciliation-service';
export const remoteProject={id:'7a000000-0000-4000-8000-000000000001',name:'tarsus-연 저장소',orchestratorSessionId:'7a000000-0000-4000-8000-000000000002'};
export const remoteRepositories=[
 {path,defaultBranch:'main',private:true,archived:false,project:null},
 {path:'tarsus/opened',defaultBranch:'main',private:false,archived:false,project:remoteProject},
 {path:'tarsus/old-landing',defaultBranch:'master',private:true,archived:true,project:null},
 ...Array.from({length:12},(_,index)=>({path:'tarsus/service-'+index,defaultBranch:'main',private:true,archived:false,project:null})),
];
export const remoteSources=[
 {id:'gitlab',name:'사내 GitLab',host,provider:'gitlab',access:'list',scopes:[] as string[],problem:null as string|null,fix:null as string|null},
 {id:'ssh',name:'tarsus SSH',host:'https://github.com',provider:'github',access:'address',scopes:['tarsus-org'],problem:null,fix:null},
];
export const remoteClone=(patch:Record<string,unknown>={})=>({id:'7a000000-0000-4000-8000-000000000003',source:'gitlab',repository:path,branch:'main',full:false,state:'running',phase:'receive',percent:42,error:null,project:null,opened:null,currentBranch:null,startedAt:'2026-12-27T01:00:00.000Z',...patch});
export const remoteGit={branch:'tarsus/영수증-합계-시간대-문제를-고치는-아주-긴-브랜치-이름',changed:3,protected:false,branches:['tarsus/영수증-합계-시간대-문제를-고치는-아주-긴-브랜치-이름','tarsus/other'],remote:{source:'gitlab',host,provider:'gitlab',repository:path}};
export const remoteDraft=(branch:string,patch:Record<string,unknown>={})=>({provider:'gitlab',host,repository:path,branch,head:'a'.repeat(40),base:'main',title:'영수증 합계의 시간대 문제를 고침',body:'- 월말 경계 테스트 추가\n- 영수증 합계의 시간대 문제를 고침',commits:2,changed:3,existing:null,...patch});
export function remoteGitAnswer(method:string,pathname:string,query:URLSearchParams):{status?:number;body:unknown}|null{
 if(method!=='GET')return null;
 if(pathname==='/api/git-workspaces/sources')return {body:{running:null,sources:remoteSources}};
 if(pathname==='/api/git-workspaces/repositories')return {body:{items:remoteRepositories.filter(item=>item.path.includes(query.get('query')??'')),nextPage:null}};
 if(pathname==='/api/git-workspaces/branches')return {body:{defaultBranch:'main',items:[{name:'main',protected:true},{name:'develop',protected:false}],nextPage:null}};
 if(/^\/api\/projects\/[^/]+\/git$/.test(pathname))return {body:{git:remoteGit}};
 if(/^\/api\/projects\/[^/]+\/git\/request$/.test(pathname))return {body:remoteDraft(query.get('branch')??'')};
 return null;
}
