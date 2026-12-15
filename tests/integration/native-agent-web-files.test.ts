import {mkdir,readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import type {ModelStreamRequest} from '@agent-os/contracts';
import {nativeAttachmentLimits} from '@agent-os/contracts/native-agent';
import {NativeAgentService} from '../../apps/control/src/native-agent.ts';
import {sniffFile} from '../../apps/control/src/native-attachments.ts';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';
import {connectionId,nativeSpec,scriptedModel,userTexts} from './native-model.ts';

const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==','base64');
const imagesOf=(request:ModelStreamRequest)=>(request.context as {messages:{role:string;content:unknown}[]}).messages
 .filter(message=>message.role==='user'&&Array.isArray(message.content)).flatMap(message=>(message.content as {type:string}[]).filter(block=>block.type==='image'));
const upload=(name:string,data:Buffer|string)=>({name,data:Buffer.from(data).toString('base64')});

describe('files (not only pictures) sent from the web chat',()=>{
 let f:IntegrationFixture,agent:NativeAgentService;
 beforeEach(async()=>{f=await integrationFixture();await mkdir(join(f.config.home,'native-workspace'),{recursive:true});},60000);
 afterEach(async()=>{await agent?.close();await f.close();},60000);
 const start=async(model:ReturnType<typeof scriptedModel>)=>{
  agent=new NativeAgentService(f.db,{home:f.config.home,workspaceRoot:join(f.config.home,'native-workspace'),protectedRoots:[f.config.privateDir],environment:{kind:'bare_metal',evidence:['test']},models:model.api,store:f.store,audit:async()=>{}});
  await agent.start();await agent.updateConfig({enabled:true,connectionId,model:nativeSpec.id,restrictToWorkspace:false});
 };
 const until=async(check:()=>Promise<boolean>)=>{for(let attempt=0;attempt<500;attempt++){if(await check())return;await new Promise(resolve=>setTimeout(resolve,20));}throw new Error('timed out');};

 it('has a larger limit for files than for pictures',()=>{
  expect(nativeAttachmentLimits.bytes).toBe(5*1024*1024);
  expect(nativeAttachmentLimits.fileBytes).toBe(20*1024*1024);
 });

 it('decides the type from the bytes: pdf, zip, text by extension, opaque binary',()=>{
  expect(sniffFile(Buffer.from('%PDF-1.7 x'),'a.pdf')).toBe('application/pdf');
  expect(sniffFile(Buffer.from([0x50,0x4b,3,4,0]),'a.zip')).toBe('application/zip');
  expect(sniffFile(Buffer.from('{"a":1}'),'a.json')).toBe('application/json');
  expect(sniffFile(Buffer.from('a,b\n1,2'),'a.csv')).toBe('text/csv');
  expect(sniffFile(Buffer.from('<script>alert(1)</script>'),'x.html')).toBe('text/plain');
  expect(sniffFile(Buffer.from('한글 텍스트'),'메모.txt')).toBe('text/plain');
  expect(sniffFile(Buffer.from([1,2,0,3,4]),'blob.dat')).toBe('application/octet-stream');
 });

 it('stores a text file and a picture, tells the agent the path of the file, and shows the model only the picture',async()=>{
  const model=scriptedModel(()=>({text:'읽었습니다.'}));
  await start(model);
  const note=await agent.uploadAttachment(upload('notes.md','# 제목\n내용'));
  const code=await agent.uploadAttachment(upload('main.py','print("hi")\n'));
  const shot=await agent.uploadAttachment(upload('shot.png',png));
  expect(note).toMatchObject({name:'notes.md',mimeType:'text/markdown'});
  expect(code.mimeType).toBe('text/plain');
  const session=await agent.createSession({title:'파일'});
  await agent.submit(session.id,{message:'이 파일들 봐줘',idempotencyKey:'k1',attachmentIds:[note.id,code.id,shot.id]});
  await until(async()=>(await agent.detail(session.id)).runs[0]?.state==='succeeded');
  const text=userTexts(model.requests[0]!).at(-1)!;
  expect(text).toMatch(/이 파일들 봐줘[\s\S]*첨부 3개 \(사진 1장, 파일 2개\)/);
  // The path the agent can read with its tools, with the extension kept, and the bytes are what was uploaded.
  const path=agent.attachments.path(note);
  expect(text).toContain(path);
  expect(path.endsWith('.md')).toBe(true);
  expect(await readFile(path,'utf8')).toBe('# 제목\n내용');
  expect(text).toContain(agent.attachments.path(code));
  expect(imagesOf(model.requests[0]!)).toHaveLength(1);
  expect((await agent.detail(session.id)).runs[0]!.attachments.map(item=>item.name)).toEqual(['notes.md','main.py','shot.png']);
 },30000);

 it('only references files by path when the message has no pictures',async()=>{
  const model=scriptedModel(()=>({text:'ok'}));
  await start(model);
  const pdf=await agent.uploadAttachment(upload('report.pdf','%PDF-1.4\n%fake'));
  const session=await agent.createSession({title:'pdf'});
  await agent.submit(session.id,{message:'',idempotencyKey:'k2',attachmentIds:[pdf.id]});
  await until(async()=>(await agent.detail(session.id)).runs[0]?.state==='succeeded');
  expect(userTexts(model.requests[0]!).at(-1)).toMatch(/첨부 1개 \(파일\)[\s\S]*report\.pdf \(application\/pdf/);
  expect(imagesOf(model.requests[0]!)).toHaveLength(0);
 },30000);

 it('keeps the limits: 5 MB for a picture, 20 MB for a file, no empty, fake or program files',async()=>{
  await start(scriptedModel(()=>({text:'unused'})));
  // A picture over 5 MB is refused, the same size as a plain file is fine.
  await expect(agent.uploadAttachment(upload('big.png',Buffer.concat([png,Buffer.alloc(5*1024*1024)])))).rejects.toThrow(/5MB/);
  const big=await agent.uploadAttachment(upload('big.log',Buffer.alloc(6*1024*1024,'a')));
  expect(big.bytes).toBe(6*1024*1024);
  const max=await agent.uploadAttachment(upload('max.txt',Buffer.alloc(nativeAttachmentLimits.fileBytes,'b')));
  expect(max.bytes).toBe(nativeAttachmentLimits.fileBytes);
  await expect(agent.uploadAttachment(upload('over.txt',Buffer.alloc(nativeAttachmentLimits.fileBytes+1,'b')))).rejects.toThrow();
  await expect(agent.uploadAttachment(upload('fake.png','not a png'))).rejects.toThrow(/PNG, JPEG/);
  await expect(agent.uploadAttachment(upload('tool.exe',Buffer.from([0x4d,0x5a,0x90,0,3])))).rejects.toThrow(/실행 파일/);
  await expect(agent.uploadAttachment(upload('elf',Buffer.from([0x7f,0x45,0x4c,0x46,2,1])))).rejects.toThrow(/실행 파일/);
  await expect(agent.uploadAttachment({name:'e.txt',data:''})).rejects.toThrow();
 },60000);

 it('never stores a folder part from the name and keeps ten per message',async()=>{
  await start(scriptedModel(()=>({text:'unused'})));
  const item=await agent.uploadAttachment(upload('../../etc/passwd.txt','x'));
  expect(item.name).not.toContain('/');
  expect(agent.attachments.path(item).startsWith(agent.attachments.root)).toBe(true);
  const session=await agent.createSession({title:'x'});
  const ids=Array.from({length:11},()=>crypto.randomUUID());
  await expect(agent.submit(session.id,{message:'a',idempotencyKey:'k',attachmentIds:ids})).rejects.toThrow();
 },30000);
});
