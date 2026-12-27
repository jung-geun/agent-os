import {z} from 'zod';
import {antigravityGemini} from './antigravity-gemini.ts';
import {ChildEngine,type CliAgentId,type CliAgentStatus} from './cli-agents.ts';

/*
 * The chat's start screen (apps/control/src/chat-start.ts, apps/web/src/agent-chat-start.tsx, docs/chat-start.md): who does the work of a
 * conversation (the harness) and what the owner could begin with. The answers are not strict: a field a newer Control adds must not break
 * an open page.
 */

/** `native`: AgentOS's own agent. The others: a vendor CLI agent takes the message as one task. */
export const ChatHarnessId=ChildEngine;
export type ChatHarnessId=z.infer<typeof ChatHarnessId>;
/** A conversation's choice, never a default for others. `model`: the CLI's own model id; null is the CLI's setting or its default. */
export const ChatHarnessChoice=z.object({harness:ChatHarnessId,model:z.string().trim().min(1).max(120).nullable().default(null)});
export type ChatHarnessChoice=z.infer<typeof ChatHarnessChoice>;
export const nativeChoice:ChatHarnessChoice={harness:'native',model:null};

/** Why a CLI agent cannot be chosen now; null when it can. A sign-in that cannot be checked is no reason (cliHarnessNote says so). */
export function cliHarnessProblem(cli:Pick<CliAgentStatus,'installed'|'usable'|'usableDetail'|'login'>):string|null{
 if(!cli.installed||cli.login==='not-installed')return '설치되어 있지 않습니다.';
 if(!cli.usable)return cli.usableDetail??'이 설치에서는 쓸 수 없습니다.';
 return cli.login==='logged-out'?'로그인이 필요합니다.':null;
}
export const cliHarnessNote=(cli:Pick<CliAgentStatus,'login'>):string|null=>cli.login==='unknown'?'로그인 상태를 확인할 수 없습니다.':null;

export interface CliHarnessModel {id:string;label:string}
export interface CliHarnessConnection {providerId:string;status:string;models:readonly {id:string;name?:string|undefined;antigravityEffortAliases?:Readonly<Record<string,string|undefined>>|undefined}[]}
/** The models a CLI agent can be started with, as its signed-in connection lists them (`agy` names a model once per effort). */
export function cliHarnessModels(id:CliAgentId,connections:readonly CliHarnessConnection[]):CliHarnessModel[]{
 if(id!=='antigravity')return [];
 const seen=new Map<string,string>();
 for(const item of connections)if(item.providerId===antigravityGemini.providerId&&item.status==='configured')for(const model of item.models){
  // AgentOS's name for "no --model", which the CLI does not know.
  if(model.id===antigravityGemini.defaultModelId)continue;
  const aliases=model.antigravityEffortAliases??{},own=aliases.medium??Object.values(aliases)[0]??model.id;
  if(!seen.has(own))seen.set(own,model.name??model.id);
 }
 return [...seen].slice(0,40).map(([value,label])=>({id:value,label}));
}

/** Hands one message to a CLI agent as a task of this conversation. `approved`: the owner confirmed it where the permission mode asks. */
export const ChatCliTask=z.object({
 message:z.string().trim().max(32000),idempotencyKey:z.string().min(1).max(200),attachmentIds:z.array(z.uuid()).max(20).default([]),
 harness:ChildEngine.exclude(['native']),model:z.string().trim().min(1).max(120).nullable().default(null),approved:z.boolean().default(false),
}).strict();
export type ChatCliTask=z.infer<typeof ChatCliTask>;
/** The error code of a task the permission mode wants confirmed first (send it again with `approved`). */
export const cliConfirmCode='cli_confirmation_required';

export const recommendationLimits={shown:6,perSource:3,titleChars:90,whyChars:160,recentDays:14,dismissedKept:500} as const;
export const ChatRecommendation=z.object({
 id:z.string().max(64),source:z.enum(['question','graph','run','todo']),title:z.string().max(200),
 /** Why it is offered, in words. The age is `at`. */
 why:z.string().max(300),at:z.string(),
 /** The conversation it comes from. */
 sessionId:z.uuid(),
 /** A first message for the owner to change and send; null where only that conversation can go on (a question waiting there). */
 draft:z.string().max(1000).nullable(),
});
export type ChatRecommendation=z.infer<typeof ChatRecommendation>;
export const ChatRecommendations=z.object({items:z.array(ChatRecommendation)});
export type ChatRecommendations=z.infer<typeof ChatRecommendations>;
