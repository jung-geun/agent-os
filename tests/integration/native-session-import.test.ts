import {createHash} from 'node:crypto';
import {mkdir,mkdtemp,readFile,rm,writeFile,copyFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import {AppError} from '@agent-os/contracts';
import {NativeAgentService} from '../../apps/control/src/native-agent.ts';
import {parseClaudeCode,parseCodex,parseSessionFile,findSessionFiles} from '../../apps/control/src/native-session-import.ts';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';
import {connectionId,nativeSpec,scriptedModel,userTexts} from './native-model.ts';

/*
 * Import of Claude Code and Codex session files (native-session-import.ts, native-session-admin.ts). The fixtures follow the JSONL
 * layouts of both tools (checked against real files from this Mac for the shapes, not copied): see the parser header for the format.
 */
const fixtures=join(import.meta.dirname,'..','fixtures','session-import');
const sha=async(path:string)=>createHash('sha256').update(await readFile(path)).digest('hex');

describe('session file parsers',()=>{
 it('reads a Claude Code session: typed prompts, text, tool calls with results; skips sidechains, injected reminders, hooks and bad lines',async()=>{
  const parsed=parseClaudeCode(await readFile(join(fixtures,'claude-code.jsonl'),'utf8'))!;
  expect(parsed).toMatchObject({source:'claude-code',sourceId:'11111111-aaaa-4bbb-8ccc-000000000001',cwd:'/work/demo',skippedLines:1});
  expect(parsed.turns.map(turn=>turn.prompt)).toEqual(['README에 설치 방법을 추가해줘','고마워, 이제 테스트도 돌려줘']);
  expect(parsed.turns[0]!.texts).toEqual(['README를 먼저 읽겠습니다.','설치 방법 섹션을 추가했습니다.']);
  expect(parsed.turns[0]!.tools).toEqual([
   {name:'Read',detail:'/work/demo/README.md',summary:'# Demo A tiny project.',isError:false},
   {name:'Edit',detail:'/work/demo/README.md',summary:'Error: file changed',isError:true},
  ]);
  expect(JSON.stringify(parsed)).not.toContain('sub-agent chatter');
  expect(JSON.stringify(parsed)).not.toContain('injected');
  expect(parsed.title).toBe('README에 설치 방법을 추가해줘');
 });
 it('reads a Codex rollout: user and assistant messages, function and custom tool calls; skips developer text, injected context, reasoning',async()=>{
  const parsed=parseCodex(await readFile(join(fixtures,'codex.jsonl'),'utf8'))!;
  expect(parsed).toMatchObject({source:'codex',sourceId:'22222222-bbbb-4ccc-8ddd-000000000002',cwd:'/work/demo'});
  expect(parsed.turns.map(turn=>turn.prompt)).toEqual(['서버 상태를 확인해줘','로그도 봐줘']);
  expect(parsed.turns[0]!.tools).toEqual([
   {name:'exec_command',detail:'uptime',summary:'{"exit_code":0,"output":"up 3 days"}',isError:false},
   {name:'exec',detail:'await tools.exec_command({cmd:"false"})',summary:'{"exit_code":1,"output":""}',isError:true},
  ]);
  expect(parsed.turns[0]!.texts).toEqual(['서버는 3일째 정상 동작 중입니다.']);
  expect(JSON.stringify(parsed)).not.toContain('developer instructions');
  expect(JSON.stringify(parsed)).not.toContain('duplicate of the next');
 });
 it('detects the format by content and rejects files without a conversation',async()=>{
  expect(parseSessionFile(await readFile(join(fixtures,'codex.jsonl'),'utf8'))!.source).toBe('codex');
  expect(parseSessionFile(await readFile(join(fixtures,'claude-code.jsonl'),'utf8'))!.source).toBe('claude-code');
  expect(parseSessionFile('{"hello":"world"}\n')).toBeNull();
  expect(parseSessionFile('')).toBeNull();
 });
});

describe('importing sessions into AgentOS',()=>{
 let f:IntegrationFixture,workspace:string,userHome:string,service:NativeAgentService,model:ReturnType<typeof scriptedModel>;
 beforeEach(async()=>{
  f=await integrationFixture();workspace=join(f.config.home,'native-workspace');await mkdir(workspace,{recursive:true});
  userHome=await mkdtemp(join(tmpdir(),'aos-import-'));
  await mkdir(join(userHome,'.claude','projects','-work-demo'),{recursive:true});await mkdir(join(userHome,'.codex','sessions','2026','11','07'),{recursive:true});
  await copyFile(join(fixtures,'claude-code.jsonl'),join(userHome,'.claude','projects','-work-demo','11111111-aaaa-4bbb-8ccc-000000000001.jsonl'));
  await copyFile(join(fixtures,'codex.jsonl'),join(userHome,'.codex','sessions','2026','11','07','rollout-2026-11-07T23-12-24-22222222-bbbb-4ccc-8ddd-000000000002.jsonl'));
  model=scriptedModel(()=>({text:'이어서 답합니다'}));
  service=new NativeAgentService(f.db,{home:f.config.home,workspaceRoot:workspace,userHome,protectedRoots:[f.config.privateDir],environment:{kind:'bare_metal',evidence:['test']},models:model.api,store:f.store,audit:async()=>{}});
  await service.start();
  await service.updateConfig({enabled:true,connectionId,model:nativeSpec.id,restrictToWorkspace:false});
 },60000);
 afterEach(async()=>{await service?.close();await f?.close();await rm(userHome,{recursive:true,force:true});},60000);

 it('lists the candidate files of both tools, imports them as conversations, and only reads the originals',async()=>{
  const candidates=await service.sessionAdmin.candidates();
  expect(candidates.map(item=>item.source).sort()).toEqual(['claude-code','codex']);
  const claudeFile=candidates.find(item=>item.source==='claude-code')!.path,before=await sha(claudeFile);
  const {items}=await service.sessionAdmin.importFrom({path:join(userHome,'.claude','projects')});
  expect(items).toHaveLength(1);
  const [done]=items;
  expect(done).toMatchObject({turns:2,tools:2});
  const detail=await service.detail(done!.sessionId!);
  expect(detail.session.title).toMatch(/^Claude Code · README/);
  expect(detail.runs.map(run=>run.prompt)).toEqual(['README에 설치 방법을 추가해줘','고마워, 이제 테스트도 돌려줘']);
  expect(detail.runs[0]).toMatchObject({state:'succeeded',finalText:'설치 방법 섹션을 추가했습니다.'});
  expect(detail.events.filter(event=>event.type==='tool.start').map(event=>event.payload.name)).toEqual(['Read','Edit']);
  expect(detail.events.find(event=>event.type==='tool.result'&&event.payload.isError===true)).toBeDefined();
  expect(await sha(claudeFile)).toBe(before);
  // Importing the same file again is skipped while its conversation exists; `again` makes a second copy.
  expect((await service.sessionAdmin.importFrom({path:claudeFile})).items[0]).toMatchObject({skipped:'이미 가져왔습니다',sessionId:done!.sessionId});
  expect((await service.sessionAdmin.importFrom({path:claudeFile,again:true})).items[0]!.sessionId).not.toBe(done!.sessionId);
  expect((await service.sessionAdmin.candidates()).find(item=>item.path===claudeFile)!.imported).toBe(true);
 });
 it('the model continues an imported conversation with its messages and tool summaries as context',async()=>{
  const {items}=await service.sessionAdmin.importFrom({path:join(userHome,'.codex','sessions')});
  const id=items[0]!.sessionId!;
  expect((await service.getSession(id)).title).toMatch(/^Codex · 서버 상태/);
  const accepted=await service.submit(id,{message:'다음은?',idempotencyKey:'import-continue'});
  expect((await service.completion(accepted.runId,AbortSignal.timeout(20_000))).state).toBe('succeeded');
  const request=model.requests.at(-1)!,texts=userTexts(request);
  expect(texts.join('\n')).toContain('서버 상태를 확인해줘');
  expect(JSON.stringify(request.context)).toContain('도구 exec_command: uptime');
  expect(JSON.stringify(request.context)).toContain('서버는 3일째 정상 동작 중입니다.');
  expect(texts.at(-1)).toContain('다음은?');
 });
 it('the web may import only from the other tools\' own folders; the CLI path may name any file',async()=>{
  const elsewhere=join(userHome,'elsewhere.jsonl');await copyFile(join(fixtures,'codex.jsonl'),elsewhere);
  await expect(service.sessionAdmin.importFrom({path:elsewhere})).rejects.toMatchObject({code:'forbidden',status:403});
  await expect(service.sessionAdmin.importFrom({path:'relative.jsonl'})).rejects.toBeInstanceOf(AppError);
  expect((await service.sessionAdmin.importFrom({path:elsewhere},{anywhere:true})).items[0]).toMatchObject({turns:2});
  // A link out of the folder is followed to where it points, so it does not smuggle a file in.
  const {symlink}=await import('node:fs/promises');
  await symlink(elsewhere,join(userHome,'.codex','sessions','link.jsonl'));
  await expect(service.sessionAdmin.importFrom({path:join(userHome,'.codex','sessions','link.jsonl')})).rejects.toMatchObject({status:403});
 });
 it('reports files that hold no conversation instead of importing them',async()=>{
  const bad=join(userHome,'.claude','projects','bad.jsonl');await writeFile(bad,'{"type":"queue-operation"}\nnot json\n');
  expect((await service.sessionAdmin.importFrom({path:bad})).items[0]!.skipped).toMatch(/대화를 찾을 수 없는 파일/);
  await expect(findSessionFiles(join(userHome,'nothing'))).rejects.toMatchObject({status:404});
 });
});
