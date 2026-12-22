import {mkdir,mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import type {ModelStreamRequest} from '@agent-os/contracts';
import {NativeAgentService} from '../../apps/control/src/native-agent.ts';
import {DiscordChannelService} from '../../apps/control/src/discord-channel.ts';
import {PrivateStore} from '../../apps/control/src/config.ts';
import {sniffImage} from '../../apps/control/src/native-attachments.ts';
import {unsupportedFileNotice} from '../../apps/control/src/native-documents.ts';
import {docx,hwp,hwpSection} from './document-fixtures.ts';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';
import {connectionId,nativeSpec,scriptedModel,toolNamesOf,userTexts} from './native-model.ts';
import {CHANNEL,FakeDiscord,OWNER,TOKEN} from './fake-discord.ts';

// A 1×1 PNG and a 1×1 GIF: real picture bytes, so the type check sees what a real upload would be.
const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==','base64');
const gif=Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7','base64');
const imagesOf=(request:ModelStreamRequest)=>(request.context as {messages:{role:string;content:unknown}[]}).messages
 .filter(message=>message.role==='user'&&Array.isArray(message.content)).flatMap(message=>(message.content as {type:string;data?:string;mimeType?:string}[]).filter(block=>block.type==='image'));

describe('pictures sent through Discord',()=>{
 let f:IntegrationFixture,discord:FakeDiscord,directory:string,store:PrivateStore,agent:NativeAgentService,service:DiscordChannelService;
 beforeEach(async()=>{
  f=await integrationFixture();
  await mkdir(join(f.config.home,'native-workspace'),{recursive:true});
  discord=new FakeDiscord();await discord.listen();
  directory=await mkdtemp(join(tmpdir(),'discord-pictures-'));store=new PrivateStore(directory);await store.initialize();
 },60000);
 afterEach(async()=>{await service?.close();await agent?.close();await discord.close();await rm(directory,{recursive:true,force:true,maxRetries:3,retryDelay:50});await f.close();},60000);
 const start=async(model:ReturnType<typeof scriptedModel>)=>{
  agent=new NativeAgentService(f.db,{home:f.config.home,workspaceRoot:join(f.config.home,'native-workspace'),protectedRoots:[f.config.privateDir],environment:{kind:'bare_metal',evidence:['test']},models:model.api,store:f.store,audit:async()=>{}});
  await agent.start();await agent.updateConfig({enabled:true,connectionId,model:nativeSpec.id,restrictToWorkspace:false});
  service=new DiscordChannelService(store,agent,{apiBase:discord.apiBase,editGapMs:15});
  await service.update({enabled:true,token:TOKEN,allowedUserIds:[OWNER]});
  await until(()=>service.status().state==='ready','ready');
 };
 const until=async(check:()=>boolean|Promise<boolean>,what:string,limit=300)=>{for(let attempt=0;attempt<limit;attempt++){if(await check())return;await new Promise(resolve=>setTimeout(resolve,20));}throw new Error('timed out waiting for '+what);};
 const finished=async()=>{
  await until(async()=>{const session=(await agent.listSessions()).items.find(item=>item.channel==='discord');return !!session&&['succeeded','failed'].includes(session.lastState??'');},'run finished');
  const session=(await agent.listSessions()).items.find(item=>item.channel==='discord')!;
  return agent.detail(session.id);
 };

 it('gives the agent the pictures, says in Discord what it received, keeps them in the conversation and not in the transcript',async()=>{
  const model=scriptedModel(()=>({text:'사진 두 장 확인했습니다.'}));
  await start(model);
  discord.message('이 화면 봐줘',{attachments:[discord.attach('screen.png','image/png',png),discord.attach('anim.gif','image/gif',gif),discord.attach('archive.7z','application/x-7z-compressed',Buffer.from('7z-fake'))]});
  const detail=await finished();
  const [run]=detail.runs;
  // The conversation keeps exactly the two pictures, in order, and serves the same bytes back.
  expect(run!.attachments.map(item=>[item.name,item.mimeType])).toEqual([['screen.png','image/png'],['anim.gif','image/gif']]);
  expect((await agent.attachments.read(run!.attachments[0]!.id)).data.equals(png)).toBe(true);
  // The model got both as images, with a note naming the files so its tools can reach them too.
  const images=imagesOf(model.requests[0]!);
  expect(images.map(image=>image.mimeType)).toEqual(['image/png','image/gif']);
  expect(Buffer.from(images[0]!.data!,'base64').equals(png)).toBe(true);
  expect(userTexts(model.requests[0]!).at(-1)).toMatch(/이 화면 봐줘[\s\S]*첨부 사진 2장[\s\S]*screen\.png/);
  // The unsupported-file notice is progress, not part of the final reply.
  const answer=()=>discord.in(CHANNEL).find(message=>message.content==='사진 두 장 확인했습니다.'&&message.body.message_reference);
  const notice=()=>discord.in(CHANNEL).find(message=>message.body.flags===4096&&message.content.includes('⚠️ '+unsupportedFileNotice('archive.7z')));
  await until(()=>!!answer()&&!!notice(),'silent unsupported-file notice and final reply');
  expect(notice()!.body.message_reference).toBeUndefined();
  expect(notice()!.content).not.toContain('받음');
  // The CDN is fetched without the bot token, and the transcript carries no picture bytes.
  expect(discord.cdnAuth.every(value=>value===undefined)).toBe(true);
  const transcript=await readFile(join(f.config.home,'native-agent','sessions',detail.session.id+'.json'),'utf8');
  expect(transcript).not.toContain(png.toString('base64'));
  expect(transcript).toContain('screen.png');
 },30000);

 it('takes documents (HWP, DOCX) like pictures: stored, a note with the path, a preview and read_document, which the run starts with',async()=>{
  const model=scriptedModel(()=>({text:'문서를 확인했습니다.'}));
  await start(model);
  discord.message('문서 확인해봐',{attachments:[
   discord.attach('CCTVAPI.hwp','application/octet-stream',hwp([hwpSection({title:'CCTV 오픈 API 활용 안내',table:['항목','값','형식','JSON']})])),
   discord.attach('report.docx','application/vnd.openxmlformats-officedocument.wordprocessingml.document',docx()),
   discord.attach('fake.pdf','application/pdf',Buffer.from('not really a pdf')),
   discord.attach('archive.7z','application/x-7z-compressed',Buffer.from('7z-fake')),
  ]});
  const detail=await finished();
  const [run]=detail.runs;
  expect(run!.attachments.map(item=>[item.name,item.mimeType])).toEqual([['CCTVAPI.hwp','application/x-hwp'],['report.docx','application/vnd.openxmlformats-officedocument.wordprocessingml.document']]);
  const stored=agent.attachments.path(run!.attachments[0]!);
  expect((await readFile(stored)).subarray(0,4).toString('hex')).toBe('d0cf11e0');
  const text=userTexts(model.requests[0]!).at(-1)!;
  expect(text).toContain('첨부 문서: CCTVAPI.hwp (한글(HWP), ');
  expect(text).toContain('경로 '+stored+') — read_document로 읽으세요');
  expect(text).toContain('CCTV 오픈 API 활용 안내');
  expect(text).toContain('| 형식 | JSON |');
  expect(text).toContain('첨부 문서: report.docx (Word(DOCX), ');
  expect(text).toContain('# Quarterly Report');
  // The run starts with read_document (an optional tool otherwise loaded on request).
  expect(toolNamesOf(model.requests[0]!)).toContain('read_document');
  const answer=()=>discord.in(CHANNEL).find(message=>message.content==='문서를 확인했습니다.'&&message.body.message_reference);
  const notice=()=>discord.in(CHANNEL).find(message=>message.body.flags===4096&&message.content.includes('⚠️ '+unsupportedFileNotice('archive.7z')));
  await until(()=>!!answer()&&!!notice(),'silent unsupported-file notice and final reply');
  expect(notice()!.body.message_reference).toBeUndefined();
  expect(notice()!.content).toContain('⚠️ fake.pdf: 문서 파일로 읽을 수 없었습니다(내용이 이름의 형식과 다릅니다).');
  expect(notice()!.content).not.toContain('CCTVAPI.hwp');
 },30000);

 it('says a message of documents only is about the documents',async()=>{
  const model=scriptedModel(()=>({text:'무엇을 할까요?'}));
  await start(model);
  discord.message('',{attachments:[discord.attach('report.docx','',docx())]});
  await finished();
  expect(userTexts(model.requests[0]!).at(-1)).toMatch(/^\(문서만 보냈습니다\. 문서를 읽고 무엇을 원하는지 판단하거나 물어보세요\.\)[\s\S]*첨부 문서: report\.docx/);
  expect(toolNamesOf(model.requests[0]!)).toContain('read_document');
 },30000);

 it('answers a picture sent without any text instead of dropping it',async()=>{
  const model=scriptedModel(()=>({text:'무엇을 도와드릴까요?'}));
  await start(model);
  discord.message('',{attachments:[discord.attach('only.png','image/png',png)]});
  const detail=await finished();
  expect(detail.runs[0]!.attachments).toHaveLength(1);
  expect(imagesOf(model.requests[0]!)).toHaveLength(1);
  await until(()=>discord.in(CHANNEL).some(message=>message.content.includes('무엇을 도와드릴까요?')),'reply');
 },30000);

 it('refuses a file that only claims to be a picture, and says so',async()=>{
  const model=scriptedModel(()=>({text:'unused'}));
  await start(model);
  discord.message('',{attachments:[discord.attach('fake.png','image/png',Buffer.from('not really a png'))]});
  await until(()=>discord.in(CHANNEL).some(message=>message.content.includes('받을 수 있는 내용이 없습니다')),'refusal');
  expect(discord.in(CHANNEL).some(message=>message.content.includes('fake.png: 사진 파일로 읽을 수 없었습니다.'))).toBe(true);
  expect(model.requests).toHaveLength(0);
  expect(sniffImage(png)).toBe('image/png');
 },30000);
});
