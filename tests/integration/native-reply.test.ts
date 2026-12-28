import {ExecEvent} from '@agent-os/contracts/native-exec';
import {toolLine} from '../../scripts/agentos-cli/chat-model.ts';
import {describe,expect,it} from 'vitest';
import {externalToolReply,replyAttribution,redactReplyAccounts,sumModelReplies,withoutAccountEmail} from '@agent-os/contracts/native-reply';
import {applyRunStatus,newRunStatus,modelBreakdown} from '@agent-os/contracts/native-run-status';

const route={provider:'provider',model:'request',name:'Requested Model',connectionId:'connection',connectionLabel:'Max (owner@example.invalid)',effort:'medium',turn:2};
describe('reply attribution',()=>{
 it('keeps the request and provider-reported model separately; preserves zero and never guesses reasoning tokens',()=>{
  expect(replyAttribution(route,{responseModel:'served',usage:{input:0,output:900,cacheRead:380000,totalTokens:380900,reasoningTokens:7}},2000)).toMatchObject({provider:route.provider,model:'served',name:'served',requestedModel:'request',connectionLabel:route.connectionLabel,effort:'medium',turn:2,durationMs:2000,tokens:{input:0,output:900,cacheRead:380000,reasoning:7,total:380900}});
  expect(replyAttribution(route,{usage:{output:4}}).tokens?.reasoning).toBeUndefined();
 });
 it('redacts nested account addresses without mutating the owner view',()=>{
  const original={reply:replyAttribution(route,{}),from:{name:'another@example.invalid'}};
  expect(JSON.stringify(redactReplyAccounts(original))).not.toContain('@example.invalid');
  expect(original.reply.connectionLabel).toBe(route.connectionLabel);
 });
 it('tarsus-reply: preserves long non-address words and redacts adjacent addresses',()=>{
  const word='가'.repeat(90_000);
  expect(withoutAccountEmail(word+' one@example.invalid!two@example.test')).toBe(word+' [계정 주소 숨김][계정 주소 숨김]');
 });
 it('attributes status to the served model and reports multiple models only, not account-only switches',()=>{
  const first=replyAttribution(route,{stopReason:'stop'}),account=replyAttribution({...route,connectionId:'other'},{stopReason:'stop'}),fallback=replyAttribution(route,{responseModel:'served',stopReason:'stop'}),status=newRunStatus();
  for(const reply of [first,account,fallback])applyRunStatus(status,{type:'run.usage',payload:{reply}});
  expect(status.model).toBe('served');expect(status.change).toContain('served');
  const finish=(replies:typeof first[])=>applyRunStatus(status,{type:'run.finished',payload:{replies:sumModelReplies(replies.map(reply=>({reply})))}});
  finish([first,account]);expect(modelBreakdown(status)).toBe('');
  finish([first,account,fallback]);expect(modelBreakdown(status)).toContain('모델별 Requested Model 2턴 / served 1턴');
 });
 it('keeps additive exec events compatible and distinguishes A2A from MCP in text clients',()=>{
  const end={type:'tool.end',runId:'00000000-0000-4000-8000-000000000001',toolCallId:'tool-one',name:'a2a_send',ok:true,summary:'answer',durationMs:41};
  expect(ExecEvent.safeParse(end).success).toBe(true);
  const payload={name:end.name,externalName:'reviewer',reportedReply:{model:'Remote Review',effort:'low',tokens:{cacheRead:200,output:4}}};
  const external=externalToolReply(payload);
  expect(ExecEvent.safeParse({...end,external}).success).toBe(true);
  const item={kind:'tool' as const,id:end.toolCallId,name:end.name,input:{},state:'done' as const,durationMs:41,external};
  expect(toolLine(item)).toContain('외부 A2A 에이전트 · reviewer · 완료 · Remote Review · low · 출력 4 · 캐시 읽기 200 · 41ms');
  expect(toolLine({...item,external:externalToolReply({name:'a2a_send'})})).toContain('모델 정보 없음');
  expect(toolLine({...item,external:externalToolReply({...payload,name:'mcp__reports__lookup'})})).toBe('외부 도구 · 완료 · 41ms');
 });

});
