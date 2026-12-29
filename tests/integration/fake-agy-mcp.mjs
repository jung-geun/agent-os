import assert from 'node:assert/strict';
import {appendFile,readFile,stat} from 'node:fs/promises';
import {dirname,join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';

const [command,prompt='',...flags]=process.argv.slice(2),dir=dirname(process.argv[1]);
const write=(row)=>appendFile(join(dir,'agy.jsonl'),JSON.stringify({cwd:process.cwd(),...row})+'\n');
const output=text=>console.log(JSON.stringify(flags.includes('json')?{status:'SUCCESS',response:text}:{event:'result',result:{status:'SUCCESS',response:text,usage:{total_tokens:8}}}));
if(command==='--version'){console.log('1.6.4');process.exit(0);}
if(command==='--help'){console.log('  --mode string  plan, default\n  --sandbox\n  --settings string');process.exit(0);}
if(command==='login'||command==='usage')process.exit(0);
if(command==='models'){console.log('gemini-3.5-flash-lite\ngemini-pro-orchestrator-neon');process.exit(0);}
assert.equal(command,'-p');
assert(!flags.includes('--dangerously-skip-permissions'));
const started=Date.now(),last=prompt.split('[사용자]\n').at(-1)??'';
const configPath=join(process.cwd(),'.agents','mcp_config.json');
const settings=await readFile(configPath,'utf8').then(JSON.parse,error=>{if(error.code!=='ENOENT')throw error;return null;});
const kind=prompt.includes('You write the title')?'title':prompt.includes('agent started by AgentOS Agent')?'child':flags.includes('json')?'planning':'main';
const index=flags.indexOf('--settings'),allow=index<0?null:JSON.parse(flags[index+1]).permissions.allow;
await write({step:'started',kind,attached:!!settings,prompt,allow});
if(last.startsWith('tarsus-legacy-output')&&flags.includes('stream-json')){
 console.error('invalid value "stream-json" for --output-format');process.exit(2);
}
if(index>=0&&last.startsWith('legacy CLI without settings')){
 console.error('Error: unknown flag: --settings');process.exit(1);
}
if(!settings){output(kind==='title'?'테스트 자동 제목':'no endpoint');process.exit(0);}
assert.equal((await stat(configPath)).mode&0o777,0o600);
const {serverUrl,headers,timeoutSeconds}=settings.mcpServers.agentos;
assert.match(serverUrl,/^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
assert(timeoutSeconds>20);
const init={protocolVersion:'2025-11-25',capabilities:{},clientInfo:{name:'fake-agy',version:'1.6.4'}};
let seq=0,session;
const send=(method,params,id=++seq)=>fetch(serverUrl,{method:'POST',headers:{...headers,accept:'application/json, text/event-stream','content-type':'application/json',...(session?{'mcp-session-id':session,'mcp-protocol-version':'2025-11-25'}:{})},
 body:JSON.stringify({jsonrpc:'2.0',method,...id===null?{}:{id},params})});
const read=async response=>{
 const raw=await response.text();
 assert(response.ok,`${response.status} ${raw}`);
 const parsed=JSON.parse(raw);assert(!parsed.error,JSON.stringify(parsed.error));return parsed.result;
};
const discovery=await send('server/discover',{protocolVersion:'2026-07-28'});assert(!discovery.ok);await discovery.text();
const hello=await send('initialize',init);session=hello.headers.get('mcp-session-id');assert(session);assert.equal((await read(hello)).protocolVersion,'2025-11-25');
assert.equal((await send('notifications/initialized',{},null)).status,202);
const {tools}=await read(await send('tools/list',{}));
assert.deepEqual(tools.map(tool=>tool.name).sort(),['ask_user','cancel_agent','list_agents','memory_search','resume_agent','spawn_agent','todo_write','wait_agent']);
assert(tools.every(tool=>tool.inputSchema.type==='object'));
assert(prompt.includes('AgentOS MCP 서버(agentos)'));
assert(!prompt.includes('"inputSchema"'));
await write({step:'ready',session,descriptions:Object.fromEntries(tools.map(tool=>[tool.name,tool.description])),offered:tools.map(tool=>tool.name),readOnly:tools.filter(tool=>tool.annotations?.readOnlyHint===true).map(tool=>tool.name)});
const call=async (name,args)=>{
 const tool=tools.find(tool=>tool.name===name);assert(tool);
 if(tool.annotations?.readOnlyHint!==true&&(!allow?.includes(`mcp(agentos/${name})`)||last.startsWith('deny an AgentOS MCP call'))){
  console.log(JSON.stringify({event:'result',result:{status:'SUCCESS',response:'',denied_actions:[{tool_name:`mcp__agentos__${name}`,
   reason:'a tool required the "mcp" permission that headless mode cannot prompt for'}]}}));
  process.exit(0);
 }
 return read(await send('tools/call',{name,arguments:args,_meta:{progressToken:seq}}));
};
const text=result=>result.content.map(part=>part.text).join('\n');
if(last.startsWith('tarsus-legacy-output')){
 assert(flags.includes('json'));
 const result=await call('list_agents',{});assert.equal(result.isError,false);
 console.log(JSON.stringify({status:'SUCCESS',response:'구버전 응답',num_turns:1,usage:{input_tokens:110,output_tokens:10,thinking_tokens:4,total_tokens:120}},null,2));
}else if(last.startsWith('tarsus-live')){
 const emit=(event,payload)=>console.log(JSON.stringify({event,[event]:payload}));
 const step=(step_index,state,step_type,extra={})=>emit('step_update',{conversation_id:'tarsus-live',step_index,state,step_type,...extra});
 const usage=(input_tokens,cache_read_tokens,output_tokens,thinking_tokens)=>({input_tokens,cache_read_tokens,output_tokens,thinking_tokens,total_tokens:input_tokens+output_tokens});
 const tool=(id,state,name,parameters,extra={})=>step(id,state,'tool',{tool_name:name,tool_info:{name,parameters,...extra},...state==='DONE'?{duration_seconds:0.3}:{}});
 const example='sk_live_'+ 'tarsusFake'.repeat(5);
 emit('init',{model:'gemini-3.5-flash-lite'});
 step(1,'ACTIVE','agent_response',{text_delta:'파일을 보겠습니다.'});
 await delay(400);
 step(1,'DONE','agent_response',{usage:usage(100,60,12,8)});
 console.log('{broken line');
 step(99,'ACTIVE','future_kind',{text_delta:'must not show'});
 tool(2,'ACTIVE','exec',{Command:'echo '+example});
 await write({step:'tarsus-live-held'});
 while(!(await stat(join(dir,'tarsus-live-release')).then(()=>true,()=>false)))await delay(25);
 tool(2,'DONE','exec',{Command:'echo '+example},{output:'found '+example});
 if(last.startsWith('tarsus-live failover')){emit('result',{status:'ERROR',error:'RESOURCE_EXHAUSTED: quota exceeded'});process.exitCode=1;}
 else {
 tool(3,'ACTIVE','mcp__agentos__list_agents',{});await call('list_agents',{});tool(3,'DONE','mcp__agentos__list_agents',{},{output:'excluded'});
 tool(4,'DONE','read_file',{Path:'/tmp/tarsus-example'},{output:'1 lines, 5 bytes'});
 step(5,'ACTIVE','agent_response',{text_delta:'임시 결론'});
 step(5,'DONE','agent_response',{usage:usage(140,80,18,10)});
 await delay(400);
 emit('result',{status:'SUCCESS',response:'확정 답변',num_turns:1,usage:usage(240,140,30,18)});
 process.stdout.write('{partial');
 await write({step:'tarsus-live-ended'});
 }
}else if(last.startsWith('tarsus-agy-polling')){
 const step=(step_index,step_type,extra)=>console.log(JSON.stringify({event:'step_update',step_update:{step_index,state:'DONE',step_type,...extra}}));
 const say=(id,text_delta)=>step(id,'agent_response',{text_delta});
 const tool=(id,name)=>step(id,'tool',{tool_name:`mcp__agentos__${name}`});
 say(1,'I will delegate this task.');tool(2,'spawn_agent');
 const spawn=await call('spawn_agent',{role:'task',task:'cross-provider child task',model:'claude-sonnet-4-5-20250929'});
 assert.equal(spawn.isError,false,text(spawn));
 const runId=/agent ([0-9a-f-]{36})/.exec(text(spawn))?.[1];assert(runId,text(spawn));
 await write({step:'poll-spawn',prompt:text(spawn)});
 for(let i=0;i<5;i++){
  const name=i===1?'list_agents':'wait_agent';
  say(3+i*2,`Checking (${i+1}).`);tool(4+i*2,name);
  const result=await call(name,name==='wait_agent'?{runId,timeoutMs:600000,background:true}:{});
  assert.equal(result.isError,false,text(result));
   await write({step:'poll-result',prompt:text(result)});
  // Deliberately ignore the first handoff; even a stubborn next wait should give it back without another chat post.
  if(i>=2&&text(result).includes('지금 답변을 끝내세요'))break;
 }
 say(20,'I will record the plan.');tool(21,'list_agents');await call('list_agents',{});
 tool(22,'todo_write');
 assert.equal((await call('todo_write',{todos:[{content:'Hand off the work',status:'completed'}]})).isError,false);
 output('I delegated the work.');
}else if(last.startsWith('tarsus-agy-ask')){
 const answer=await call('ask_user',{question:'Which color?',kind:'text'});
 assert.equal(answer.isError,false,text(answer));assert.match(text(answer),/blue/);
 output('answer received in the same CLI reply');
}else if(last.startsWith('tarsus-agy-resume')){
 const runId=await readFile(join(dir,'resume-child'),'utf8');
 const resumed=await call('resume_agent',{runId});assert.equal(resumed.isError,false,text(resumed));
 await write({step:'resumed',prompt:text(resumed)});
 output('I resumed the work.');
}else if(last.startsWith('tarsus-agy-stop-child')){
 const spawn=await call('spawn_agent',{role:'task',task:'cross-provider child task',model:'claude-sonnet-4-5-20250929'});
 const runId=/agent ([0-9a-f-]{36})/.exec(text(spawn))?.[1];assert(runId,text(spawn));
 await appendFile(join(dir,'resume-child'),runId);
 output('This linked child will stop with my reply.');
}else if(last.startsWith('tarsus-late-notice')){
 const step=(step_index,state,step_type,extra={})=>console.log(JSON.stringify({event:'step_update',step_update:{step_index,state,step_type,...extra}}));
 step(1,'DONE','agent_response',{text_delta:'하위 에이전트를 시작하겠습니다.'});
 const spawned=text(await call('spawn_agent',{role:'task',task:'cross-provider child task',model:'claude-sonnet-4-5-20250929'}));
 step(2,'DONE','tool',{tool_name:'mcp__agentos__spawn_agent',tool_info:{name:'mcp__agentos__spawn_agent'}});
 const runId=/agent ([0-9a-f-]{36})/.exec(spawned)?.[1];assert(runId,spawned);
 // The child ends while nobody waits for it, so its notice is queued; then its result is collected.
 for(let i=0;i<80&&!/succeeded/.test(text(await call('list_agents',{})));i++)await delay(100);
 await delay(300);
 assert.match(text(await call('wait_agent',{runId})),/child answer: 43/);
 step(3,'DONE','agent_response',{text_delta:'The child result is ready.'});
 step(4,'DONE','tool',{tool_name:'wait_agent',tool_info:{name:'wait_agent',server:'agentos'}});
 step(5,'DONE','agent_response',{text_delta:'Checking the same result again.'});
 step(6,'DONE','tool',{tool_name:'mcp__agentos__list_agents'});await call('list_agents',{});
 step(7,'DONE','agent_response',{text_delta:'답은 43입니다.'});
 output('하위 에이전트를 시작하겠습니다.\nThe child result is ready.\nChecking the same result again.\n답은 43입니다.');
}else if(last.startsWith('[AgentOS]')&&last.includes('분리 실행한 하위')){
 output('handled child wake');
}else if(last.startsWith('tarsus-ledger')){
 assert.equal((await call('todo_write',{todos:[{content:'agy item',status:'in_progress'}]})).isError,false);
 output('stopped early');
}else if(last.startsWith('[AgentOS] Your todo list still has open items')){
 assert.match(last,/- \[in_progress\] agy item/);
 assert.equal((await call('todo_write',{todos:[]})).isError,false);
 assert.equal((await call('todo_write',{todos:[{content:'agy item',status:'completed'}]})).isError,false);
 output('list finished');
}else if(last.startsWith('inspect earlier MCP history')){
 output('history inspected');
}else if(prompt.includes('[사용자]\nsteer while waiting')){
 output('received steer');
}else if(prompt.includes('[사용자]\nHALT')&&prompt.includes('tarsus-short-steer')){
 await write({step:'short-steer-held'});
 while(!(await stat(join(dir,'short-steer-release')).then(()=>true,()=>false)))await delay(25);
 output('acknowledged HALT');
}else if(prompt.includes('[사용자]\nHALT')&&prompt.includes('tarsus-failed-steer')){
 console.log(JSON.stringify({event:'result',result:{status:'ERROR',error:'RESOURCE_EXHAUSTED: quota exceeded'}}));process.exitCode=1;
}else if(prompt.includes('hold protocol')){
 for(;;){if(await stat(join(dir,'release')).then(()=>true,()=>false))break;await delay(25);}
 output('protocol done');
}else if(prompt.includes('refuse child')){
 const denied=await call('spawn_agent',{role:'task',task:'not allowed to run',engine:'antigravity'});
 assert.equal(denied.isError,true);output('refused: '+text(denied));
}else{
 const retrying=last.includes('timeout then retry'),timingOut=retrying||last.includes('timeout then Claude');
 const marker=join(dir,'first-child');
 const previous=timingOut?await readFile(marker,'utf8').catch(()=>null):null;
 if(previous&&prompt.includes(previous)){output('retry saw child '+previous);process.exit(0);}
 const spawn=await call('spawn_agent',{role:'task',task:prompt.includes('test agy child')?'agy child endpoint check':'cross-provider child task'+(last.includes('make history for later')?' '+ 'x'.repeat(3000):''),
  model:prompt.includes('test agy child')?'gemini-3.5-flash-lite':'claude-sonnet-4-5-20250929'});
 assert.equal(spawn.isError,false,text(spawn));
 const runId=/agent ([0-9a-f-]{36})/.exec(text(spawn))?.[1];assert(runId,text(spawn));
 if(timingOut){
  if(previous){output('retry spawned a duplicate');process.exit(0);}
  await appendFile(marker,runId);await delay(60_000);
 }
 if(last.includes('wait near deadline'))await delay(Math.max(0,4100-(Date.now()-started)));
 const waitStarted=Date.now();
 const result=await call('wait_agent',{runId,timeoutMs:last.startsWith('tarsus-agy-linked')?0:600000});assert.equal(result.isError,false,text(result));
 assert.match(text(result),/source=wait_agent/);
 if(last.includes('ignore deadline in child wait'))await delay(60_000);
 if(last.includes('wait near deadline')||last.startsWith('tarsus-agy-linked-margin')){
  await write({step:'deadline-wait',elapsed:Date.now()-waitStarted,prompt:text(result)});
  await write({step:'deadline-list',prompt:text(await call('list_agents',{}))});
  output(last.startsWith('tarsus-agy-linked-margin')?'reached the CLI margin':'분리 실행 중 · 하위 에이전트');process.exit(0);
 }
 output(last.includes('make history for later')?'recorded earlier work':text(result).includes('child answer: 43')?'Gemini used child answer: 43':text(result).includes('no endpoint')?'child had no endpoint':text(result));
}
