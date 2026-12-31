import type {Database} from '@agent-os/db';
import type {PipelineDetails,PipelineKind,PipelineRepo} from '@agent-os/contracts/dev-pipeline';
import {appendPipeline,pipelineId,pipelineRepoKey,pipelineText} from './dev-pipeline.ts';
import type {RemoteActor,RequestState} from './remote-watch-provider.ts';

export type PipelinePoll={repo:PipelineRepo;revision:string;previousCheck:number;checked:number;items:{before?:RequestState;now:RequestState;sessionId?:string}[]};
const external=(actor:RemoteActor|undefined,repo:PipelineRepo,secrets:readonly string[]):PipelineDetails['actor']=>{
 const name=actor?pipelineText(actor.name,secrets,64):null;
 // Git provider account types cannot tell whether a person, an agent, or a rule made a particular API call.
 return {kind:'unknown',name,channel:repo.provider};
};

/** Write before advancing the watch checkpoint. Retrying the batch with the same predecessor doesn't add duplicate observations. */
export async function recordPipelinePoll(db:Database,poll:PipelinePoll,secrets:readonly string[]){
 const {repo,items,checked,previousCheck,revision}=poll;
 const observedAt=new Date(checked).toISOString(),since=new Date(previousCheck).toISOString(),repository=pipelineRepoKey(repo);
 if(pipelineText(repository,secrets,350)!==repository)return;
 const events:Parameters<typeof appendPipeline>[1][]=[];
 for(const {before,now,sessionId} of items){
  const {number,head}=now;
  const add=(kind:PipelineKind,exact?:string,facts:PipelineDetails={},key?:unknown)=>{
   const at=exact&&exact<=observedAt?exact:observedAt;
   events.push({id:pipelineId('remote',repository,number,kind,key??(exact?[exact,head]:[revision,previousCheck,head])),kind,at,observedAt,repo:repository,request:number,sha:head,
    ...sessionId?{sessionId}:{},details:{provider:repo.provider,...at===exact?{}:{clock:'observed'},...facts}});
  };
  const terminal={actor:external(now.state==='merged'?now.merger:now.closer,repo,secrets),...now.state==='merged'&&now.mergedSha?{pointSha:now.mergedSha}:{}};
  if(!before){
   // An item newly entering the bounded scan is not necessarily new. Don't infer a lifecycle from an old or unknown timestamp.
   if(now.openedAt&&now.openedAt>=since&&now.openedAt<=observedAt)add('pr.opened',now.openedAt,{actor:external(now.opener,repo,secrets)},'created');
   if(now.state!=='open'){
    const at=now.state==='merged'?now.mergedAt:now.closedAt;
    if(!at||at<since||at>observedAt)continue;
    add(now.state==='merged'?'pr.merged':'pr.closed',at,terminal);
   }
  }else{
   if(now.state!==before.state){
    if(now.state==='open')add('pr.reopened',undefined,{actor:{kind:'unknown'}});
    else add(now.state==='merged'?'pr.merged':'pr.closed',now.state==='merged'?now.mergedAt:now.closedAt,terminal);
   }
   if(now.state==='open'&&before.state==='open'){
    if(now.head&&before.head&&now.head!==before.head||now.updatedAt&&before.updatedAt&&now.updatedAt>before.updatedAt)add('pr.updated',now.updatedAt);
    if(before.conflict===true&&now.conflict===false)add('pr.resolved',undefined,{actor:{kind:'unknown'}});
    if(before.draft===true&&now.draft===false)add('pr.ready',undefined,{actor:{kind:'unknown'}});
    if(before.reviewers&&now.reviewers?.some(id=>!before.reviewers!.includes(id)))add('pr.review_requested',undefined,{actor:{kind:'unknown'}});
   }
  }
  if(now.state==='open'){
   if(now.conflict===true&&before?.conflict!==true)add('pr.conflict',undefined,{actor:{kind:'unknown'}});
   if(now.approved===true&&(before?.approved!==true||now.review&&now.review.at&&now.review.at>=since&&now.review.id!==before?.review?.id)){
    const review=now.review;
    add('pr.approved',review?.at&&review.at>=since?review.at:undefined,{actor:external(review?.actor,repo,secrets)},review?.id);
   }
  }
  for(const [checkId,check] of Object.entries(now.checks??{})){
   if(!before&&now.state!=='open'&&(!check.at||check.at<since||check.at>observedAt))continue;
   const old=before?.head===head?before?.checks?.[checkId]:undefined;
   if(old?.result===check.result&&(check.attempt===undefined||old.attempt===undefined||old.attempt===check.attempt))continue;
   add('pr.ci',check.at&&check.at>=since?check.at:undefined,{result:check.result,checkKind:check.kind,...repo.provider==='github'&&head?{pointSha:head}:{}},[head,checkId,check.attempt??[revision,previousCheck],check.result]);
  }
 }
 if(events.length)await db.tx(async sql=>{for(const event of events)await appendPipeline(sql,event);});
}

export async function recordPipelineRequest(db:Database,repo:PipelineRepo,number:number,sessionId:string,secrets:readonly string[],now=new Date().toISOString(),head?:string){
 const repository=pipelineRepoKey(repo);
 if(pipelineText(repository,secrets,350)!==repository)return;
 const common={at:now,sessionId,repo:repository,request:number};
 await db.tx(async sql=>{
  // A poll may have already seen this opening. Keep independent evidence of the verified session association.
  await appendPipeline(sql,{...common,id:pipelineId('bind',repository,number),kind:'internal.pr-bound',details:{provider:repo.provider,...head?{pointSha:head}:{}}});
  await appendPipeline(sql,{...common,id:pipelineId('remote',repository,number,'pr.opened','created'),kind:'pr.opened',
   details:{provider:repo.provider,...head?{pointSha:head}:{},clock:'observed',actor:{kind:'human',role:'owner',channel:'web'}}});
 });
}
