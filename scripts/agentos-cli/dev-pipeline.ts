import {z} from 'zod';
import {pipelineActorLabel,pipelineChoice,pipelineLabels,pipelineResults,PipelineEventId,PipelineForkPreview,PipelineForkResult,PipelineQuery,type PipelineLane} from '@agent-os/contracts/dev-pipeline';
import type {CliIo} from '../agentos.ts';
import {ControlClient} from './client.ts';
import {commandArgs} from './argv.ts';

const usage='사용법: agentos pipeline list [--repo 저장소] [--pr 번호] [--agent 에이전트·모델] [--since ISO시각] [--until ISO시각] [--json]\n        agentos pipeline fork <이벤트 ID> [--confirm 확인토큰] [--json]';
const View=z.object({since:z.string(),until:z.string(),truncated:z.boolean(),lanes:z.array(z.custom<PipelineLane>())});
export async function pipelineCommand(argv:readonly string[],{home,io}:{home:string;io:CliIo}):Promise<number>{
 const {args,take,flag}=commandArgs(argv);
 for(let n=args.length-1;n>=0;n--)if(args[n]!.startsWith('--home='))args.splice(n,1);
 const json=flag('--json'),help=flag('--help');
 if(help){io.out(usage);return 0;}
 if(args[0]==='fork'){
  const confirmation=take('--confirm'),id=PipelineEventId.safeParse(args[1]);
  if(args.length!==2||!id.success||confirmation&&!z.uuid().safeParse(confirmation).success){io.err(usage);return 2;}
  const {client}=await ControlClient.forHome(home),path='/api/cli/dev-pipeline/events/'+id.data+'/fork';
  if(confirmation){
   const result=await client.call('POST',path,PipelineForkResult,{confirm:true,token:confirmation});
   if(json)io.out(JSON.stringify(result,null,2));
   else{
    io.out('새 대화: '+result.sessionId+(result.git?'\n새 Git 브랜치: '+result.git.branch+'\n작업트리: '+result.git.path:''));
    if(result.gitWarning)io.err(result.gitWarning);
   }
   return result.gitFailed?1:0;
  }
  const preview=await client.call('GET',path,PipelineForkPreview),point=preview.point;
  if(json)io.out(JSON.stringify(preview,null,2));
  else if(!point.ready)io.err('이 지점에서 분기할 수 없습니다. '+point.reason);
  else io.out([
   preview.at+' · 새 대화로 분기 (실행 '+point.runs+'개)',
   point.git?'새 로컬 Git 브랜치 / 작업트리: '+point.git.repo+' '+point.git.sha+(point.git.source==='last-recorded'?' (이전에 마지막으로 기록된 커밋)':''):point.gitReason,
   '복원하지 않는 것:',...preview.notRestored.map(note=>'- '+note),
   '확인하려면 5분 이내에 실행: agentos pipeline fork '+id.data+' --confirm '+point.token,
  ].join('\n'));
  return point.ready?0:1;
 }
 const query=PipelineQuery.safeParse({repo:take('--repo'),pr:take('--pr'),agent:take('--agent'),since:take('--since'),until:take('--until')});
 if(args.length>1||args.length===1&&!['list','ls'].includes(args[0]!)||!query.success){io.err(usage);return 2;}
 const params=new URLSearchParams();
 for(const [key,value] of Object.entries(query.data))if(value!==undefined)params.set(key,String(value));
 const {client}=await ControlClient.forHome(home),view=await client.call('GET','/api/cli/dev-pipeline?'+params,View);
 if(json){io.out(JSON.stringify(view,null,2));return 0;}
 const lines=view.lanes.flatMap(lane=>lane.events.map(event=>({lane,event}))).sort((a,b)=>a.event.at.localeCompare(b.event.at));
 io.out(lines.map(({lane,event})=>[event.id,event.at, event.clock?'관측':'',pipelineLabels[event.kind],lane.title??'',lane.agent??'',lane.model??'',event.repo??'',event.request?'#'+event.request:'',event.sha?.slice(0,12)??'',event.result?pipelineResults[event.result]:'',event.actor||pipelineChoice(event)?'주체: '+pipelineActorLabel(event.actor):'',pipelineChoice(event)?'선택: '+pipelineChoice(event):''].filter(Boolean).join('  ')).join('\n')||'선택한 기간에 관측된 이벤트가 없습니다.');
 if(view.truncated)io.err('최신 1,500개만 표시했습니다. --since / --until로 기간을 좁히세요.');
 return 0;
}
