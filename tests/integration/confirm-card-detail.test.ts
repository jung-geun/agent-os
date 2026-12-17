import {createElement} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {describe,expect,it} from 'vitest';
import {DiscordForms} from '../../apps/control/src/discord-forms.ts';
import {PrivateStore} from '../../apps/control/src/config.ts';
import {closedAnswerNote} from '../../apps/control/src/native-ask.ts';
import {NativeAskUserInput,NativeQuestion,nativeCallLimits} from '@agent-os/contracts/native-agent';
import {permissionCardChoices} from '@agent-os/contracts/tool-permissions';
import {callDetail,clipMiddle,confirmQuestion,hideSecrets} from '../../apps/control/src/native-safety.ts';
import {TaintTracker} from '../../apps/control/src/run-taint.ts';
import {AsyncQuestions} from '../../apps/control/src/native-async.ts';
import {answeredMessage,askMessage,callFileName,closedMessage,discordLimits} from '../../apps/control/src/discord-ask.ts';
import {askText,callText,telegramHtml} from '../../apps/control/src/channel-common.ts';
import {slackSections} from '../../apps/control/src/slack-channel.ts';
import {PermissionCard} from '../../apps/web/src/permission-card.tsx';
import type {NativeEvent,NativeRun,NativeSessionDetail} from '@agent-os/contracts/native-agent';
import {buildRunTree,consoleHistoryReducer,ConsoleEvent,type ConsoleHistory} from '../../apps/web/src/task-console-model.ts';
import {AgentMessage} from '../../apps/web/src/agent-chat-message.tsx';

/*
 * The confirmation card shows which tool a call uses and its input whole (native-safety.ts callDetail → NativeQuestion.call), on every
 * surface: the web card, Discord (code block, a file when too long), Telegram and Slack; secrets are hidden and said so; a card whose
 * run ended closes and a late answer to it is refused (native-async.ts close / matchClosed).
 */
const heredoc=["cd \"/Users/me/work/08f0d2ae\" && python3 - <<'EOF'","p='tests/integration/native-hitl.test.ts'","s=open(p).read()",
 ...Array.from({length:14},(_,index)=>"s=s.replace(\"before   "+index+"\",\"after\\tline "+index+"\")"),"open(p,'w').write(s)","EOF"].join('\n');
/** The card an owner run asks after reading web search results, as native-agent.ts guardCall builds it. */
const card=(command:string,id='call-1')=>{
 const taint=new TaintTracker();taint.record('web_search','w1');
 const decision=taint.checkRisky('exec','exec',{summary:command},'owner','always');
 if(decision==='allow'||!('confirm' in decision))throw new Error('expected a card');
 return confirmQuestion(decision.confirm,id,{rules:'exec(python3:*)',scopes:['session','global']},callDetail('exec',{command}));
};
const session='3f1a7a52-0f3b-4f43-8f1d-6b2f0e6f9a11',main='aaaaaaaa-0f3b-4f43-8f1d-6b2f0e6f9a01',at='2026-12-17T10:00:00.000Z';
const mainRun:NativeRun={id:main,sessionId:session,parentRunId:null,role:'main',prompt:'고쳐 줘',state:'running',finalText:null,errorCode:null,errorMessage:null,model:'m',totalTokens:0,turns:0,createdAt:at,startedAt:at,finishedAt:null,attachments:[]};
const detail:NativeSessionDetail={session:{id:session,title:'t',channel:'console',externalRef:null,parentSessionId:null,connectionId:null,model:null,createdAt:at,updatedAt:at},runs:[mainRun],events:[],lastSeq:0,truncated:false};
/** The conversation's view of the main run after `events` (task-console-model.ts). */
const foldEvents=(events:{type:NativeEvent['type'];payload:Record<string,unknown>}[])=>{
 let history:ConsoleHistory|null=consoleHistoryReducer(null,{type:'snapshot',detail});
 events.forEach((item,index)=>{history=consoleHistoryReducer(history,{type:'event',event:ConsoleEvent.parse({seq:index+1,sessionId:session,runId:main,parentRunId:null,role:'main',type:item.type,payload:item.payload,at})});});
 return buildRunTree(history!)[0]!;
};

describe('confirmation card: the call in full',()=>{
 it('keeps a long heredoc command as it was sent, and the question line names the tool',()=>{
  expect(heredoc.length).toBeGreaterThan(500);
  const question=card(heredoc);
  expect(question.call).toEqual({tool:'exec',input:heredoc});
  expect(question.question).toMatch(/^\[안전 확인 [0-9a-f]{6}\] 신뢰할 수 없는 외부 내용\(웹 검색 결과\)을 읽은 뒤의 실행입니다\. exec 명령을 실행할까요\?/);
  // The command is no longer folded into the question line.
  expect(question.question).not.toContain('python3');
  expect(question.question.length).toBeLessThanOrEqual(300);
  expect(NativeQuestion.parse(question)).toEqual(question);
  // Older recorded questions (no call) still read; a model's ask_user can never carry one.
  expect(NativeQuestion.safeParse({question:'계속할까요?',kind:'single',options:[{label:'예'},{label:'아니오'}]}).success).toBe(true);
  expect(NativeAskUserInput.safeParse({...question}).success).toBe(false);
 });
 it('shows other settings of exec, file writes with their content, other tools as indented JSON',()=>{
  expect(callDetail('exec',{command:'npm test',cwd:'/tmp/x',background:true,timeoutMs:5000}).input).toBe('npm test\n\n# cwd: /tmp/x\n# background: true\n# timeoutMs: 5000');
  expect(callDetail('write_file',{path:'/etc/hosts',content:'127.0.0.1 a\n::1 a\n'}).input).toBe('# write_file /etc/hosts\n\n--- content ---\n127.0.0.1 a\n::1 a\n');
  expect(callDetail('edit_file',{path:'a.ts',oldText:'x  =  1',newText:'x = 2'}).input).toBe('# edit_file a.ts\n\n--- oldText ---\nx  =  1\n\n--- newText ---\nx = 2');
  expect(callDetail('agentos_settings',{action:'set',key:'agent.model',value:'x'}).input).toBe('{\n  "action": "set",\n  "key": "agent.model",\n  "value": "x"\n}');
 });
 it('cuts only past 8,000 characters, keeping start and end around the left-out count',()=>{
  const long='START\n'+'x'.repeat(20_000)+'\nEND';
  const call=callDetail('exec',{command:long});
  expect(call.truncated).toBe(true);
  expect(call.input.startsWith('START\n')).toBe(true);
  expect(call.input.endsWith('\nEND')).toBe(true);
  expect(call.input).toMatch(/…\(중간 [\d,]+자 생략\)…/);
  expect(call.input.length).toBeLessThanOrEqual(nativeCallLimits.input+60);
  expect(clipMiddle('short').truncated).toBe(false);
 });
 it('hides secrets and says so; the approval stays with the real call',()=>{
  const command='curl -H "Authorization: Bearer abcdefghijklmnopqrstuvwxyz123456" --password hunter2 https://x.example && GITHUB_TOKEN=ghp_FAKEfakeFAKEfakeFAKEfakeFAKEfake0000 git push\necho kept   spacing';
  const call=callDetail('exec',{command},['hunter2']);
  expect(call.redacted).toBe(true);
  expect(call.input).not.toContain('hunter2');
  expect(call.input).not.toContain('ghp_FAKEfakeFAKEfakeFAKEfakeFAKEfake0000');
  expect(call.input).not.toContain('abcdefghijklmnopqrstuvwxyz123456');
  expect(call.input).toContain('[가림]');
  expect(call.input).toContain('\necho kept   spacing');
  expect(hideSecrets('ls -la').redacted).toBe(false);
 });
});

describe('confirmation card on each surface',()=>{
 it('Discord: the call in a code block of the embed (``` escaped), the answered and closed cards keep it',()=>{
  const question=card(heredoc+'\necho "```"');
  const message=askMessage(question,'0123456789abcdef') as unknown as {embeds:{title:string;description:string}[];attachedFiles?:unknown};
  const description=message.embeds[0]!.description;
  expect(message.embeds[0]!.title).toContain('exec 명령을 실행할까요?');
  expect(description).toContain('도구: `exec`');
  expect(description).toContain('```sh\n'+heredoc);
  expect(description.match(/```/g)).toHaveLength(2);
  expect(message.attachedFiles).toBeUndefined();
  const answered=answeredMessage(question,{chosen:['한 번 허용'],other:''},'소유자');
  expect(answered.embeds[0]!.description).toContain('```sh\n'+heredoc);
  expect(answered.embeds[0]!.description).toContain('✅ **소유자**: 한 번 허용');
  const closed=closedMessage(question,'⏹ 작업이 끝나 더 이상 필요 없음');
  expect(closed.embeds[0]!.description).toContain('```sh\n'+heredoc);
  expect(closed.embeds[0]!.description).toContain('⏹ 작업이 끝나 더 이상 필요 없음');
  expect(closed.components).toEqual([]);
 });
 it('Discord: a call past the embed limit keeps its start and goes along whole as command.txt',()=>{
  const long=Array.from({length:150},(_,index)=>'echo line '+index+' '+'y'.repeat(20)).join('\n');
  const question=card(long);
  const message=askMessage(question,'0123456789abcdef') as unknown as {embeds:{description:string}[];attachedFiles?:{name:string;content:string}[]};
  expect(message.embeds[0]!.description.length).toBeLessThanOrEqual(discordLimits.embedDescription);
  expect(message.embeds[0]!.description).toContain('echo line 0 ');
  expect(message.embeds[0]!.description).toContain('첨부 파일 '+callFileName);
  expect(message.attachedFiles).toEqual([{name:'command.txt',content:long}]);
 });
 it('web: the tool name and a <pre> with the input, a copy button, notes for hidden or left-out parts',()=>{
  const question={...card(heredoc),call:{tool:'exec',input:heredoc,redacted:true}};
  const html=renderToStaticMarkup(createElement(PermissionCard,{question,choices:permissionCardChoices(question)!,onAnswer:()=>undefined,sending:false,error:''}));
  expect(html).toContain('도구: <code>exec</code>');
  expect(html).toMatch(/<pre class="perm-card-input"[^>]*>cd &quot;\/Users\/me\/work\/08f0d2ae&quot; &amp;&amp; python3 - &lt;&lt;&#x27;EOF&#x27;\np=/);
  expect(html).toContain('perm-card-copy');
  expect(html).toContain('[가림]으로 바꿔');
 });
 it('web: a confirmation card comes from the run\'s questions, and shows when it closed',()=>{
  const question=card('npm test');
  const view=foldEvents([
   {type:'run.question',payload:{askId:'q-1',state:'asked',toolCallId:'call-1',ask:question}},
   {type:'run.question',payload:{askId:'q-1',state:'closed',toolCallId:'call-1',note:'⏹ 작업이 끝나 더 이상 필요 없음 (취소됨)'}},
  ]);
  expect(view.asks?.['call-1']).toMatchObject({askId:'q-1',state:'closed',note:'⏹ 작업이 끝나 더 이상 필요 없음 (취소됨)',question:{call:{tool:'exec',input:'npm test'}}});
  const html=renderToStaticMarkup(createElement(AgentMessage,{view,nowMs:Date.parse(at),onCancel:()=>undefined,onOpenSession:()=>undefined,onOpenSources:()=>undefined}));
  expect(html).toContain('exec 확인');
  expect(html).toContain('<pre class="perm-card-input"');
  expect(html).toContain('⏹ 작업이 끝나 닫힘 (취소됨)');
  // Closed: no answering any more; the card folds to one line (confirm-card-collapse.test.ts), the call behind "펼치기".
  expect(html).toContain('perm-card-done');
  expect(html).not.toContain('<fieldset');
  expect(html).not.toContain('perm-card-once');
  const waiting=foldEvents([{type:'run.question',payload:{askId:'q-2',state:'asked',toolCallId:'call-2',ask:question}}]);
  const live=renderToStaticMarkup(createElement(AgentMessage,{view:waiting,nowMs:Date.parse(at),onCancel:()=>undefined,onOpenSession:()=>undefined,onOpenSources:()=>undefined,live:{send:()=>undefined,answered:new Set<string>(),sending:false,error:'',uncertain:false}}));
  expect(live).toContain('한 번 허용');
  expect(live).not.toMatch(/<fieldset disabled/);
 });
 it('Telegram: <pre> with the input HTML-escaped; Slack: a code block over several sections when long',()=>{
  const question=card(heredoc+'\nif [ 1 -lt 2 ]; then echo "<b>&"; fi');
  const html=telegramHtml(askText(question,'아래에서 하나를 고르세요.'));
  expect(html).toContain('<pre><code class="language-sh">cd "/Users/me/work/08f0d2ae" &amp;&amp; python3 - &lt;&lt;\'EOF\'\np=');
  expect(html).toContain('echo "&lt;b&gt;&amp;"; fi</code></pre>');
  expect(html).toContain('도구: <code>exec</code>');
  const cut=callText({tool:'exec',input:'z'.repeat(5000)},1000);
  expect(cut.cut).toBe(true);
  expect(cut.text).toContain('첨부 파일 command.txt');
  const long=Array.from({length:300},(_,index)=>'echo slack '+index).join('\n');
  const sections=slackSections(askText(card(long),'아래에서 하나를 고르세요.'));
  expect(sections.length).toBeGreaterThan(1);
  for(const section of sections)expect(section.length).toBeLessThanOrEqual(3000);
  expect(sections.join('\n')).toContain('echo slack 299');
 });
});

describe('a card closed with its run',()=>{
 it('takes no answer: open() leaves it out, matchClosed finds it for the "이미 끝난 작업" reply',()=>{
  const questions=new AsyncQuestions();
  const question=card('npm test');
  const {ask}=questions.add({runId:'r1',sessionId:'s1',toolCallId:'call-1',question,requester:null})!;
  const message='질문: '+question.question+'\n답변: 한 번 허용';
  expect(questions.match('s1',message)).toBe(ask);
  expect(questions.waitingOf('r1')).toEqual([ask]);
  expect(questions.close(ask,'⏹ 작업이 끝나 더 이상 필요 없음')).toBe(true);
  expect(questions.close(ask,'again')).toBe(false);
  expect(questions.match('s1',message)).toBeUndefined();
  expect(questions.matchClosed('s1',message)).toBe(ask);
  expect(questions.open('s1')).toEqual([]);
  expect(ask).toMatchObject({state:'closed',closedNote:'⏹ 작업이 끝나 더 이상 필요 없음'});
 });
});

describe('Discord: a card whose run ended',()=>{
 it('loses its buttons, keeps the call and says why; a click afterwards only hears the work is over',async()=>{
  const directory=await mkdtemp(join(tmpdir(),'confirm-forms-'));
  try{
   const store=new PrivateStore(directory);await store.initialize();
   const sent:Record<string,unknown>[]=[],edits:Record<string,unknown>[]=[],replies:Record<string,unknown>[]=[],delivered:string[]=[];
   const forms=new DiscordForms(store,{ready:()=>true,send:async(_channel,body)=>{sent.push(body);return '900000000000000001';},edit:async(_channel,_message,body)=>{edits.push(body);},
    respond:async(_interaction,body)=>{replies.push(body);},allowed:()=>true,manager:()=>true,deliver:(_form,text)=>{delivered.push(text);return true;},report:()=>undefined,now:()=>Date.now()},{tickMs:60_000});
   const question=card(heredoc);
   await forms.post({channelId:'800000000000000001',guild:true,guildId:'700000000000000001',runId:'run-1',question,requester:null,live:true,askId:'q-1'});
   const posted=sent[0] as {embeds:{description:string}[];components:{components:{custom_id:string}[]}[]};
   expect(posted.embeds[0]!.description).toContain('```sh\n'+heredoc);
   const once=posted.components[0]!.components[0]!.custom_id;
   await forms.closeAsk('q-1','⏹ 작업이 끝나 더 이상 필요 없음 (이 실행의 시간 한도를 넘었습니다.)');
   await new Promise(resolve=>setTimeout(resolve,10));
   const closed=edits.at(-1) as {embeds:{description:string}[];components:unknown[]};
   expect(closed.components).toEqual([]);
   expect(closed.embeds[0]!.description).toContain('```sh\n'+heredoc);
   expect(closed.embeds[0]!.description).toContain('⏹ 작업이 끝나 더 이상 필요 없음 (이 실행의 시간 한도를 넘었습니다.)');
   await forms.interact({id:'600000000000000001',token:'t',type:3,channel_id:'800000000000000001',guild_id:'700000000000000001',member:{nick:null,user:{id:'500000000000000001',username:'소유자'}},data:{custom_id:once}});
   expect(replies.at(-1)).toMatchObject({type:4,data:{content:closedAnswerNote,flags:64}});
   expect(delivered).toEqual([]);
   forms.stop();await forms.flush();
  }finally{await rm(directory,{recursive:true,force:true});}
 });
});
