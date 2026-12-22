import {execFileSync} from 'node:child_process';
import {createServer as createHttpsServer} from 'node:https';
import {createServer,type Server} from 'node:http';
import type {AddressInfo} from 'node:net';
import {mkdtemp,mkdir,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterAll,beforeAll,beforeEach,describe,expect,it} from 'vitest';
import {clearSearchCache,readWebSearchConfig,updateWebSearchConfig,webSearch,webSearchStatus} from '../../apps/control/src/native-web-search.ts';
import {answerAvailability,answerCandidates,clearAnswerCache,connectionAnswerKeys,parseAnthropic,parseGemini,parseOpenAI,parsePerplexity,searchUsage,webAnswer,type AnswerKeys} from '../../apps/control/src/native-web-answer.ts';
import {webSearchTool} from '../../apps/control/src/native-web-tools.ts';
import {NativeModelUsage} from '@agent-os/contracts/native-stats';

describe('answer-style web search',()=>{
 let server:Server,base:string;
 const seen:{path:string;auth:string;body:unknown}[]=[];let fail:Set<string>,geminiFixture:unknown;
 const guard={allowAddress:(address:string)=>address==='127.0.0.1'};
 beforeAll(async()=>{
  server=createServer((request,response)=>{
   const chunks:Buffer[]=[];request.on('data',chunk=>chunks.push(chunk as Buffer));
   request.on('end',()=>{
    const path=new URL(request.url!,'http://x').pathname,raw=Buffer.concat(chunks).toString('utf8');
    seen.push({path,auth:String(request.headers.authorization??request.headers['x-goog-api-key']??request.headers['x-api-key']??''),body:raw?JSON.parse(raw):null});
    const send=(status:number,value:unknown)=>{response.writeHead(status,{'content-type':'application/json'});response.end(JSON.stringify(value));};
    if(path==='/ddg/'){response.writeHead(200,{'content-type':'text/html'});return void response.end('<a class="result__a" href="https://link.example/1">Link one</a><a class="result__snippet">snip</a>');}
    const name=path.includes('generateContent')?'gemini':path==='/chat/completions'?'perplexity':path==='/v1/responses'?'openai':path==='/v1/messages'?'anthropic':'';
    if(fail.has(name))return send(500,{error:'secret-body-GKEY'});
    if(name==='gemini'&&geminiFixture)return send(200,geminiFixture);
    if(name==='gemini')return send(200,{candidates:[{content:{parts:[{text:'Gemini says 42.'}]},groundingMetadata:{groundingChunks:[{web:{uri:'https://g.example/a',title:'g.example'}},{web:{uri:'javascript:alert(1)',title:'bad'}}]}}],usageMetadata:{promptTokenCount:11,candidatesTokenCount:5}});
    if(name==='perplexity')return send(200,{choices:[{message:{content:'Sonar says 42.'}}],search_results:[{title:'P one',url:'https://p.example/1'}],citations:['https://p.example/1','https://p.example/2'],usage:{prompt_tokens:7,completion_tokens:3}});
    if(name==='openai')return send(200,{output:[{type:'web_search_call',id:'ws_1'},{type:'message',content:[{type:'output_text',text:'OpenAI says 42.',annotations:[{type:'url_citation',url:'https://o.example/1',title:'O one'}]}]}],usage:{input_tokens:9,output_tokens:4}});
    if(name==='anthropic')return send(200,{content:[{type:'text',text:'I will search.'},{type:'server_tool_use',name:'web_search',input:{query:'q'}},{type:'web_search_tool_result',content:[{type:'web_search_result',url:'https://c.example/other',title:'Other'}]},{type:'text',text:'Claude says 42.',citations:[{type:'web_search_result_location',url:'https://c.example/1',title:'C one',cited_text:'x'}]}],usage:{input_tokens:20,output_tokens:6}});
    send(404,{});
   });
  });
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));base='http://127.0.0.1:'+(server.address() as AddressInfo).port;
 });
 afterAll(()=>new Promise<void>(resolve=>server.close(()=>resolve())));
 beforeEach(()=>{clearSearchCache();clearAnswerCache();seen.length=0;fail=new Set();geminiFixture=undefined;});
 const memory=()=>{const map=new Map<string,string>();return {get:async(name:string)=>map.get(name),set:async(name:string,value:string)=>{map.set(name,value);}};};
 const keys=(have:Partial<Record<'gemini'|'openai'|'anthropic',string>>):AnswerKeys=>({gemini:async()=>have.gemini,openai:async()=>have.openai,anthropic:async()=>have.anthropic});
 const deps=(have:Parameters<typeof keys>[0])=>({endpoints:{gemini:base,perplexity:base,openai:base,anthropic:base,duckduckgo:base+'/ddg/'},guard,keys:keys(have)});

 it('parses each vendor response shape',()=>{
  expect(parseGemini({candidates:[{content:{parts:[{text:'a'},{text:'b'}]},groundingMetadata:{groundingChunks:[{web:{uri:'https://x.example/',title:'X'}}]}}]})).toMatchObject({answer:'ab',sources:[{url:'https://x.example/',title:'X'}]});
  expect(parsePerplexity({choices:[{message:{content:'a'}}],citations:['https://c.example/']}).sources).toEqual([{url:'https://c.example/',title:'c.example'}]);
  expect(parseOpenAI({output:[{type:'message',content:[{type:'output_text',text:'a',annotations:[{type:'url_citation',url:'https://o.example/',title:'O'},{type:'url_citation',url:'https://o.example/',title:'dup'}]}]}]}).sources).toHaveLength(1);
  expect(parseAnthropic({content:[{type:'text',text:'a',citations:[{type:'web_search_result_location',url:'https://a.example/',title:'A'}]}]}).sources[0]).toMatchObject({url:'https://a.example/'});
  expect(parseGemini({})).toMatchObject({answer:'',sources:[]});
 });

 it('answers through each backend, sends the right request and never leaks keys',async()=>{
  const store=memory(),usage:unknown[]=[];
  await updateWebSearchConfig(store,{perplexityKey:'PKEY'});
  const d=(provider:string)=>({...deps({gemini:'GKEY',openai:'OKEY',anthropic:'AKEY'}),onUsage:(u:unknown)=>usage.push(u)});
  const results:Record<string,string>={};
  for(const provider of ['gemini','perplexity','openai','anthropic'] as const){
   await updateWebSearchConfig(store,{provider});
   const outcome=await webAnswer(store,'meaning of life',5,d(provider));
   results[provider]=outcome.result!.answer;expect(outcome.result!.backend).toBe(provider);expect(outcome.result!.sources.length).toBeGreaterThan(0);
  }
  expect(results).toEqual({gemini:'Gemini says 42.',perplexity:'Sonar says 42.',openai:'OpenAI says 42.',anthropic:'Claude says 42.'});
  expect(seen.map(item=>item.auth)).toEqual(['GKEY','Bearer PKEY','Bearer OKEY','AKEY']);
  expect(seen[0]!.body).toMatchObject({tools:[{google_search:{}}]});
  expect(seen[2]!.body).toMatchObject({tools:[{type:'web_search'}]});
  expect(seen[3]!.body).toMatchObject({tools:[{type:'web_search_20250305',name:'web_search'}]});
  expect(usage).toHaveLength(4);expect(usage[0]).toMatchObject({backend:'gemini',inputTokens:11,outputTokens:5});
  const status=JSON.stringify(webSearchStatus(await readWebSearchConfig(store)));
  expect(status).not.toContain('PKEY');expect(status).toContain('설정됨');
 });

 it('auto order is Gemini → Perplexity → OpenAI → Claude among the available ones',async()=>{
  const store=memory(),config=await readWebSearchConfig(store);
  const available=await answerAvailability({...config,perplexityKey:'P'},keys({openai:'O',anthropic:'A'}));
  expect(available).toEqual({gemini:false,perplexity:true,openai:true,anthropic:true});
  expect(answerCandidates({...config,perplexityKey:'P'},available)).toEqual(['perplexity','openai','anthropic']);
  expect(answerCandidates({...config,provider:'anthropic'},available)).toEqual(['anthropic']);
  expect(answerCandidates({...config,provider:'gemini'},available)).toEqual([]);
  expect(answerCandidates({...config,provider:'brave'},available)).toEqual([]);
  const outcome=await webAnswer(store,'order test',5,deps({openai:'O',anthropic:'A'}));
  expect(outcome.result!.backend).toBe('openai');expect(seen.map(item=>item.path)).toEqual(['/v1/responses']);
 });

 it('tries the next backend after an error, then falls back to links, without leaking bodies or keys',async()=>{
  const store=memory();fail=new Set(['gemini']);
  const tool=webSearchTool({store,search:deps({gemini:'GKEY',openai:'OKEY'})});
  const next=await tool.execute('1',{query:'fallback one',mode:'answer'} as never);
  const nextText=(next.content[0] as {text:string}).text;
  expect(nextText).toContain('OpenAI 웹 검색');expect(nextText).toContain('Gemini');expect(nextText).toContain('실패');expect(nextText).toContain('OpenAI says 42.');expect(nextText).toContain('1. O one');
  fail=new Set(['gemini','openai']);
  const links=await tool.execute('2',{query:'fallback two',mode:'answer'} as never);
  const text=(links.content[0] as {text:string}).text;
  expect(text).toContain('DuckDuckGo(HTML)');expect(text).toContain('https://link.example/1');expect(text).toContain('링크 검색으로 대신했습니다');
  for(const value of [nextText,text,JSON.stringify(links.details)]){expect(value).not.toContain('GKEY');expect(value).not.toContain('OKEY');expect(value).not.toContain('secret-body');}
 });

 it('reports each model-backed search once for the usage statistics, never a cached one, and leaves its price unknown',async()=>{
  const store=memory(),used:Parameters<typeof searchUsage>[0][]=[];
  const tool=webSearchTool({store,search:{...deps({gemini:'GKEY'}),onUsage:usage=>{used.push(usage);}}});
  await tool.execute('1',{query:'usage one',mode:'answer'} as never);
  await tool.execute('2',{query:'usage one',mode:'answer'} as never);
  expect(used).toHaveLength(1);
  const record=NativeModelUsage.parse(searchUsage(used[0]!));
  expect(record).toMatchObject({source:'search',provider:'google',connectionId:'web-search:gemini',cost:0,costSource:'none',input:used[0]!.inputTokens,output:used[0]!.outputTokens});
  expect(JSON.stringify(record)).not.toContain('usage one');
 });

 it('mode links stays the default and an answer without any backend uses links',async()=>{
  const store=memory(),tool=webSearchTool({store,search:deps({})});
  const plain=await tool.execute('1',{query:'plain'} as never);
  expect((plain.content[0] as {text:string}).text).toContain('Link one');expect(seen.filter(item=>item.path!=='/ddg/')).toEqual([]);
  const answer=await tool.execute('2',{query:'plain2',mode:'answer'} as never);
  expect((answer.content[0] as {text:string}).text).toContain('사용할 수 있는 답변형 백엔드가 없어');
  await updateWebSearchConfig(store,{provider:'gemini'});
  expect((await tool.execute('3',{query:'plain3'} as never)).details).toMatchObject({backend:'duckduckgo'});
 });

 it('uses Google grounding for links; never calls OpenAI, Anthropic or Sonar',async()=>{
  const store=memory(),usage:unknown[]=[];
  await updateWebSearchConfig(store,{perplexityKey:'PKEY'});
  const billed=deps({gemini:'GKEY',openai:'OKEY',anthropic:'AKEY'});
  const found=await webSearch(store,'grounding links',5,{...billed,onUsage:use=>usage.push(use)});
  expect(found).toMatchObject({backend:'gemini',results:[{url:'https://g.example/a',title:'g.example'}]});
  expect(usage).toEqual([expect.objectContaining({backend:'gemini',inputTokens:11,outputTokens:5})]);
  expect(seen).toEqual([expect.objectContaining({path:expect.stringContaining('generateContent'),auth:'GKEY'})]);
  await updateWebSearchConfig(store,{provider:'openai'});
  const fallback=await webSearch(store,'other API keys',5,deps({openai:'OKEY',anthropic:'AKEY'}),undefined,{mode:'deep'});
  expect(fallback.engines).toEqual(['duckduckgo']);expect(seen.slice(1).map(item=>item.path)).toEqual(['/ddg/']);
 });

 it('extracts supported segments and resolves only safe Gemini redirects without sending credentials',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'web-grounding-tls-'));
  const host='vertexaisearch.cloud.google.com',keyPath=join(dir,'key.pem'),certPath=join(dir,'cert.pem');
  const redirects:{path:string;auth:string}[]=[];
  execFileSync('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-keyout',keyPath,'-out',certPath,'-days','1','-subj','/CN='+host],{stdio:'ignore'});
  const tls=createHttpsServer({key:await readFile(keyPath),cert:await readFile(certPath)},(request,response)=>{
   redirects.push({path:request.url!,auth:String(request.headers['x-goog-api-key']??request.headers.authorization??'')});
   if(request.url?.endsWith('/good'))response.writeHead(302,{location:base+'/ddg/'});
   else response.writeHead(302,{location:'http://127.0.0.2:'+new URL(base).port+'/private'});
   response.end();
  });
  try{
   await new Promise<void>(resolve=>tls.listen(0,'127.0.0.1',resolve));
   const root='https://'+host+':'+(tls.address() as AddressInfo).port+'/grounding-api-redirect/';
   geminiFixture={candidates:[{groundingMetadata:{groundingChunks:[
    {web:{uri:root+'good',title:'Resolved title'}},{web:{uri:root+'blocked',title:'Keep the title'}},{web:{uri:'https://direct.example/',title:'Direct'}},
   ],groundingSupports:[{segment:{text:'Shared evidence.'},groundingChunkIndices:[0,1,100]},{segment:{text:'Extra evidence.'},groundingChunkIndices:[0]}]}}]};
   const found=await webSearch(memory(),'redirect',5,{...deps({gemini:'GKEY'}),guard:{...guard,resolveHost:hostname=>hostname===host?'127.0.0.1':undefined,ca:await readFile(certPath,'utf8')}});
   expect(found.results).toEqual([
    {title:'Resolved title',url:base+'/ddg/',snippet:'Shared evidence. Extra evidence.'},
    {title:'Keep the title',url:root+'blocked',snippet:'Shared evidence.'},
    {title:'Direct',url:'https://direct.example/',snippet:''},
   ]);
   expect(redirects).toEqual(expect.arrayContaining([{path:'/grounding-api-redirect/good',auth:''},{path:'/grounding-api-redirect/blocked',auth:''}]));
   expect(redirects).toHaveLength(2);expect(seen.some(item=>item.path==='/private')).toBe(false);
  }finally{await new Promise<void>(resolve=>tls.close(()=>resolve()));await rm(dir,{recursive:true,force:true});}
 });

 it('reads only API-key credentials of configured connections, never OAuth tokens',async()=>{
  const root=await mkdtemp(join(tmpdir(),'answer-keys-'));
  const write=async(id:string,row:unknown)=>{await mkdir(join(root,id),{recursive:true});await writeFile(join(root,id,'connection.json'),JSON.stringify(row));};
  await write('a',{providerId:'anthropic',status:'configured',profiles:[{credential:{type:'oauth',access:'OAUTH-TOKEN'}}]});
  await write('b',{providerId:'google',status:'configured',environment:{GEMINI_API_KEY:'  gkey  '}});
  await write('c',{providerId:'openai',status:'disconnected',profiles:[{credential:{type:'api_key',key:'OFF'}}]});
  await write('local',{providerId:'ollama',status:'configured',environment:{OLLAMA_API_KEY:'fixture-local-credential'}});
  const reader=connectionAnswerKeys(root);
  expect(await reader.ollama?.()).toBeUndefined();
  await write('cloud',{providerId:'ollama-cloud',status:'configured',environment:{OLLAMA_API_KEY:'fixture-cloud-credential'}});
  expect(await reader.ollama?.()).toBe('fixture-cloud-credential');
  expect(await reader.anthropic()).toBeUndefined();expect(await reader.gemini()).toBe('gkey');expect(await reader.openai()).toBeUndefined();
  await write('d',{providerId:'anthropic',status:'configured',profiles:[{credential:{type:'api_key',key:'sk-ant-x'}}]});
  expect(await reader.anthropic()).toBe('sk-ant-x');
 });
});
