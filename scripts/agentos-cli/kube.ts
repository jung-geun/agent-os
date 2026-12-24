import {z} from 'zod';
import {KubeContexts,KubeLogText,KubeProposal,KubeSnapshot} from '@agent-os/contracts/kubernetes';
import {ControlClient} from './client.ts';
import type {CliCommand} from './args.ts';
import type {CliIo} from '../agentos.ts';

/* `agentos kube`: the owner's terminal over /api/cli/kubernetes. A change is applied only after the owner types the target name. */
const base='/api/cli/kubernetes';
const Proposals=z.object({items:z.array(KubeProposal)});
const describe=({input}:z.infer<typeof KubeProposal>)=>input.action+' '+input.kind+'/'+input.name+(input.action==='scale'?' → '+input.replicas:'')+'  (context '+input.context+', namespace '+input.namespace+')';

function renderStatus(data:KubeSnapshot):string[]{
 const lines:string[]=[];
 const section=<T,>(title:string,part:{state:'ready'|'unavailable';items:T[];truncated:boolean},row:(item:T)=>string,unavailable='조회할 수 없습니다 (연결·RBAC 확인)')=>{
  lines.push('',title);
  if(part.state!=='ready')lines.push('  '+unavailable);
  else if(!part.items.length)lines.push('  없음');
  else lines.push(...part.items.map(item=>'  '+row(item)));
  if(part.truncated)lines.push('  (일부만 표시)');
 };
 const usage=(item:{name:string;cpuMillicores:number;memoryBytes:number})=>item.name+'  CPU '+Math.round(item.cpuMillicores)+'m  메모리 '+Math.round(item.memoryBytes/1048576)+'Mi';
 const noMetrics='metrics-server가 없거나 응답하지 않습니다';
 section('노드',data.nodes,item=>item.name+'  '+item.status);
 section('네임스페이스',data.namespaces,item=>item.name+'  '+item.status);
 section('워크로드 ('+data.namespace+')',data.workloads,item=>item.kind+'/'+item.name+'  '+item.status+(item.desired===null?'':'  '+(item.ready??0)+'/'+item.desired));
 section('이벤트',data.events,item=>item.type+'  '+item.reason+' ×'+item.count+'  '+item.name+'  '+item.time);
 section('노드 사용량',data.nodeUsage,usage,noMetrics);
 section('파드 사용량',data.podUsage,usage,noMetrics);
 return lines.slice(1);
}

export async function kubeCommand(command:Extract<CliCommand,{kind:'kube'}>,home:string,io:CliIo,_view:unknown):Promise<number>{
 const {client}=await ControlClient.forHome(home);
 const print=(value:unknown,text:()=>string[])=>io.out(command.json?JSON.stringify(value,null,2):text().join('\n'));
 const query=(values:Record<string,string|undefined>)=>'?'+new URLSearchParams(Object.entries(values).filter((entry):entry is [string,string]=>!!entry[1]));
 if(command.action==='contexts'){
  const data=await client.call('GET',base+'/contexts',KubeContexts);
  print(data,()=>data.state==='missing'?['kubectl(또는 k3s)을 찾지 못했습니다.']:data.state==='error'?['kubectl 설정을 읽지 못했습니다.']:data.contexts.length?data.contexts:['연결된 클러스터가 없습니다 (kubectl 컨텍스트 없음).']);
  return data.state==='error'?1:0;
 }
 if(command.action==='status'){
  const data=await client.call('GET',base+'/status'+query({context:command.context,namespace:command.namespace}),KubeSnapshot);
  print(data,()=>renderStatus(data));return 0;
 }
 if(command.action==='logs'){
  const data=await client.call('GET',base+'/logs'+query({context:command.context,namespace:command.namespace,pod:command.pod,container:command.container}),KubeLogText);
  print(data,()=>[data.text.trimEnd()||'로그가 없습니다.']);return 0;
 }
 if(command.action==='proposals'){
  const data=await client.call('GET',base+'/proposals',Proposals);
  print(data,()=>data.items.length?data.items.map(item=>item.id+'  '+(item.source==='agent'?'에이전트':'소유자')+'  '+describe(item)):['대기 중인 제안이 없습니다.']);return 0;
 }
 if(!io.tty||!io.ask){io.err('Kubernetes 변경은 터미널에서 대상 이름을 직접 입력해야 합니다.');return 1;}
 let proposal:z.infer<typeof KubeProposal>;
 if(command.action==='confirm'){
  const found=(await client.call('GET',base+'/proposals',Proposals)).items.find(item=>item.id===command.id);
  if(!found){io.err('그 제안이 없거나 만료됐습니다.');return 1;}
  proposal=found;
 }else proposal=await client.call('POST',base+'/proposals',KubeProposal,{...command.change,context:command.context,namespace:command.namespace});
 io.out(describe(proposal));
 if((await io.ask('적용하려면 대상 이름 "'+proposal.input.name+'"을 입력하세요: ')).trim()!==proposal.input.name){io.out('바꾸지 않았습니다.');return 1;}
 await client.call('POST',base+'/apply',z.object({applied:z.literal(true)}),{id:proposal.id,confirmName:proposal.input.name});
 io.out('적용 요청이 접수됐습니다. agentos kube status 로 상태를 확인하세요.');return 0;
}
