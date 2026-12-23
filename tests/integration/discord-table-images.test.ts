import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {afterAll,afterEach,beforeEach,describe,expect,it} from 'vitest';
import {chromium,type Browser} from 'playwright';
import type {NativeEvent} from '@agent-os/contracts/native-agent';
import {splitTables,type Table} from '@agent-os/contracts/markdown-table';
import {PrivateStore} from '../../apps/control/src/config.ts';
import {DiscordChannelService,replyChunks} from '../../apps/control/src/discord-channel.ts';
import {altTextLimit,sendAnswer,tableAnswer,type AnswerMessage} from '../../apps/control/src/discord-answer.ts';
import {ChromeTableRenderer,imageColumns,imageRows,tableHtml,tableImageLimits,type TableImage,type TableRenderer} from '../../apps/control/src/discord-table-image.ts';
import type {NativeChannelGateway,NativeCompletion} from '../../apps/control/src/native-channel.ts';
import {BOT,CHANNEL,FakeDiscord,GUILD,OWNER,TOKEN} from './fake-discord.ts';

const table='| 항목 | 상태 |\n|---|---|\n| 빌드 | 통과 |\n| [배포](https://a.b/c) | 대기 |';
const answer='앞 글입니다.\n\n'+table+'\n\n가운데 글\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n끝 글';
const tableOf=(text:string)=>splitTables(text).flatMap(segment=>segment.type==='table'?[segment.table]:[])[0]!;
/** Stands in for Chrome: `parts` images per table, and what it was asked to draw. */
class FakeRenderer implements TableRenderer{
 readonly drawn:Table[]=[];
 constructor(readonly parts=1,readonly result?:()=>Promise<(TableImage[]|null)[]|null>){}
 async render(tables:readonly Table[]){
  this.drawn.push(...tables);
  if(this.result)return this.result();
  return tables.map(({rows})=>{
   const parts=Math.min(this.parts,rows.length),size=Math.ceil(rows.length/parts);
   return Array.from({length:parts},(_,part)=>({data:Buffer.from('PNG'),from:part*size,to:Math.min(rows.length,(part+1)*size)}));
  });
 }
}
const same=(value:string)=>value;
const split=(text:string)=>[...replyChunks(text)];

describe('an answer with table images',()=>{
 const sent=async(text:string,renderer:TableRenderer,fail:(message:AnswerMessage)=>boolean|'arrived'=()=>false)=>{
  const out:AnswerMessage[]=[],arrived=new Set<number>();
  await sendAnswer((await tableAnswer(text,renderer,same))!,split,async message=>{
   if(arrived.has(message.slot))return true;
   const failed=!!message.image&&fail(message);
   if(failed!==true)out.push(message);
   if(failed==='arrived')arrived.add(message.slot);
   if(failed)throw new Error('failed');
   return !!message.image;
  });
  return out;
 };
 it('keeps text, image, links and the text after it in order',async()=>{
  const out=await sent(answer,new FakeRenderer());
  expect(out.map(item=>[item.slot,item.content.trim(),item.image?.name])).toEqual([[0,'앞 글입니다.','table-1.png'],[1,'- [배포](<https://a.b/c>)\n\n가운데 글','table-2.png'],[2,'끝 글',undefined]]);
  expect(out[0]!.image!.description).toBe('표\n항목 | 상태\n빌드 | 통과\n배포 | 대기');
 });
 it('splits long text before an image and balances its code blocks',async()=>{
  const out=await sent('```js\n'+'const a=1;\n'.repeat(400)+'```\n\n'+table,new FakeRenderer());
  expect(out.length).toBeGreaterThan(2);
  for(const item of out){expect(item.content.length).toBeLessThanOrEqual(2000);expect((item.content.match(/^```/gm)??[]).length%2).toBe(0);}
  expect(out.findIndex(item=>item.image)).toBe(out.length-2);
 });
 it('sends several images for a long table, with an alt text inside the limit',async()=>{
  const rows=Array.from({length:300},(_,i)=>'| 항목 '+i+' | 설명 '+i+' |').join('\n');
  const out=await sent('| 이름 | 값 |\n|---|---|\n'+rows,new FakeRenderer(3));
  expect(out.map(item=>item.image?.name)).toEqual(['table-1-1.png','table-1-2.png','table-1-3.png']);
  expect(out[1]!.image!.description).toContain('표 (2/3)\n이름 | 값\n항목 100 | 설명 100');
  for(const item of out)expect(item.image!.description.length).toBeLessThanOrEqual(altTextLimit);
 });
 it('sends the rest as text after a failed image and loses nothing',async()=>{
  const out=await sent(answer,new FakeRenderer(2),message=>message.slot===1);
  expect(out.map(item=>[item.slot,!!item.image])).toEqual([[0,true],[1,false],[2,false]]);
  expect(out[1]!.content.trim()).toBe('**[배포](https://a.b/c)**\n- 상태: 대기');
  for(const part of ['가운데 글','a | b','1 | 2','끝 글'])expect(out[2]!.content).toContain(part);
 });
 it('does not repeat rows whose image arrived although its upload seemed to fail',async()=>{
  const out=await sent(answer,new FakeRenderer(2),message=>message.slot===0?'arrived':false);
  expect(out.filter(item=>item.image)).toHaveLength(1);
  const text=out.map(item=>item.content).join('\n');
  expect(text).not.toContain('빌드');expect(text.match(/배포/g)).toHaveLength(1);expect(text).toContain('끝 글');
 });
 it('draws nothing without a table and falls back when nothing was drawn',async()=>{
  const renderer=new FakeRenderer();
  expect(await tableAnswer('a | b 글',renderer,same)).toBeNull();
  expect(await tableAnswer('```python\n'+table+'\n```',renderer,same)).toBeNull();
  expect(renderer.drawn).toEqual([]);
  expect(await tableAnswer(answer,new FakeRenderer(1,async()=>null),same)).toBeNull();
  expect(await tableAnswer(answer,new FakeRenderer(1,async()=>{throw new Error('x');}),same)).toBeNull();
 });
 it('redacts a cell again once its Markdown is gone',async()=>{
  const renderer=new FakeRenderer(),redact=(value:string)=>value.replaceAll('hidden_value','[삭제됨]');
  const parts=await tableAnswer('| 키 |\n|---|\n| hidden\\_value |',renderer,redact);
  expect(renderer.drawn[0]!.rows).toEqual([['[삭제됨]']]);
  expect(JSON.stringify(parts!.map(part=>part.type==='table'&&part.images![0]!.description))).not.toContain('hidden_value');
 });
});

describe('the page a table is drawn from',()=>{
 it('escapes hostile cells and forbids everything but its own style',()=>{
  const html=tableHtml({header:['<script>alert(1)</script>'],align:['right'],rows:[['"><img src=x onerror=alert(1)>'],['</style><iframe src="file:///etc/passwd">&\u202e']]});
  expect(html).not.toMatch(/<script|<img|<iframe|\u202e/);
  expect(html.match(/<\/style>/g)).toHaveLength(1);
  expect(html).toContain('&lt;script&gt;');expect(html).toContain('class="right"');
  expect(html).toContain("default-src 'none'; style-src 'unsafe-inline'");
 });
 it('takes width from the widest columns only',()=>{
  expect(imageColumns([60,2000])).toEqual([60,tableImageLimits.width-60]);
  expect(imageColumns([60,2000,2000])).toEqual([60,310,310]);
  expect(imageColumns([100,100])).toEqual([220,220]);
  expect(imageColumns(Array<number>(10).fill(400)).reduce((a,b)=>a+b,0)).toBeLessThanOrEqual(tableImageLimits.maxWidth);
 });
 it('splits rows by height and gives up on a row that is too high',()=>{
  expect(imageRows(40,[40,40])).toEqual([{from:0,to:2}]);
  expect(imageRows(40,[])).toEqual([{from:0,to:0}]);
  expect(imageRows(100,Array<number>(20).fill(100))).toEqual([{from:0,to:8},{from:8,to:16},{from:16,to:20}]);
  expect(imageRows(100,[50,1200,50])).toEqual([{from:0,to:1},{from:1,to:2},{from:2,to:3}]);
  expect(imageRows(100,[5000])).toBeNull();
 });
});

describe('the renderer when Chrome fails',()=>{
 it('gives up at once without Chrome and does not try again for a while',async()=>{
  let starts=0,clock=0;const problems:string[]=[];
  const renderer=new ChromeTableRenderer({launch:async()=>{starts++;throw new Error('no Chrome');},now:()=>clock,onError:message=>problems.push(message)});
  expect(await renderer.render([tableOf(table)])).toBeNull();
  expect(await renderer.render([tableOf(table)])).toBeNull();
  expect(starts).toBe(1);expect(problems).toHaveLength(1);
  clock=601_000;await renderer.render([tableOf(table)]);expect(starts).toBe(2);
 });
 it('stops at its budget, closes Chrome and lets the next answer go at once',async()=>{
  let closed=0,starts=0;
  const stuck={newContext:()=>new Promise(()=>{}),close:async()=>{closed++;},isConnected:()=>true} as unknown as Browser;
  const renderer=new ChromeTableRenderer({launch:async()=>{starts++;return stuck;},budgetMs:80});
  const at=Date.now();
  expect(await renderer.render([tableOf(table)])).toBeNull();
  expect(Date.now()-at).toBeLessThan(1000);expect(closed).toBe(1);
  expect(await renderer.render([tableOf(table)])).toBeNull();expect(starts).toBe(1);
 });
 it('asks a Chrome whose pages always crash less and less often',async()=>{
  let starts=0,clock=0;
  const crashing={newContext:async()=>{throw new Error('Target crashed');},close:async()=>{},isConnected:()=>true} as unknown as Browser;
  const renderer=new ChromeTableRenderer({launch:async()=>{starts++;return crashing;},now:()=>clock});
  const at=async(ms:number)=>{clock=ms;expect(await renderer.render([tableOf(table)])).toBeNull();return starts;};
  expect(await at(0)).toBe(1);expect(await at(59_000)).toBe(1);expect(await at(61_000)).toBe(2);
  expect(await at(61_000+119_000)).toBe(2);expect(await at(61_000+121_000)).toBe(3);
 });
 it('never starts Chrome for a table past the limits',async()=>{
  let starts=0;
  const renderer=new ChromeTableRenderer({launch:async()=>{starts++;throw new Error('x');}});
  expect(await renderer.render([{header:['a'],align:[null],rows:[['x'.repeat(40_000)]]}])).toBeNull();
  expect(starts).toBe(0);
 });
});

class Agent implements NativeChannelGateway{
 readonly runId=randomUUID();readonly childId=randomUUID();listener?:(event:NativeEvent)=>void;private seq=0;
 private finish!:(value:NativeCompletion)=>void;private readonly done=new Promise<NativeCompletion>(resolve=>{this.finish=resolve;});
 async submitExternal(){return {runId:this.runId,state:'queued' as const,position:0};}
 async watch(_runId:string,listener:(event:NativeEvent)=>void){this.listener=listener;return()=>{this.listener=undefined;};}
 completion(){return this.done;}
 emit(type:NativeEvent['type'],payload:Record<string,unknown>,child=false){this.listener?.({seq:++this.seq,sessionId:this.runId,runId:child?this.childId:this.runId,parentRunId:child?this.runId:null,role:child?'coding':'main',type,payload,at:new Date().toISOString()});}
 end(finalText:string){this.emit('run.finished',{state:'succeeded'});this.finish({state:'succeeded',finalText,errorMessage:null,question:null});}
}

describe('table images in Discord',()=>{
 let discord:FakeDiscord,directory:string,agent:Agent,service:DiscordChannelService,renderer:FakeRenderer,problems:string[];
 const until=async(check:()=>boolean,what:string)=>{for(let attempt=0;attempt<300;attempt++){if(check())return;await new Promise(resolve=>setTimeout(resolve,20));}throw new Error('timed out waiting for '+what);};
 const start=async(tables?:TableRenderer)=>{
  const store=new PrivateStore(directory);await store.initialize();
  // The gateway forwards to the agent of the moment, so a test can start a second run.
  const gateway:NativeChannelGateway={submitExternal:()=>agent.submitExternal(),watch:(runId,listener)=>agent.watch(runId,listener),completion:()=>agent.completion()};
  service=new DiscordChannelService(store,gateway,{apiBase:discord.apiBase,editGapMs:5,threadTitleWaitMs:0,titleWaitMs:0,...tables?{tables}:{},onError:error=>problems.push(error instanceof Error?error.message:String(error))});
  await service.update({enabled:true,token:TOKEN,allowedUserIds:[OWNER],allowedChannels:[{guildId:GUILD,channelId:CHANNEL}]});
  await until(()=>service.status().state==='ready','ready');
 };
 const ask=async()=>{const id=discord.message('<@'+BOT+'> 표로 보여줘',{guild_id:GUILD,mentions:[{id:BOT}]});await until(()=>!!agent.listener,'watching');agent.emit('run.started',{model:'m'});return id;};
 const isStatus=(message:{content:string})=>message.content.includes('답변은 아래');
 /** The answer's messages: everything but the live status, once that says the answer is there. */
 const answered=async()=>{await until(()=>discord.in(CHANNEL).some(isStatus),'the answer');return discord.in(CHANNEL).filter(message=>!isStatus(message));};
 beforeEach(async()=>{discord=new FakeDiscord();await discord.listen();directory=await mkdtemp(join(tmpdir(),'discord-tables-'));agent=new Agent();renderer=new FakeRenderer();problems=[];});
 afterEach(async()=>{await service.close();await discord.close();await rm(directory,{recursive:true,force:true});});

 it('posts one reply in order, the rest silent, with alt text and a nonce on every message',async()=>{
  await start(renderer);const asked=await ask();
  agent.end(answer.replace('빌드',TOKEN));
  const messages=await answered();
  expect(messages.map(message=>message.content.trim())).toEqual(['앞 글입니다.','- [배포](<https://a.b/c>)\n\n가운데 글','끝 글']);
  expect(messages[0]!.body).toMatchObject({message_reference:{message_id:asked},allowed_mentions:{parse:[],replied_user:true},attachments:[{id:0,filename:'table-1.png',description:'표\n항목 | 상태\n[삭제됨] | 통과\n배포 | 대기'}]});
  expect(messages[0]!.body).not.toHaveProperty('flags');
  for(const message of messages.slice(1)){expect(message.body).toMatchObject({flags:4096,allowed_mentions:{parse:[]}});expect(message.body).not.toHaveProperty('message_reference');expect(message.body.allowed_mentions).not.toHaveProperty('replied_user');}
  expect(new Set(messages.map(message=>message.body.nonce)).size).toBe(3);
  for(const message of messages)expect(String(message.body.nonce).length).toBeLessThanOrEqual(25);
  // Redacted before it was drawn.
  expect(JSON.stringify(renderer.drawn)).not.toContain(TOKEN);expect(renderer.drawn[0]!.rows[0]).toEqual(['[삭제됨]','통과']);
  expect(problems).toEqual([]);
 });
 it('sends cards without a renderer',async()=>{
  await start();await ask();agent.end(answer);
  const messages=await answered();
  expect(discord.uploads).toEqual([]);
  expect(messages).toHaveLength(1);expect(messages[0]!.content).toContain('**빌드**\n- 상태: 통과');expect(messages[0]!.content).not.toContain('│');
 });
 it('sends cards when a file is refused, and does not draw for that channel again at once',async()=>{
  discord.files=403;await start(renderer);const asked=await ask();agent.end(answer);
  const messages=await answered(),text=messages.map(message=>message.content).join('\n');
  expect(messages[0]!.body).toMatchObject({message_reference:{message_id:asked}});expect(messages[0]!.body).not.toHaveProperty('attachments');
  expect(text).toContain('앞 글입니다.');expect(text).toContain('**빌드**\n- 상태: 통과');expect(text.trimEnd().endsWith('끝 글')).toBe(true);
  expect(discord.uploads).toHaveLength(1);expect(problems.join()).toContain('파일 첨부');
  const before=renderer.drawn.length;agent=new Agent();
  await ask();agent.end(answer);
  await until(()=>discord.in(CHANNEL).filter(isStatus).length===2,'second answer');
  expect(renderer.drawn).toHaveLength(before);expect(discord.uploads).toHaveLength(1);
 });
 it('posts a table once when its upload arrived but looked failed',async()=>{
  discord.files='lost';await start(renderer);await ask();agent.end(answer);
  const messages=await answered(),text=messages.map(message=>message.content).join('\n');
  expect(messages.filter(message=>message.body.attachments)).toHaveLength(1);
  expect(text).not.toContain('빌드');expect(text.match(/앞 글입니다/g)).toHaveLength(1);expect(text).toContain('끝 글');
 });
 it('draws nothing for live and intermediate messages',async()=>{
  await start(renderer);await ask();
  agent.emit('message.delta',{text:table});
  await until(()=>discord.in(CHANNEL).some(message=>message.content.includes('**빌드**')),'live card');
  agent.emit('message.final',{text:table+'\n\n'+'중간 보고입니다. '.repeat(60),interim:true});
  agent.emit('tool.start',{toolCallId:'t',name:'exec',input:{command:'x'}});
  await until(()=>discord.in(CHANNEL).some(message=>message.content.includes('중간 보고입니다')),'interim');
  agent.end('끝났습니다.');await answered();
  expect(renderer.drawn).toEqual([]);expect(discord.uploads).toEqual([]);
 });
 it("shows the tables of a child's result as images below its status",async()=>{
  await start(renderer);await ask();
  agent.emit('tool.start',{toolCallId:'t1',name:'spawn_agent',input:{role:'coding',task:'표 작성'}});agent.emit('run.started',{model:'m'},true);
  await until(()=>discord.threads.length===1&&discord.in(discord.threads[0]!.id).length===2,'child view');
  agent.emit('message.final',{text:answer},true);agent.emit('run.finished',{state:'succeeded'},true);
  agent.end('끝');
  const thread=discord.threads[0]!.id;
  await until(()=>discord.in(thread).at(-1)!.content.trim()==='끝 글','child result');
  expect(discord.in(thread).filter(message=>message.body.attachments)).toHaveLength(2);
 });
 it('answers /run with images',async()=>{
  await start(renderer);
  discord.command('run',[{name:'message',value:'표'}]);
  await until(()=>discord.callbacks.length===1,'deferred');agent.end(answer);
  await until(()=>discord.webhooks.some(hook=>String(hook.body.content).trim()==='끝 글'),'the answer');
  expect(discord.webhooks.filter(hook=>hook.body.attachments).map(hook=>[hook.method,hook.original,String(hook.body.content).trim()])).toEqual([['PATCH',true,'앞 글입니다.'],['PATCH',false,'- [배포](<https://a.b/c>)\n\n가운데 글']]);
 });
 it('answers /run with cards in the same message when files are refused',async()=>{
  discord.files=403;await start(renderer);
  discord.command('run',[{name:'message',value:'표'}]);
  await until(()=>discord.callbacks.length===1,'deferred');agent.end(answer);
  await until(()=>discord.webhooks.some(hook=>String(hook.body.content).includes('끝 글')),'the answer');
  expect(discord.webhooks[0]).toMatchObject({method:'PATCH',original:true,body:{attachments:[]}});
  expect(discord.webhooks[0]!.body.content).toContain('**빌드**\n- 상태: 통과');
 });
});

// Chrome itself, as the product starts it; only the test server's bundled Chromium runs without its sandbox.
const launch=(timeout:number)=>chromium.launch({channel:'chrome',headless:true,chromiumSandbox:true,timeout}).catch(error=>{if(process.env.UI_AUDIT_CHROMIUM==='1')return chromium.launch({headless:true,timeout});throw error;});
const chrome=await launch(30_000).then(browser=>browser,()=>null);
afterAll(async()=>{await chrome?.close();});
const png=(data:Buffer)=>({signature:data.subarray(1,4).toString(),width:data.readUInt32BE(16),height:data.readUInt32BE(20)});

describe.skipIf(!chrome)('drawing with Chrome',()=>{
 const renderer=new ChromeTableRenderer({launch,budgetMs:60_000});
 it('draws Hangul, emoji and long cells at twice the size, inside the limits',async()=>{
  const sample=tableOf('| 검사 | 결과 | 걸린 시간 | 설명 |\n|---|:-:|--:|---|\n| 타입 검사 | ✅ 통과 | 41초 | 오류 없음 |\n| 통합 테스트 | ❌ 1개 실패 | 1,234초 | 자동화 저장 도구의 입력 형식 길이가 바뀌어 한 검사가 실패했습니다. 고친 뒤 다시 확인하기 전입니다. |\n| Build (vite) | ⏳ 진행 중 | 7초 | https://example.com/a/very/long/path/'+'segment'.repeat(12)+' |\n| 배포 | 🚀 대기 | - | Waiting for the owner to approve the release |');
  const [images]=(await renderer.render([sample]))!;
  expect(images).toHaveLength(1);expect(images![0]).toMatchObject({from:0,to:4});
  const {signature,width,height}=png(images![0]!.data);
  expect(signature).toBe('PNG');expect(Math.abs(width-tableImageLimits.width*2)).toBeLessThanOrEqual(8);
  // Long cells wrapped: higher than five plain lines.
  expect(height).toBeGreaterThan(2*42*6);expect(height).toBeLessThanOrEqual(tableImageLimits.height*2);
  if(process.env.TABLE_SAMPLE)await writeFile(process.env.TABLE_SAMPLE,images![0]!.data);
 },90_000);
 it('splits a very long table and leaves an oversized one to the cards',async()=>{
  const long:Table={header:['번호','내용'],align:['right',null],rows:Array.from({length:60},(_,i)=>[String(i),'행 '+i])};
  const huge:Table={header:['a'],align:[null],rows:[['가 '.repeat(9000)]]};
  const [first,second]=(await renderer.render([long,huge]))!;
  expect(first!.length).toBeGreaterThan(1);expect(second).toBeNull();
  expect(first!.flatMap(image=>Array.from({length:image.to-image.from},(_,i)=>image.from+i))).toEqual(long.rows.map((_,i)=>i));
  for(const image of first!)expect(png(image.data).height).toBeLessThanOrEqual(tableImageLimits.height*2+4);
 },90_000);
 it('runs no script and loads nothing for hostile cells',async()=>{
  let hits=0;const server=createServer((_request,response)=>{hits++;response.end();});
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  const url='http://127.0.0.1:'+(server.address() as {port:number}).port;
  const cell=`</td></table><script>fetch('${url}')</script><img src="${url}/x.png" onerror="document.body.innerHTML=''"><iframe src="file:///etc/passwd"></iframe><style>@import '${url}/a.css';</style>`;
  const [images]=(await renderer.render([{header:[cell],align:[null],rows:[[cell]]}]))!;
  await new Promise<void>(resolve=>server.close(()=>resolve()));
  expect(images).toHaveLength(1);expect(hits).toBe(0);
 },90_000);
});
