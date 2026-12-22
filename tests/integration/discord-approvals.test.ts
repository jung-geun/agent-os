import {randomUUID} from 'node:crypto';
import {chmod,mkdir,mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname,join} from 'node:path';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import type {UpgradeProposal} from '@agent-os/contracts/upgrade';
import {UpgradeService,readProposal,upgradeDirectory,writeProposal} from '../../apps/control/src/upgrade.ts';
import {DiscordChannelService} from '../../apps/control/src/discord-channel.ts';
import {DiscordApprovals,approvalMessage,detailsMessage,discordClip,discordText,embedLimit,stepsSummary,type DiscordApprovalOptions} from '../../apps/control/src/discord-approvals.ts';
import {PrivateStore} from '../../apps/control/src/config.ts';
import type {NativeChannelGateway} from '../../apps/control/src/native-channel.ts';
import {CHANNEL,FakeDiscord,OWNER,TOKEN} from './fake-discord.ts';

const write=async(root:string,path:string,text:string)=>{await mkdir(dirname(join(root,path)),{recursive:true});await writeFile(join(root,path),text);};
/** The bot opens this DM channel with the owner (see FakeDiscord). */
const DM='77'+OWNER;
const STRANGER='555555555';
/** The bot's conversations are not under test here: nothing is ever submitted to the agent. */
const gateway:NativeChannelGateway={submitExternal:async()=>{throw new Error('not used');},completion:async()=>({state:'succeeded',finalText:null,errorMessage:null,question:null})};
type Embed={title:string;description:string;fields:{name:string;value:string}[]};
type Button={type:number;style:number;label:string;custom_id?:string;url?:string};

// A real UpgradeService over real directories; the runner is not started, its results are written to the proposal as it would.
describe('Discord approval requests for AgentOS upgrades',()=>{
 let base:string,live:string,privateDir:string,workspace:string,upgrade:UpgradeService,spawned:string[][],time:number,discord:FakeDiscord,service:DiscordChannelService,approvals:DiscordApprovals,store:PrivateStore;
 beforeEach(async()=>{
  base=await mkdtemp(join(tmpdir(),'aos-discord-approvals-'));live=join(base,'live');privateDir=join(base,'private');workspace=join(base,'workspace');spawned=[];time=Date.now();
  await mkdir(privateDir,{recursive:true});await mkdir(workspace,{recursive:true});
  await write(live,'apps/control/src/a.ts','export const a=1;\n');
  await write(live,'packages/db/migrations/0001_init.sql','CREATE TABLE one(id int);\n');
  await write(live,'package.json','{"name":"agent-os"}\n');
  await write(live,'tsconfig.json','{}\n');
  await chmod(live,0o755);
  upgrade=new UpgradeService({liveRoot:live,privateDir,workspaceRoot:workspace,now:()=>time,spawnRunner:args=>{spawned.push(args);}});
  discord=new FakeDiscord();await discord.listen();
  store=new PrivateStore(join(base,'control-private'));await store.initialize();
  service=new DiscordChannelService(store,gateway,{apiBase:discord.apiBase,editGapMs:5});
 },30000);
 afterEach(async()=>{await approvals?.close();await service?.close();await discord.close();await rm(base,{recursive:true,force:true,maxRetries:3,retryDelay:50});},30000);

 const until=async(check:()=>boolean|Promise<boolean>,what:string,limit=300)=>{for(let attempt=0;attempt<limit;attempt++){if(await check())return;await new Promise(resolve=>setTimeout(resolve,20));}throw new Error('timed out waiting for '+what);};
 const connect=async(options:DiscordApprovalOptions={})=>{
  approvals=new DiscordApprovals(store,upgrade,{graceMs:0,intervalMs:30,...options});
  service.connectApprovals(approvals);approvals.start();
  await service.update({enabled:true,token:TOKEN,allowedUserIds:[OWNER]});
  await until(()=>service.status().state==='ready','ready');
 };
 const propose=async(summary='채팅 입력창 개선\n\n입력창이 여러 줄을 받도록 바꿉니다.',edit=async(path:string)=>{await write(path,'apps/control/src/a.ts','export const a=2;\n');})=>{
  const path=(await upgrade.agentAction({action:'prepare'}) as {path:string}).path;
  await edit(path);
  return await upgrade.agentAction({action:'propose',summary}) as UpgradeProposal;
 };
 /** The approval message posted for a proposal: its id, channel and body. */
 const posted=async(proposal:UpgradeProposal)=>{
  const find=()=>[...discord.messages.entries()].find(([,message])=>JSON.stringify(message.body.components??[]).includes(proposal.id)||JSON.stringify(message.body.embeds??[]).includes(proposal.id.slice(0,8)));
  await until(()=>!!find(),'approval message');
  const [id,message]=find()!;
  return {id,channel:message.channel,message,embed:(message.body.embeds as Embed[])[0]!,buttons:(message.body.components as {components:Button[]}[])[0]?.components??[]};
 };
 const lastEdit=(id:string)=>discord.edits.filter(edit=>edit.message===id).at(-1);
 const editedTo=(id:string,text:string)=>until(()=>discord.messages.get(id)?.content.includes(text)===true,'edit to '+text);
 const callback=async(interaction:string)=>{await until(()=>discord.callbacks.some(item=>item.id===interaction),'callback');return discord.callbacks.find(item=>item.id===interaction)!.body;};
 const modal=(message:string,customId:string,values:Record<string,string>,user=OWNER,channel=DM)=>discord.interact(5,message,{custom_id:customId,components:Object.entries(values).map(([id,value])=>({type:1,components:[{type:4,custom_id:id,value}]}))},user,channel);
 const state=async(id:string)=>(await upgrade.list()).find(item=>item.id===id)?.state;

 it('posts a pending proposal to the owner DM as an embed with approve, reject and details buttons',async()=>{
  await connect();
  const proposal=await propose();
  const {channel,message,embed,buttons}=await posted(proposal);
  expect(channel).toBe(DM);
  expect(message.content).toContain('AgentOS 업그레이드 승인 요청');
  expect(embed.title).toBe('채팅 입력창 개선');
  expect(embed.description).toContain('입력창이 여러 줄을 받도록 바꿉니다.');
  expect(embed.fields).toEqual(expect.arrayContaining([{name:'변경',value:'파일 1개 · +1 −1',inline:true},{name:'만료',value:'<t:'+Math.floor(Date.parse(proposal.expiresAt)/1000)+':R>',inline:true}]));
  expect(buttons.map(button=>[button.label,button.style])).toEqual([['✅ 승인',3],['❌ 거절',4],['📄 자세히',2]]);
  // Posted once, however often the proposals are read again.
  await new Promise(resolve=>setTimeout(resolve,150));
  expect([...discord.messages.values()].filter(item=>JSON.stringify(item.body).includes(proposal.id)).length).toBe(1);
 });

 it('posts in the Discord conversation whose run proposed it, and links details to the web UI when it has a public address',async()=>{
  await connect({graceMs:60_000,sessionChannel:async id=>id==='discord-session'?CHANNEL:null,publicUrl:'https://agentos.example.com/'});
  const proposal=await propose();
  approvals.proposed(proposal,{sessionId:'discord-session'});
  const {channel,buttons}=await posted(proposal);
  expect(channel).toBe(CHANNEL);
  expect(buttons[2]).toMatchObject({style:5,label:'📄 자세히',url:'https://agentos.example.com/'});
  expect(discord.in(DM).some(item=>JSON.stringify(item.body).includes(proposal.id))).toBe(false);
 });

 it('approves through a form that needs the confirm code, refuses a wrong code, acts once on a double press and follows the run to its result',async()=>{
  await connect();
  const proposal=await propose();
  const {id,buttons}=await posted(proposal);
  // The details are shown only to the clicker when there is no web address.
  const details=await callback(discord.interact(3,id,{custom_id:buttons[2]!.custom_id!,component_type:2},OWNER,DM));
  expect(details).toMatchObject({type:4,data:{flags:64}});
  expect(JSON.stringify(details.data)).toContain('apps/control/src/a.ts');
  const opened=await callback(discord.interact(3,id,{custom_id:buttons[0]!.custom_id!,component_type:2},OWNER,DM));
  expect(opened.type).toBe(9);
  const form=opened.data as {custom_id:string;components:{components:{custom_id:string;label:string}[]}[]};
  const code=proposal.confirm.slice(0,6);
  expect(form.components[0]!.components[0]!.label).toContain(code);
  // A wrong code approves nothing.
  const wrong=await callback(modal(id,form.custom_id,{code:'000000'}));
  expect(wrong).toMatchObject({type:4,data:{flags:64,content:expect.stringContaining('확인 코드가 다릅니다')}});
  expect(spawned).toEqual([]);
  expect(await state(proposal.id)).toBe('pending');
  // Two submits at once: one approval, one runner.
  const first=modal(id,form.custom_id,{code:code.toUpperCase()}),second=modal(id,form.custom_id,{code});
  await callback(first);await callback(second);
  await editedTo(id,'✅ 승인됨 · 적용 중…');
  expect(spawned).toEqual([['run',proposal.id]]);
  expect(await state(proposal.id)).toBe('approved');
  expect([discord.callbacks.find(item=>item.id===first)!.body.type,discord.callbacks.find(item=>item.id===second)!.body.type].sort()).toEqual([4,6]);
  expect(lastEdit(id)!.body.components).toEqual([]);
  // A later press is told it is already decided.
  expect(await callback(discord.interact(3,id,{custom_id:buttons[0]!.custom_id!,component_type:2},OWNER,DM))).toMatchObject({type:4,data:{flags:64,content:expect.stringContaining('이미 처리된 요청')}});
  // The runner finishes: the message shows the result and how long each step took.
  const dir=upgradeDirectory(privateDir,proposal.id),approved=await readProposal(dir),at=Date.parse(approved.decidedAt!);
  const step=(name:UpgradeProposal['steps'][number]['name'],seconds:number)=>({name,state:'ok' as const,detail:'',at:new Date(at+seconds*1000).toISOString()});
  await writeProposal(dir,{...approved,state:'succeeded',steps:[step('recheck',1),step('backup',3),step('apply',3.5),step('health',10)],result:{message:'새 버전으로 바꿨습니다.',backup:'/backups/x'}});
  await editedTo(id,'🎉 적용 완료');
  const fields=(lastEdit(id)!.body.embeds as Embed[])[0]!.fields;
  expect(fields.find(field=>field.name==='진행')!.value).toBe('✅ 소스 확인 · 1.0초\n✅ 백업 · 2.0초\n✅ 파일 적용 · 0.5초\n✅ 정상 확인 · 6.5초\n합계 10.0초');
  expect(fields.find(field=>field.name==='결과')!.value).toBe('새 버전으로 바꿨습니다.');
  expect(fields.find(field=>field.name==='승인한 사람')!.value).toBe('<@'+OWNER+'>');
 });

 it('asks for explicit acceptance of database migrations in the form',async()=>{
  await connect();
  const proposal=await propose('마이그레이션 추가',async path=>{await write(path,'apps/control/src/a.ts','export const a=2;\n');await write(path,'packages/db/migrations/0002_two.sql','CREATE TABLE two(id int);\n');});
  const {id,buttons,embed}=await posted(proposal);
  // Escaped so that two file names do not italicise what lies between their underscores; Discord shows 0002_two.sql.
  expect(embed.fields.find(field=>field.name==='DB 마이그레이션')!.value).toContain('0002\\_two.sql');
  const form=(await callback(discord.interact(3,id,{custom_id:buttons[0]!.custom_id!,component_type:2},OWNER,DM))).data as {custom_id:string;components:unknown[]};
  expect(form.components).toHaveLength(2);
  const code=proposal.confirm.slice(0,6);
  expect(await callback(modal(id,form.custom_id,{code,migrations:'네'}))).toMatchObject({type:4,data:{content:expect.stringContaining('동의')}});
  expect(spawned).toEqual([]);
  await callback(modal(id,form.custom_id,{code,migrations:'동의'}));
  await editedTo(id,'✅ 승인됨');
  expect(spawned).toEqual([['run',proposal.id]]);
 });

 it('refuses anyone who is not an allowed user',async()=>{
  await connect();
  const proposal=await propose();
  const {id,buttons}=await posted(proposal);
  for(const button of buttons.slice(0,2))expect(await callback(discord.interact(3,id,{custom_id:button.custom_id!,component_type:2},STRANGER,DM))).toMatchObject({type:4,data:{flags:64,content:expect.stringContaining('허용된 소유자만')}});
  expect(await callback(modal(id,'apv:'+proposal.id+':am',{code:proposal.confirm.slice(0,6)},STRANGER))).toMatchObject({type:4,data:{flags:64}});
  expect(spawned).toEqual([]);
  expect(await state(proposal.id)).toBe('pending');
 });

 it('rejects with an optional reason',async()=>{
  await connect();
  const proposal=await propose();
  const {id,buttons}=await posted(proposal);
  const form=(await callback(discord.interact(3,id,{custom_id:buttons[1]!.custom_id!,component_type:2},OWNER,DM))).data as {custom_id:string};
  expect((await callback(discord.interact(3,id,{custom_id:buttons[1]!.custom_id!,component_type:2},OWNER,DM))).type).toBe(9);
  expect(await callback(modal(id,form.custom_id,{reason:'지금은 필요 없어요'}))).toEqual({type:6});
  await editedTo(id,'❌ 거절됨');
  expect(await state(proposal.id)).toBe('rejected');
  expect(lastEdit(id)!.body.components).toEqual([]);
  expect(JSON.stringify(lastEdit(id)!.body.embeds)).toContain('지금은 필요 없어요');
  expect(spawned).toEqual([]);
 });

 it('updates the message when the proposal is decided in the web window, superseded or expires, also after a restart',async()=>{
  await connect();
  const first=await propose('첫 제안');
  const one=await posted(first);
  // A newer proposal replaces the one nobody decided on.
  await write(join(workspace,'agentos-next'),'apps/control/src/a.ts','export const a=3;\n');
  const second=await upgrade.agentAction({action:'propose',summary:'둘째 제안'}) as UpgradeProposal;
  await editedTo(one.id,'↪️ 새 제안으로 대체됨');
  const two=await posted(second);
  // Control restarts: the new instance still knows which message shows the proposal.
  await approvals.close();
  expect(JSON.parse(await readFile(join(base,'control-private','native-discord-approvals.json'),'utf8')).items[second.id].messages).toEqual([{channelId:DM,messageId:two.id}]);
  approvals=new DiscordApprovals(store,upgrade,{graceMs:0,intervalMs:30});service.connectApprovals(approvals);approvals.start();
  await upgrade.approve(second.id,{confirm:second.confirm});
  await editedTo(two.id,'✅ 웹에서 승인됨 · 적용 중…');
  expect(lastEdit(two.id)!.body.components).toEqual([]);
  // The runner reports a failure; then a new proposal nobody decides on expires a day later.
  const fourthPath=join(workspace,'agentos-next');
  await writeProposal(upgradeDirectory(privateDir,second.id),{...await readProposal(upgradeDirectory(privateDir,second.id)),state:'failed',result:{message:'타입 검사 실패',backup:null}});
  await editedTo(two.id,'❌ 적용 실패');
  await write(fourthPath,'apps/control/src/a.ts','export const a=5;\n');
  const fourth=await upgrade.agentAction({action:'propose',summary:'넷째 제안'}) as UpgradeProposal;
  const four=await posted(fourth);
  time+=25*60*60*1000;
  await editedTo(four.id,'⌛ 만료');
  expect(lastEdit(four.id)!.body.components).toEqual([]);
  expect(await callback(discord.interact(3,four.id,{custom_id:'apv:'+fourth.id+':a',component_type:2},OWNER,DM))).toMatchObject({type:4,data:{content:expect.stringContaining('이미 처리된 요청')}});
 });

 it('follows the drain step and every later step in the message, also across the restart, to the result',async()=>{
  await connect();
  const proposal=await propose();
  const {id,buttons}=await posted(proposal);
  // Control tidies the agent's work before the runner starts: the proposal stays 'approved' with a running drain step meanwhile.
  let finishDrain!:(text:string)=>void;
  upgrade.restartHooks={drain:async(_info,progress)=>{progress('실행 중인 작업 1개 정리 중…');return new Promise<string>(resolve=>{finishDrain=resolve;});}};
  const form=(await callback(discord.interact(3,id,{custom_id:buttons[0]!.custom_id!,component_type:2},OWNER,DM))).data as {custom_id:string};
  await callback(modal(id,form.custom_id,{code:proposal.confirm.slice(0,6)}));
  const progressOf=(edit:{body:Record<string,unknown>}|undefined)=>(edit?.body.embeds as Embed[]|undefined)?.[0]?.fields.find(field=>field.name==='진행')?.value??'';
  const shows=(text:string)=>until(()=>progressOf(lastEdit(id)).includes(text),'progress '+text);
  await shows('⏳ 실행 중인 작업 정리 — 실행 중인 작업 1개 정리 중…');
  expect(lastEdit(id)!.body.content).toBe('✅ 승인됨 · 적용 중…');
  expect(spawned).toEqual([]);
  finishDrain('작업 1개 저장됨');
  await shows('✅ 실행 중인 작업 정리');
  expect(progressOf(lastEdit(id))).toMatch(/^✅ 실행 중인 작업 정리 · [\d.]+초 — 작업 1개 저장됨$/);
  await until(()=>spawned.length===1,'runner');
  // The runner's steps, as it writes them to the proposal.
  const dir=upgradeDirectory(privateDir,proposal.id),at=(seconds:number)=>new Date(Date.now()+seconds*1000).toISOString();
  const write=async(change:(item:UpgradeProposal)=>UpgradeProposal)=>writeProposal(dir,change(await readProposal(dir)));
  await write(item=>({...item,state:'running',steps:[...item.steps,{name:'recheck',state:'ok',detail:'',at:at(1)},{name:'backup',state:'running',detail:'',at:at(1)}]}));
  await shows('⏳ 백업');
  expect(progressOf(lastEdit(id)).split('\n')).toHaveLength(3);
  // Control stops for the restart; the new Control continues with the same message.
  await approvals.close();
  await write(item=>({...item,state:'succeeded',steps:[...item.steps.filter(entry=>entry.state!=='running'),...(['backup','stop','apply','verify','build','start','health'] as const).map((name,index)=>({name,state:'ok' as const,detail:'',at:at(2+index)}))],result:{message:'새 버전으로 바꾸고 다시 시작해 정상임을 확인했습니다.',backup:null}}));
  approvals=new DiscordApprovals(store,upgrade,{graceMs:0,intervalMs:30});service.connectApprovals(approvals);approvals.start();
  await editedTo(id,'🎉 적용 완료');
  const lines=progressOf(lastEdit(id)).split('\n');
  expect(lines.map(line=>line.split(' · ')[0]!.split(' — ')[0])).toEqual(['✅ 실행 중인 작업 정리','✅ 소스 확인','✅ 백업','✅ AgentOS 중지','✅ 파일 적용','✅ 타입 검사','✅ 웹 빌드','✅ 다시 시작','✅ 정상 확인','합계 '+lines.at(-1)!.slice(3)]);
  expect((lastEdit(id)!.body.embeds as Embed[])[0]!.fields.find(field=>field.name==='결과')!.value).toBe('새 버전으로 바꾸고 다시 시작해 정상임을 확인했습니다.');
 });

 it('marks a web-rejected proposal and answers unknown buttons as no longer valid',async()=>{
  await connect();
  const proposal=await propose();
  const {id}=await posted(proposal);
  await upgrade.reject(proposal.id);
  await editedTo(id,'❌ 웹에서 거절됨');
  for(const custom_id of ['apv:'+randomUUID()+':a','apv:nonsense','someone-elses:button'])
   expect(await callback(discord.interact(3,id,{custom_id,component_type:2},OWNER,DM))).toMatchObject({type:4,data:{flags:64,content:'이 요청은 더 이상 유효하지 않습니다.'}});
 });
});

// Upgrade 7a072782's summary mentioned "```", "```markdown", "```table" and "```csv/tsv"; Discord showed code boxes holding "·".
describe('what the approval message shows of text it did not write',()=>{
 const base=(extra:Partial<UpgradeProposal>={}):UpgradeProposal=>({id:randomUUID(),proposer:'agent',summary:'x',createdAt:'2026-12-10T11:20:00.000Z',expiresAt:'2026-12-11T11:20:00.000Z',decidedAt:'2026-12-10T11:30:32.000Z',files:[{path:'apps/web/src/chat`x.ts',op:'modify',before_sha256:null,after_sha256:null,after_bytes:1,mode:420,lines_added:1,lines_removed:1}],totalBytes:1,migrations:[],manifestHash:'a'.repeat(64),confirm:'abcdefabcdef',state:'pending',steps:[],result:null,...extra});
 /** What Discord displays for escaped text: a backslash before punctuation is hidden. */
 const displayed=(text:string)=>text.replace(/\\([^\p{L}\p{N}\s])/gu,'$1');
 /** A backtick Discord would read as code: one that is not escaped by an odd number of backslashes. */
 const live=(text:string)=>/(^|[^\\])(\\\\)*`/.test(text);
 it('escapes code fences, inline code, spoilers and snake_case underscores and still reads as written',()=>{
  const summary='## 채팅 출력 개선\n\n- 코드 블록 ```·```markdown·```table·```csv/tsv 를 표로 보여 줍니다\n- `upgrade_progress.tsx` 와 discord_approvals 수정\n- **굵게**, 경로 C:\\agent, 스포일러 ||아님||\n- 문서: https://example.com/docs/some_page_v2 와 [링크](https://example.com/a_b)';
  const message=approvalMessage(base({summary}),{decided:null});
  const description=message.embeds[0]!.description;
  expect(live(description)).toBe(false);
  expect(description).toContain('\\`\\`\\`markdown');
  expect(description).toContain('upgrade\\_progress.tsx');expect(description).toContain('discord\\_approvals');
  expect(description).toContain('\\|\\|아님\\|\\|');
  // Headings, lists, bold and links keep working; a web address is not touched.
  expect(description).toContain('## 채팅 출력 개선');expect(description).toContain('**굵게**');
  expect(description).toContain('https://example.com/docs/some_page_v2');expect(description).toContain('[링크](https://example.com/a_b)');
  expect(displayed(description)).toBe(summary);
  expect(discordText('C:\\agent')).toBe('C:\\\\agent');
  // The title (first line) and the details are escaped the same way; a path is shown as code without a backtick in it.
  expect(approvalMessage(base({summary:'```table 지원'}),{decided:null}).embeds[0]!.title).toBe('\\`\\`\\`table 지원');
  const details=detailsMessage(base({summary})).data.embeds[0]!.description;
  expect(details).toContain('\\`\\`\\`csv/tsv');expect(details).toContain('`apps/web/src/chatˋx.ts`');
 });
 it('escapes a failed step and the result too, and shows the drain note while it runs',()=>{
  const steps=[{name:'drain' as const,state:'ok' as const,detail:'작업 1개 저장됨',at:'2026-12-10T11:31:33.000Z'},{name:'recheck' as const,state:'ok' as const,detail:'',at:'2026-12-10T11:31:34.000Z'},{name:'verify' as const,state:'failed' as const,detail:'src/a.ts: `x` is not assignable',at:'2026-12-10T11:32:00.000Z'},{name:'rollback' as const,state:'running' as const,detail:'되돌리는 중',at:'2026-12-10T11:32:00.000Z'}];
  const text=stepsSummary(base({state:'running',steps}));
  expect(text.split('\n')).toEqual(['✅ 실행 중인 작업 정리 · 1분 1초 — 작업 1개 저장됨','✅ 소스 확인 · 1.0초','❌ 타입 검사 · 26.0초 — src/a.ts: \\`x\\` is not assignable','⏳ 이전 버전 복구 — 되돌리는 중']);
  const message=approvalMessage(base({state:'rolled_back',steps,result:{message:'타입 검사 실패: `x`',backup:null}}),{decided:null});
  expect(message.embeds[0]!.fields.find(field=>field.name==='결과')!.value).toBe('타입 검사 실패: \\`x\\`');
  expect(stepsSummary(base({state:'approved',steps:[{name:'drain',state:'running',detail:'실행 중인 작업 1개 정리 중…',at:'2026-12-10T11:30:40.000Z'}]}))).toBe('⏳ 실행 중인 작업 정리 — 실행 중인 작업 1개 정리 중…');
 });
 it('keeps the embed within Discord limits however long and backtick-heavy the texts are',()=>{
  const heavy='```'.repeat(1400),long='`a`'.repeat(700);
  const steps=(['drain','recheck','backup','stop','apply','verify','build','start','health','rollback'] as const).map((name,index)=>({name,state:index===9?'failed' as const:'ok' as const,detail:long,at:new Date(Date.parse('2026-12-10T11:30:32.000Z')+index*1000).toISOString()}));
  const message=approvalMessage(base({summary:heavy,state:'uncertain',steps,migrations:Array.from({length:40},(_,index)=>'00'+index+'_'+'x'.repeat(30)+'.sql'),result:{message:long,backup:null}}),{decided:{action:'approve',user:OWNER,reason:long.slice(0,500)}});
  const embed=message.embeds[0]!;
  const length=embed.title.length+embed.description.length+embed.fields.reduce((sum,field)=>sum+field.name.length+field.value.length,0)+embed.footer.text.length;
  expect(length).toBeLessThanOrEqual(embedLimit);
  expect(embed.description.length).toBeGreaterThan(100);expect(embed.description.endsWith('…')).toBe(true);
  for(const field of embed.fields)expect(field.value.length).toBeLessThanOrEqual(1024);
  for(const text of [embed.description,...embed.fields.map(field=>field.value)])expect(live(text)).toBe(false);
  // The newest step (the failed rollback) is still there when the notes do not fit.
  expect(embed.fields.find(field=>field.name==='진행')!.value).toContain('❌ 이전 버전 복구');
 });
 it('never leaves half an escape at the end of a cut',()=>{
  for(let max=5;max<40;max++)for(const text of ['ab`cd`ef`gh`ij`kl`mn`op`qr`st`uv`wx`yz','\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\'+'`'.repeat(30)]){
   const cut=discordClip(text,max);
   expect(cut.length).toBeLessThanOrEqual(max);
   expect(/(\\+)…$/.exec(cut)?.[1]?.length??0).toSatisfy((count:number)=>count%2===0);
  }
 });
});

