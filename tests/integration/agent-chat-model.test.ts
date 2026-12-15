import {describe,expect,it} from 'vitest';
import {answerText,chatItems,pendingQuestion,runTodos,stepQuestion,citedLinks,collectSources,searchOf,sourceCount,webLink,formatElapsed,isLiveState,parseInline,parseMarkdown,plainText,relativeTime,threadState,toolLabel,workSummary} from '../../apps/web/src/agent-chat-model.ts';
import {formatTokens} from '../../apps/web/src/agent-chat-status.tsx';
import {parseNativeCommand} from '@agent-os/contracts/native-agent';
import type {RunView,TextStep,ToolStep} from '../../apps/web/src/task-console-model.ts';

const tool=(id:string,state:ToolStep['state']='done',name='exec',input:unknown={command:'ls'}):ToolStep=>({kind:'tool',id,name,state,input});
const say=(id:string,text:string):TextStep=>({kind:'text',id,text});

describe('model output as Markdown',()=>{
 it('reads bold, inline code and links, and keeps everything else as text',()=>{
  expect(parseInline('**중요** `exec` [문서](https://example.com/a) 끝')).toEqual([
   {type:'strong',children:[{type:'text',text:'중요'}]},{type:'text',text:' '},{type:'code',text:'exec'},{type:'text',text:' '},
   {type:'link',href:'https://example.com/a',text:'문서'},{type:'text',text:' 끝'},
  ]);
 });
 it('links bare addresses without the punctuation that ends the sentence',()=>{
  expect(parseInline('보세요 https://example.com/x.')).toEqual([{type:'text',text:'보세요 '},{type:'link',href:'https://example.com/x',text:'https://example.com/x'},{type:'text',text:'.'}]);
 });
 it('never turns a script address or HTML into a link or element',()=>{
  const inline=parseInline('[x](javascript:alert(1)) <img src=x onerror=alert(1)> [y](data:text/html,hi)');
  expect(inline.every(part=>part.type==='text')).toBe(true);
  expect(inline.map(part=>part.type==='text'?part.text:'').join('')).toContain('<img src=x onerror=alert(1)>');
 });
 it('splits an answer like the ones the agent writes into headings, lists, code and paragraphs',()=>{
  const blocks=parseMarkdown([
   '## 4. 확인된 문제와 위험','1. **git 저장소가 아닙니다.** `.git`이 없습니다.','   바뀌는 양이 많습니다.','2. 문서와 DB가 다릅니다.','','- 하나','- 둘','',
   '```bash','echo hi','```','','> 인용','---','첫 줄','둘째 줄',
  ].join('\n'));
  expect(blocks.map(block=>block.type)).toEqual(['heading','list','list','code','quote','rule','paragraph']);
  expect(blocks[0]).toMatchObject({type:'heading',level:2});
  expect(blocks[1]).toMatchObject({type:'list',ordered:true});
  expect((blocks[1] as {items:unknown[]}).items).toHaveLength(2);
  expect(JSON.stringify((blocks[1] as {items:unknown[]}).items[0])).toContain('바뀌는 양이 많습니다.');
  expect(blocks[2]).toMatchObject({type:'list',ordered:false});
  expect(blocks[3]).toEqual({type:'code',language:'bash',text:'echo hi'});
  expect(blocks[6]).toMatchObject({type:'paragraph',inline:[{type:'text',text:'첫 줄\n둘째 줄'}]});
 });
 it('flattens an answer to one plain line for the thread list',()=>{
  expect(plainText('## 결과\n**Library**가 가장 큽니다.\n- `code` 40G\n```bash\nls\n```\n[문서](https://example.com)')).toBe('결과 Library가 가장 큽니다. code 40G ls 문서');
 });
 it('keeps a table without its delimiter row as plain text and closes an unterminated code fence at the end',()=>{
  expect(parseMarkdown('| a | b |\n| 1 | 2 |')).toEqual([{type:'code',language:'',text:'| a | b |\n| 1 | 2 |'}]);
  expect(parseMarkdown('| a | b |\n|---|---|\n| 1 | 2 |')[0]).toMatchObject({type:'table'});
  expect(parseMarkdown('```\nunfinished\nmore')).toEqual([{type:'code',language:'',text:'unfinished\nmore'}]);
  expect(parseMarkdown('')).toEqual([]);
 });
});

describe('what a thread shows of the agent working',()=>{
 it('groups consecutive tool calls into one work group between the messages',()=>{
  const items=chatItems([tool('a'),tool('b'),say('t1','중간 보고'),tool('c'),say('t2','끝')]);
  expect(items.map(item=>item.kind==='work'?'work:'+item.steps.map(step=>step.id).join(','):item.kind==='say'?'say:'+item.step.text:'ask')).toEqual(['work:a,b','say:중간 보고','work:c','say:끝']);
 });
 it('breaks a work group at a message the owner sent meanwhile, which stays a message of its own',()=>{
  const items=chatItems([tool('a'),{kind:'owner',id:'o1',text:'중간 지시'},tool('b')]);
  expect(items.map(item=>item.kind==='work'?'work:'+item.steps.map(step=>step.id).join(','):item.kind==='steer'?'steer:'+item.step.text:item.kind)).toEqual(['work:a','steer:중간 지시','work:b']);
 });
 it('counts the steps of a group and calls out running and failed ones',()=>{
  expect(workSummary([tool('a'),tool('b','failed'),tool('c','running')])).toBe('3단계 · 1개 실행 중 · 실패 1');
  expect(workSummary([tool('a')])).toBe('1단계');
 });
 it('says what each tool call does in one line',()=>{
  expect(toolLabel(tool('a','done','exec',{command:'cd ~/code\nls -la'}))).toEqual({verb:'명령 실행',detail:'cd ~/code'});
  expect(toolLabel(tool('a','done','read_file',{path:'/etc/hosts'}))).toEqual({verb:'파일 읽기',detail:'/etc/hosts'});
  expect(toolLabel(tool('a','done','spawn_agent',{role:'coding',task:'버그를 고쳐줘'}))).toEqual({verb:'하위 에이전트 시작',detail:'coding · 버그를 고쳐줘'});
  expect(toolLabel(tool('a','done','browser',{action:'open',url:'https://example.com'}))).toEqual({verb:'브라우저',detail:'open · https://example.com'});
  // A tool this web does not know shows its own name and the field that usually says what it acts on (here the default command).
  expect(toolLabel(tool('a','done','future_tool',undefined))).toEqual({verb:'future_tool',detail:'ls'});
  expect(toolLabel(tool('a','done','future_tool',{x:1}))).toEqual({verb:'future_tool',detail:''});
  expect(toolLabel(tool('a','done','exec',{command:'x'.repeat(300)})).detail).toHaveLength(140);
 });
 it('labels every run state of a session and knows which are still live',()=>{
  expect(threadState(null)).toEqual({label:'새 세션',tone:'idle'});
  expect(threadState('running')).toEqual({label:'작업 중',tone:'live'});
  expect(threadState('failed').tone).toBe('bad');
  expect(['queued','running'].every(state=>isLiveState(state as 'queued'|'running'))).toBe(true);
  expect(['succeeded','failed','cancelled','interrupted',null].some(state=>isLiveState(state as 'failed'|null))).toBe(false);
 });
});

describe('time labels',()=>{
 it('writes durations the way a person reads them',()=>{
  expect(formatElapsed(0,850)).toBe('850ms');
  expect(formatElapsed(0,12_400)).toBe('12초');
  expect(formatElapsed(0,80_000)).toBe('1분 20초');
  expect(formatElapsed(0,3_900_000)).toBe('1시간 5분');
  expect(formatElapsed(5000,1000)).toBe('0ms');
 });
 it('says how long ago a message was written',()=>{
  const now=Date.parse('2026-12-07T12:00:00Z'),ago=(minutes:number)=>new Date(now-minutes*60000).toISOString();
  expect(relativeTime(ago(0),now)).toBe('방금');
  expect(relativeTime(ago(5),now)).toBe('5분 전');
  expect(relativeTime(ago(180),now)).toBe('3시간 전');
  expect(relativeTime(ago(3*1440),now)).toBe('3일 전');
  expect(relativeTime('not a date',now)).toBe('');
 });
});

describe('web sources behind a thread',()=>{
 const run=(id:string,role:'main'|'task'|'coding',patch:Partial<RunView['run']>={}):RunView['run']=>({id,sessionId:'s',parentRunId:role==='main'?null:'main',role,prompt:'p',state:'succeeded',finalText:null,errorCode:null,errorMessage:null,model:null,totalTokens:0,turns:0,createdAt:'',startedAt:null,finishedAt:null,attachments:[],...patch});
 const view=(r:RunView['run'],timeline:RunView['timeline'],children:RunView[]=[]):RunView=>({run:r,timeline,streaming:'',children});
 it('recognises search result pages and their query',()=>{
  expect(searchOf('https://www.google.com/search?q=agent%20os&hl=ko')).toEqual({engine:'Google',query:'agent os'});
  expect(searchOf('https://search.naver.com/search.naver?query=%EB%82%A0%EC%94%A8')).toEqual({engine:'네이버',query:'날씨'});
  expect(searchOf('https://www.google.com/maps?q=seoul')).toBeNull();
  expect(searchOf('https://example.com/?q=x')).toBeNull();
 });
 it('only accepts http(s) addresses and keeps titles as plain text',()=>{
  expect(webLink('javascript:alert(1)')).toBeNull();
  expect(webLink('https://www.example.com/a#top','  A\n title ')).toEqual({url:'https://www.example.com/a',host:'example.com',title:'A title'});
  expect(citedLinks('출처: [문서](https://example.com/doc), https://b.example/x.\n- **[목록](https://c.example/)**')).toEqual([
   {url:'https://example.com/doc',host:'example.com',title:'문서'},{url:'https://b.example/x',host:'b.example',title:''},{url:'https://c.example/',host:'c.example',title:'목록'},
  ]);
 });
 it('gathers searches, pages, fetched addresses and cited links from a run and its sub-agents',()=>{
  const search={kind:'tool' as const,id:'b1',name:'browser',state:'done' as const,input:{action:'goto',url:'https://duckduckgo.com/?q=pi+agent'}};
  const read={kind:'tool' as const,id:'b2',name:'browser',state:'done' as const,input:{action:'snapshot'},sources:{page:{url:'https://duckduckgo.com/?q=pi+agent',title:'pi agent at DuckDuckGo'},links:[{url:'https://pi.example/docs',title:'Pi docs'},{url:'ftp://x.example/',title:'bad'}]}};
  const page={kind:'tool' as const,id:'b3',name:'browser',state:'failed' as const,input:{action:'open',url:'https://pi.example/docs'}};
  const curl=tool('e1','done','exec',{command:"curl -s 'https://api.example.com/v1/x' | jq ."});
  const child=view(run('child','task',{finalText:'요약 [Pi docs](https://pi.example/docs)'}),[search,read,page]);
  const root=view(run('main','main',{finalText:'결과는 https://pi.example/docs 와 https://blog.example/post 참고'}),[curl],[child]);
  const {visits,cited}=collectSources([root]);
  expect(visits.map(visit=>[visit.kind,visit.url,visit.role,visit.state])).toEqual([
   ['fetch','https://api.example.com/v1/x','main','done'],
   ['search','https://duckduckgo.com/?q=pi+agent','task','done'],
   ['page','https://pi.example/docs','task','failed'],
  ]);
  expect(visits[1]).toMatchObject({engine:'DuckDuckGo',query:'pi agent',title:'pi agent at DuckDuckGo',links:[{url:'https://pi.example/docs',title:'Pi docs'}]});
  expect(cited.map(link=>[link.url,link.role])).toEqual([['https://pi.example/docs','main'],['https://blog.example/post','main']]);
  expect(sourceCount({visits,files:[],cited})).toBe(5);
  expect(collectSources([child]).visits).toHaveLength(2);
 });
 it('lists files read as input once per path, with how often and whether any read succeeded',()=>{
  const steps:ToolStep[]=[
   tool('f1','failed','read_file',{path:'/etc/agent-os/private.key'}),
   tool('f2','done','read_file',{path:'src/main.ts',offset:1,limit:50}),
   tool('f3','failed','read_file',{path:'src/main.ts',offset:400}),
   tool('f4','done','write_file',{path:'out.txt',content:'x'}),
  ];
  const child=view(run('child','coding'),[tool('f5','running','read_file',{path:'docs/README.md'})]);
  const {files}=collectSources([view(run('main','main'),steps,[child])]);
  expect(files.map(file=>[file.path,file.name,file.reads,file.state,file.role])).toEqual([
   ['/etc/agent-os/private.key','private.key',1,'failed','main'],
   ['src/main.ts','main.ts',2,'done','main'],
   ['docs/README.md','README.md',1,'running','coding'],
  ]);
  expect(sourceCount({visits:[],files,cited:[]})).toBe(3);
 });
 it('lists the results of a search tool that has no page of its own under its query',()=>{
  const step:ToolStep={kind:'tool',id:'w1',name:'web_search',state:'done',input:{query:'에이전트 OS'},sources:{page:null,links:[{url:'https://a.example/',title:'A'}]}};
  expect(collectSources([view(run('main','main'),[step])]).visits).toMatchObject([{kind:'search',engine:'web_search',query:'에이전트 OS',links:[{url:'https://a.example/'}]}]);
 });
 it('treats a redirected navigation and its snapshot as one visit, and one search as one entry',()=>{
  const steps:ToolStep[]=[
   {kind:'tool',id:'g1',name:'browser',state:'done',input:{action:'goto',url:'https://google.com/search?q=pi'}},
   {kind:'tool',id:'s1',name:'browser',state:'done',input:{action:'snapshot'},sources:{page:{url:'https://www.google.com/search?q=pi&sca_esv=1',title:'pi - Google'},links:[{url:'https://a.example/p#one',title:'A'},{url:'https://a.example/p#two',title:'A again'}]}},
   {kind:'tool',id:'g2',name:'browser',state:'done',input:{action:'goto',url:'http://short.example/x'}},
   {kind:'tool',id:'s2',name:'browser',state:'done',input:{action:'snapshot'},sources:{page:{url:'https://short.example/final',title:'Final'},links:[]}},
  ];
  const {visits}=collectSources([view(run('main','main'),steps)]);
  expect(visits.map(visit=>[visit.kind,visit.url,visit.title,visit.links.length])).toEqual([
   ['search','https://google.com/search?q=pi','pi - Google',1],
   ['page','https://short.example/final','Final',0],
  ]);
 });
 it('cleans addresses fetched by commands: no trailing shell punctuation, no credentials',()=>{
  const step=tool('e2','done','exec',{command:'curl https://user:pw@a.example/x; curl https://b.example/y.'});
  expect(collectSources([view(run('main','main'),[step])]).visits.map(visit=>visit.url)).toEqual(['https://a.example/x','https://b.example/y']);
 });
});

describe('questions the agent asks the owner',()=>{
 const choice={question:'어느 방식으로 진행할까요?',kind:'single',options:[{label:'git init',description:'처음부터 기록'},{label:'그대로 두기'}]};
 const base=(timeline:RunView['timeline'],state:RunView['run']['state']='succeeded'):RunView=>({run:{id:'r',sessionId:'s',parentRunId:null,role:'main',prompt:'p',state,finalText:null,errorCode:null,errorMessage:null,model:null,totalTokens:0,turns:0,createdAt:'',startedAt:null,finishedAt:null,attachments:[]},timeline,streaming:'',children:[]});
 it('shows a question as its own item, apart from the work group before it',()=>{
  const items=chatItems([tool('a'),tool('q','done','ask_user',choice)]);
  expect(items.map(item=>item.kind)).toEqual(['work','ask']);
  expect(items[1]).toMatchObject({kind:'ask',question:{kind:'single'}});
 });
 it('keeps a question the console cannot show as an ordinary step',()=>{
  for(const input of [{question:'옵션 없음',kind:'single'},{question:'q',kind:'text',options:[{label:'a'},{label:'b'}]},{truncated:'{"question":"…'}]){
   expect(stepQuestion(tool('q','done','ask_user',input))).toBeNull();
   expect(chatItems([tool('q','done','ask_user',input)])[0]?.kind).toBe('work');
  }
  // A refused question, or one whose call has not finished, is not shown as a question to answer.
  expect(stepQuestion(tool('q','failed','ask_user',choice))).toBeNull();
  expect(stepQuestion(tool('q','running','ask_user',choice))).toBeNull();
 });
 it('waits for an answer only when the finished run ended on the question',()=>{
  const asked=tool('q','done','ask_user',choice);
  expect(pendingQuestion(base([say('t','확인할게요'),asked]))).toMatchObject({stepId:'q',question:{question:choice.question}});
  expect(pendingQuestion(base([asked,say('t','그냥 진행했습니다')]))).toBeNull();
  expect(pendingQuestion(base([asked],'running'))).toBeNull();
  expect(pendingQuestion(base([asked],'failed'))).toBeNull();
  expect(pendingQuestion(base([tool('q','running','ask_user',choice)],'succeeded'))).toBeNull();
 });
 it('answers with the question repeated, so the answer stands on its own',()=>{
  const question={question:'무엇을 확인할까요?',kind:'multi' as const,options:[{label:'테스트'},{label:'문서'}],allowOther:true};
  expect(answerText(question,['문서','테스트'],'  배포  ')).toBe('질문: 무엇을 확인할까요?\n답변: 테스트, 문서, 배포');
  expect(answerText({question:'이름은?',kind:'text'},[],'agent-os')).toBe('질문: 이름은?\n답변: agent-os');
 });
});

describe('the todo list a run keeps',()=>{
 const list=(status:string)=>({todos:[{content:'확인',status:'completed'},{content:'수정',status}]});
 it('shows the newest list the run wrote, and none of its updates as steps',()=>{
  const timeline=[tool('t1','done','todo_write',list('pending')),tool('a'),tool('t2','done','todo_write',list('in_progress')),tool('b')];
  expect(runTodos(timeline)?.map(todo=>todo.status)).toEqual(['completed','in_progress']);
  expect(chatItems(timeline)).toEqual([{kind:'work',id:'work-a',steps:[timeline[1],timeline[3]]}]);
 });
 it('ignores a refused or unreadable list and keeps the one before it',()=>{
  const timeline=[tool('t1','done','todo_write',list('pending')),tool('t2','failed','todo_write',list('in_progress')),tool('t3','done','todo_write',{truncated:'{"todos":…'})];
  expect(runTodos(timeline)?.[1]?.status).toBe('pending');
  // The refused list stays visible as a failed step, so the owner sees the agent's plan was not saved.
  expect(chatItems(timeline)).toEqual([{kind:'work',id:'work-t2',steps:[timeline[1]]}]);
  expect(runTodos([tool('a')])).toBeNull();
 });
});

describe('token counts in the status line',()=>{
 it('shortens counts the way the status line shows them',()=>{
  expect([0,950,1000,45200,128000,200000,1000000,1500000].map(formatTokens)).toEqual(['0','950','1k','45.2k','128k','200k','1M','1.5M']);
 });
});

describe('slash commands',()=>{
 it('recognises only a known command as the first word, with the rest as its argument',()=>{
  expect(parseNativeCommand('/model')).toEqual({name:'model',args:''});
  expect(parseNativeCommand('  /model  gpt-6.1 mini ')).toEqual({name:'model',args:'gpt-6.1 mini'});
  expect(parseNativeCommand('/effort\nhigh')).toEqual({name:'effort',args:'high'});
  for(const message of ['/etc/hosts 봐줘','/Model','/models','model','설정 /model','/','/clear the npm cache','/help me fix it'])expect(parseNativeCommand(message)).toBeNull();
 });
});
