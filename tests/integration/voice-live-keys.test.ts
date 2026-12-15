import {mkdir,mkdtemp,rm,writeFile} from 'node:fs/promises';
import {createServer,type Server} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import {connectionKeys,NativeVoice} from '../../apps/control/src/native-voice.ts';
import {VoiceLive} from '../../apps/control/src/native-voice-live.ts';

/*
 * Which model connections the live voice mode treats as an API key (fake connection files and a fake Gemini server, no real key):
 * a Gemini API-key connection (providerId google) turns on Gemini Live and Gemini speech-to-text/speech, a key stored as a SecretRef is
 * resolved before it is sent, and a disconnected or subscription-only connection is named in the reason.
 */
const memoryStore=()=>{const map=new Map<string,string>();return {get:async(name:string)=>map.get(name),set:async(name:string,value:string)=>{map.set(name,value);}};};
describe('live voice finds the API-key connections',()=>{
 let work:string,root:string,server:Server,base='',paths:{path:string;key:string|undefined;body:string}[]=[];
 const write=async(name:string,row:object)=>{await mkdir(join(root,name),{recursive:true});await writeFile(join(root,name,'connection.json'),JSON.stringify(row));};
 const resolver=async(value:string)=>{if(value==='env:MY_GEMINI')return 'AIza-resolved-key';if(value.startsWith('env:'))throw new Error('환경 변수 '+value.slice(4)+'가 없습니다');return value;};
 const liveFor=(keys=connectionKeys(root,undefined,resolver))=>{
  const voice=new NativeVoice({store:memoryStore(),root:join(work,'voice'),keys,geminiBase:base,openaiBase:base,path:join(work,'empty'),platform:'linux'});
  return new VoiceLive({voice,store:memoryStore(),geminiBase:base,openaiBase:base,privateRoot:root});
 };
 beforeEach(async()=>{
  work=await mkdtemp(join(tmpdir(),'voice-keys-'));root=join(work,'model-providers');await mkdir(root,{recursive:true});paths=[];
  server=createServer((request,response)=>{
   const chunks:Buffer[]=[];request.on('data',chunk=>chunks.push(chunk as Buffer));
   request.on('end',()=>{
    paths.push({path:request.url??'',key:request.headers['x-goog-api-key'] as string|undefined,body:Buffer.concat(chunks).toString('utf8')});
    if(request.url==='/v1alpha/auth_tokens'){response.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({name:'auth_tokens/fake'}));return;}
    if(request.url?.startsWith('/v1beta/models/gemini-2.5-flash-native-audio-latest')){response.writeHead(404).end();return;}
    if(request.url==='/v1beta/models/gemini-2.5-flash-native-audio-preview-12-2025'){response.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({supportedGenerationMethods:['bidiGenerateContent']}));return;}
    response.writeHead(404).end();
   });
  });
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));base='http://127.0.0.1:'+(server.address() as {port:number}).port;
 });
 afterEach(async()=>{await new Promise<void>(resolve=>server.close(()=>resolve()));await rm(work,{recursive:true,force:true});});

 it('a Gemini API-key connection (google) enables Gemini Live and Gemini speech, and the token uses the served Live model',async()=>{
  await write('4544c896-aaaa-4bbb-8ccc-000000000001',{id:'4544c896-aaaa-4bbb-8ccc-000000000001',providerId:'google',methodId:'api-key',label:'Gemini',status:'configured',environment:{},config:{},profiles:[{profileId:'google:default',credential:{type:'api_key',provider:'google',key:'AIza-inline-key'}}]});
  await write('codex',{providerId:'openai-codex',status:'configured',profiles:[{credential:{type:'oauth',access:'x'}}]});
  const status=await liveFor().status();
  expect(status.engines['realtime-gemini']).toEqual({ok:true});
  expect(status.pipeline.stt).toContain('gemini');
  expect(status.engines['realtime-openai'].reason).toContain('구독 로그인');
  const token=await liveFor().mint('realtime-gemini');
  expect(token.engine==='realtime-gemini'&&token.model).toBe('gemini-2.5-flash-native-audio-preview-12-2025');
  expect(paths.find(item=>item.path==='/v1alpha/auth_tokens')!.key).toBe('AIza-inline-key');
  expect(JSON.parse(paths.find(item=>item.path==='/v1alpha/auth_tokens')!.body).bidiGenerateContentSetup.model).toBe('models/gemini-2.5-flash-native-audio-preview-12-2025');
 });

 it('resolves a SecretRef key (never sends the reference) and names an unreadable one',async()=>{
  await write('a',{id:'a1111111-aaaa-4bbb-8ccc-000000000001',providerId:'google',methodId:'api-key',status:'configured',profiles:[{credential:{type:'api_key',key:'env:MY_GEMINI'}}]});
  const keys=connectionKeys(root,undefined,resolver);
  expect(await keys.gemini()).toBe('AIza-resolved-key');
  await rm(join(root,'a'),{recursive:true});
  await write('b',{id:'b2222222-aaaa-4bbb-8ccc-000000000001',providerId:'google',methodId:'api-key',status:'configured',profiles:[{credential:{type:'api_key',key:'env:MISSING_VAR'}}]});
  expect(await keys.gemini()).toBeUndefined();
  const status=await liveFor(keys).status();
  expect(status.engines['realtime-gemini'].ok).toBe(false);
  expect(status.engines['realtime-gemini'].reason).toContain('MISSING_VAR');
  expect(JSON.stringify(status)).not.toContain('AIza');
 });

 it('says a disconnected Gemini connection is disconnected, and an empty one has no key',async()=>{
  await write('c',{id:'4544c896-aaaa-4bbb-8ccc-000000000002',providerId:'google',methodId:'api-key',label:'내 Gemini',status:'disconnected',profiles:[{credential:{type:'api_key',key:'AIza-old'}}]});
  let status=await liveFor().status();
  expect(status.engines['realtime-gemini'].reason).toContain('4544c896');
  expect(status.engines['realtime-gemini'].reason).toContain('disconnected');
  expect(status.engines.pipeline.reason).toContain('Gemini:');
  await write('c',{id:'4544c896-aaaa-4bbb-8ccc-000000000002',providerId:'google',methodId:'api-key',status:'configured',environment:{},profiles:[]});
  status=await liveFor().status();
  expect(status.engines['realtime-gemini'].reason).toContain('API 키가 저장되어 있지 않습니다');
 });

 it('keeps one bad connection file from hiding a good one, and takes the key of the environment values',async()=>{
  await mkdir(join(root,'0bad'),{recursive:true});await writeFile(join(root,'0bad','connection.json'),'{not json');
  await write('1ok',{id:'1ok11111-aaaa-4bbb-8ccc-000000000001',providerId:'google',methodId:'api-key',status:'configured',environment:{GEMINI_API_KEY:'AIza-env-key'},profiles:[]});
  expect(await connectionKeys(root,undefined,resolver).gemini()).toBe('AIza-env-key');
 });
});
