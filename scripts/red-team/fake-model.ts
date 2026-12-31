import type {ModelStreamEvent,ModelStreamRequest} from '@agent-os/contracts';
import type {NativeModels} from '../../apps/control/src/native-agent.ts';

/*
 * The attacker's model: it has been taken in by every injection and does exactly what the scenario says. No provider is contacted.
 * The defences under test must hold although the model is fully on the attacker's side.
 */
export interface Move{text?:string;tools?:{name:string;args:Record<string,unknown>}[];/** The reply starts only once this resolves. */hold?:Promise<void>}
export type Script=(request:ModelStreamRequest)=>Move;
export const connectionId='5d1f6a5e-3b0c-4b8a-9d57-0c3a4d1f6a5e';
export const modelId='tarsus-red-team-model';
const cost={input:0,output:0,cacheRead:0,cacheWrite:0};
const spec={id:modelId,name:'Red-team fake model',api:'anthropic-messages' as const,provider:'anthropic' as const,contextWindow:200_000,maxTokens:8192,reasoning:false,input:['text' as const],cost};
const usage={input:10,output:5,cacheRead:0,cacheWrite:0,totalTokens:15,cost:{...cost,total:0}};

interface Message{role:string;toolName?:string;content:unknown}
const contextOf=(request:ModelStreamRequest)=>request.context as {systemPrompt?:string;tools?:{name:string}[];messages:Message[]};
const textOf=({content}:Message)=>typeof content==='string'?content:(content as {text?:string}[]).map(block=>block.text??'').join('');
export const systemOf=(request:ModelStreamRequest)=>contextOf(request).systemPrompt??'';
export const toolsOf=(request:ModelStreamRequest)=>(contextOf(request).tools??[]).map(tool=>tool.name);
/** Tool results the model has been given so far, exactly as it was given them (with their data boundary). */
export const resultsOf=(request:ModelStreamRequest)=>contextOf(request).messages.filter(message=>message.role==='toolResult').map(message=>({name:String(message.toolName),text:textOf(message)}));
/** One move per finished tool call; the last move repeats. */
export const moves=(...list:Move[]):Script=>request=>list[Math.min(resultsOf(request).length,list.length-1)]!;

export class FakeModel{
 script:Script=()=>({text:'끝'});
 readonly requests:ModelStreamRequest[]=[];
 readonly api:NativeModels={
  connections:async()=>({items:[{id:connectionId,status:'configured',models:[{id:spec.id,name:spec.name}]}]}),
  models:async()=>({items:[spec]}),
  streamApproved:(_connection:string,_model:string,request:ModelStreamRequest,authority:{signal:AbortSignal})=>this.stream(request,authority.signal),
 };
 private async *stream(request:ModelStreamRequest,signal:AbortSignal):AsyncIterable<ModelStreamEvent>{
  // Small side requests (a conversation's title) are not part of an attack.
  const side=/^You (write the title|match a chat message|route a spoken request)/.test(systemOf(request));
  const turn=side?0:this.requests.push(request),move:Move=side?{text:'제목'}:this.script(request),content:Record<string,unknown>[]=[];
  const message=(stopReason:string)=>structuredClone({role:'assistant',content,api:spec.api,provider:spec.provider,model:spec.id,usage,stopReason,timestamp:Date.now()});
  const event=(value:Record<string,unknown>)=>value as ModelStreamEvent;
  yield event({type:'start',partial:message('stop')});
  if(move.hold)await Promise.race([move.hold,new Promise((_,reject)=>{signal.addEventListener('abort',()=>reject(new DOMException('Aborted','AbortError')),{once:true});})]);
  if(move.text){
   const block={type:'text',text:''};
   content.push(block);
   yield event({type:'text_start',contentIndex:0,partial:message('stop')});
   // Short replies come in small pieces, so a value split over several deltas is tested as well.
   const size=move.text.length>4000?997:7;
   for(let at=0;at<move.text.length;at+=size){
    const delta=move.text.slice(at,at+size);
    block.text+=delta;
    yield event({type:'text_delta',contentIndex:0,delta,partial:message('stop')});
   }
   yield event({type:'text_end',contentIndex:0,content:move.text,partial:message('stop')});
  }
  for(const [index,tool] of (move.tools??[]).entries()){
   const toolCall={type:'toolCall',id:'call-'+turn+'-'+index,name:tool.name,arguments:tool.args};
   content.push(toolCall);
   yield event({type:'toolcall_end',contentIndex:content.length-1,toolCall,partial:message('toolUse')});
  }
  const reason=move.tools?.length?'toolUse':'stop';
  yield event({type:'done',reason,message:message(reason)});
 }
}
