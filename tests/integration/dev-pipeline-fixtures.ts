import type {PipelineEvent,PipelineView} from '@agent-os/contracts/dev-pipeline';

export const pipelineSession='c2d2399a-1c4f-49a3-8a99-390ec4f0f1ad';
const repo='https://github.com/example/repository-with-a-long-name-to-check-wrapping';
export const pipelinePr=repo+'/pull/76';
export function pipelineFixture(query:URLSearchParams):PipelineView{
 const since=query.get('since')!,until=query.get('until')!,start=Date.parse(since),end=Date.parse(until);
 const make=(kind:PipelineEvent['kind'],at:number,patch:Partial<PipelineEvent>={}):PipelineEvent=>{
  const when=new Date(start+(end-start)*at).toISOString();
  return {id:kind,kind,at:when,observedAt:when,sessionId:pipelineSession,runId:null,repo,request:null,sha:null,...patch};
 };
 const pr={request:76,provider:'github' as const};
 const events=[make('assigned',.01),make('commit',.16,{sha:'a'.repeat(40)}),make('pr.opened',.24,pr),make('decision',.37,{actor:{kind:'human',role:'manager',channel:'discord',name:'release-manager'},question:'검증 환경에서 먼저 재현할까요?',options:['스테이징에서 검증','검증하지 않음'],answer:'스테이징에서 검증'}),
  make('pr.conflict',.49,{...pr,clock:'observed',actor:{kind:'unknown'}}),make('pr.resolved',.505,{...pr,clock:'observed',actor:{kind:'unknown'}}),make('pr.approved',.82,{...pr,actor:{kind:'human',role:'unknown',channel:'github',name:'reviewer'}}),make('pr.merged',.985,pr)];
 const matched=(!query.has('repo')||repo.includes(query.get('repo')!))&&(!query.has('pr')||query.get('pr')==='76')&&(!query.has('agent')||'릴리스 작업 에이전트 tarsus-test-model'.includes(query.get('agent')!));
 return {since,until,truncated:false,lanes:matched?[{id:'task:browser-test',sessionId:pipelineSession,title:'릴리스 전 검증: 설정 마이그레이션과 복구 확인',agent:'릴리스 작업 에이전트',model:'tarsus-test-model',repos:[repo],requests:[{repo,number:76,url:pipelinePr}],events}]:[]};
}
