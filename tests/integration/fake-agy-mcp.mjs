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
await write({step:'ready',session,offered:tools.map(tool=>tool.name),readOnly:tools.filter(tool=>tool.annotations?.readOnlyHint===true).map(tool=>tool.name)});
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
if(last.startsWith('[AgentOS]')&&last.includes('분리 실행한 하위')){
 output('handled child wake');
}else if(last.startsWith('inspect earlier MCP history')){
 output('history inspected');
}else if(prompt.includes('[사용자]\nsteer while waiting')){
 output('received steer');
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
 const result=await call('wait_agent',{runId,timeoutMs:600000});assert.equal(result.isError,false,text(result));
 assert.match(text(result),/source=wait_agent/);
 if(last.includes('ignore deadline in child wait'))await delay(60_000);
 if(last.includes('wait near deadline')){
  await write({step:'deadline-wait',elapsed:Date.now()-waitStarted,prompt:text(result)});
  await write({step:'deadline-list',prompt:text(await call('list_agents',{}))});
  output('분리 실행 중 · 하위 에이전트');process.exit(0);
 }
 output(last.includes('make history for later')?'recorded earlier work':text(result).includes('child answer: 43')?'Gemini used child answer: 43':text(result).includes('no endpoint')?'child had no endpoint':text(result));
}
