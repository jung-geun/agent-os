import type {AgentTool} from '@earendil-works/pi-agent-core';
import {Type} from '@earendil-works/pi-ai';
import {z} from 'zod';
import {AppError} from '@agent-os/contracts';
import type {NativeRunContext} from './native-requester.ts';

/*
 * The main agent's `rename_conversation` tool: it changes the title of the conversation it is in. The web chat list shows the new title,
 * and a Discord conversation in a thread or forum post gets its thread renamed too (discord-channel.ts follows `onTitled`). The title is
 * kept: no automatic title replaces it. Channels and forums themselves are not renamed (that needs broad management permissions).
 */
const Input=z.object({title:z.string().trim().min(1).max(100)}).strict();
const description='Rename this conversation (and its Discord thread or forum post; Discord may apply it a little later). Only when the person you work for asked for a new title. title: up to 100 characters, in the conversation\'s language.';

const text=(value:string)=>({content:[{type:'text' as const,text:value}],details:null});

/** What the tool needs of NativeAgentService. */
export interface TitleHost {setSessionTitle(sessionId:string,title:string):Promise<{title:string;changed:boolean;kept:boolean}>}

/** The tool for one main run. Refused when an automation started the run or a message from someone else was steered into it. */
export function renameTool(host:TitleHost,run:NativeRunContext):AgentTool{
 return {
  name:'rename_conversation',label:'rename_conversation',executionMode:'sequential',replay:'never',
  description,
  parameters:Type.Unsafe<Record<string,unknown>>(z.toJSONSchema(Input,{io:'input'})),
  execute:async(_id,args,signal)=>{
   signal?.throwIfAborted();
   const input=Input.parse(args);
   const {requester,taintedBy}=run.authority();
   if(run.role!=='main')throw new AppError('forbidden','대화 제목은 메인 에이전트만 바꿀 수 있습니다.',403);
   if(!requester||requester.kind==='automation')throw new AppError('forbidden','요청한 사람이 확인되지 않아 대화 제목을 바꿀 수 없습니다.',403);
   if(taintedBy!==undefined)throw new AppError('forbidden','다른 사용자의 메시지가 섞인 실행이라 대화 제목을 바꾸지 않았습니다. 요청한 분이 다시 요청해 주세요.',403);
   const result=await host.setSessionTitle(run.sessionId,input.title);
   return text(result.changed?'대화 제목을 "'+result.title+'"(으)로 바꿨습니다. Discord 스레드·포럼 게시물이면 이름도 곧 따라 바뀝니다(10분에 두 번 제한 때문에 늦을 수 있음).':'대화 제목이 이미 "'+result.title+'"입니다.');
  },
 };
}
