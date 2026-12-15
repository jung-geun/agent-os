import {readFile} from 'node:fs/promises';
import {createServer,type Server} from 'node:http';
import type {AddressInfo} from 'node:net';
import {afterAll,beforeAll,beforeEach,describe,expect,it} from 'vitest';
import {guardedFetch,isBlockedAddress} from '../../apps/control/src/native-web-guard.ts';
import {htmlToText} from '../../apps/control/src/native-web-extract.ts';
import {clearSearchCache,parseDuckDuckGo,readWebSearchConfig,updateWebSearchConfig,webSearchStatus} from '../../apps/control/src/native-web-search.ts';
import {webFetchTool,webSearchTool,webToolSet} from '../../apps/control/src/native-web-tools.ts';

const page=`<!doctype html><html><head><title>Hello &amp; Welcome</title><style>body{color:red}</style><script>alert('x')</script></head>
<body><nav><a href="/menu">MENU-ITEM</a></nav><header>top</header>
<main><h1>Main Heading</h1><p>First <b>paragraph</b> with a <a href="/local">local link</a> and an <a href="https://other.example.net/x#frag">outside link</a>.</p>
<ul><li>one</li><li>two &lt;3</li></ul><pre>line1
  line2</pre><p>${'filler text '.repeat(30)}</p></main><footer>FOOTER-TEXT</footer><script>track()</script></body></html>`;
const fixture=await readFile(new URL('./fixtures/ddg-results.html',import.meta.url),'utf8');

describe('SSRF guard',()=>{
 it('classifies addresses',()=>{
  for(const blocked of ['127.0.0.1','10.1.2.3','172.16.0.1','172.31.255.255','192.168.1.1','169.254.169.254','100.64.0.1','0.0.0.0','224.0.0.1','::1','::','fe80::1','fc00::1','fd12::1','::ffff:127.0.0.1','::ffff:7f00:1','::ffff:a00:1','64:ff9b::a00:1','2002:7f00:1::1','ff02::1','not-an-ip'])expect(isBlockedAddress(blocked),blocked).toBe(true);
  for(const open of ['8.8.8.8','1.1.1.1','172.32.0.1','93.184.216.34','2606:4700:4700::1111','::ffff:808:808'])expect(isBlockedAddress(open),open).toBe(false);
 });
 it('refuses private, loopback, metadata and non-http targets',async()=>{
  for(const url of ['http://127.0.0.1:9/','http://localhost:9/','http://[::1]:9/','http://[::ffff:127.0.0.1]:9/','http://10.0.0.5/','http://169.254.169.254/latest/meta-data/','http://2130706433/','http://0x7f.1/','http://0/'])
   await expect(guardedFetch(url),url).rejects.toMatchObject({status:403});
  await expect(guardedFetch('file:///etc/passwd')).rejects.toMatchObject({status:422});
  await expect(guardedFetch('ftp://example.com/')).rejects.toMatchObject({status:422});
  await expect(guardedFetch('http://user:pw@example.com/')).rejects.toMatchObject({status:422});
 });
});

describe('web tools against a local server',()=>{
 let server:Server,base:string;const hits:Record<string,number>={};
 const guard={allowAddress:(address:string)=>address==='127.0.0.1'};
 beforeAll(async()=>{
  server=createServer((request,response)=>{
   const url=new URL(request.url!,'http://x');hits[url.pathname]=(hits[url.pathname]??0)+1;
   const send=(status:number,type:string,body:string|Buffer,headers:Record<string,string>={})=>{response.writeHead(status,{'content-type':type,...headers});response.end(body);};
   if(url.pathname==='/page')return send(200,'text/html; charset=utf-8',page);
   if(url.pathname==='/json')return send(200,'application/json',JSON.stringify({a:1,b:[1,2]}));
   if(url.pathname==='/text')return send(200,'text/plain','x'.repeat(5000));
   if(url.pathname==='/pdf')return send(200,'application/pdf','%PDF-1.4 binary');
   if(url.pathname==='/bin')return send(200,'application/octet-stream','abc');
   if(url.pathname==='/to-private')return send(302,'text/plain','',{location:'http://169.254.169.254/latest/meta-data/'});
   if(url.pathname==='/to-loopback-other')return send(302,'text/plain','',{location:'http://127.0.0.2:1/'});
   if(url.pathname==='/to-file')return send(302,'text/plain','',{location:'file:///etc/passwd'});
   if(url.pathname==='/loop')return send(302,'text/plain','',{location:'/loop'});
   if(url.pathname==='/hop')return send(302,'text/plain','',{location:'/page'});
   if(url.pathname==='/huge')return send(200,'text/plain','y'.repeat(2000));
   if(url.pathname==='/ddg/')return send(200,'text/html',fixture);
   if(url.pathname==='/brave'){hits.braveKey=request.headers['x-subscription-token']==='BKEY'?1:0;return send(200,'application/json',JSON.stringify({web:{results:[{title:'Brave <b>one</b>',url:'https://b.example/1',description:'desc'}]}}));}
   if(url.pathname==='/tavily'){return send(200,'application/json',JSON.stringify({results:[{title:'Tavily one',url:'https://t.example/1',content:'tavily content'}]}));}
   if(url.pathname==='/searx/search')return send(200,'application/json',JSON.stringify({results:[{title:'Searx one',url:'https://s.example/1',content:'searx content'}]}));
   send(404,'text/plain','nope');
  });
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));base='http://127.0.0.1:'+(server.address() as AddressInfo).port;
 });
 afterAll(()=>new Promise<void>(resolve=>server.close(()=>resolve())));
 beforeEach(()=>{clearSearchCache();for(const key of Object.keys(hits))delete hits[key];});
 const memory=()=>{const map=new Map<string,string>();return {get:async(name:string)=>map.get(name),set:async(name:string,value:string)=>{map.set(name,value);}};};

 it('blocks a redirect that leads to a private, other-loopback or file address, and endless redirects',async()=>{
  await expect(guardedFetch(base+'/to-private',guard)).rejects.toMatchObject({status:403});
  await expect(guardedFetch(base+'/to-loopback-other',guard)).rejects.toMatchObject({status:403});
  await expect(guardedFetch(base+'/to-file',guard)).rejects.toMatchObject({status:422});
  await expect(guardedFetch(base+'/loop',guard)).rejects.toMatchObject({status:422});
  const followed=await guardedFetch(base+'/hop',guard);
  expect(followed).toMatchObject({status:200,redirects:1,url:base+'/page'});
  // Without the test allowance the very first hop (loopback) is refused.
  await expect(guardedFetch(base+'/page')).rejects.toMatchObject({status:403});
 });
 it('reaches a host name (not an IP literal) through the pinned lookup, as real sites do',async()=>{
  // A host name goes through the lookup hook; Node asks it with {all:true} (autoSelectFamily).
  // localhost may resolve to ::1 first, so this server listens dual-stack and both loopbacks are allowed.
  const dual=createServer((_request,response)=>{response.writeHead(200,{'content-type':'text/plain'});response.end('named ok');});
  await new Promise<void>(resolve=>dual.listen(0,'::',resolve));
  try{
   const port=(dual.address() as AddressInfo).port;
   const response=await guardedFetch('http://localhost:'+port+'/x',{allowAddress:(address:string)=>address==='127.0.0.1'||address==='::1'});
   expect(response.status).toBe(200);
   expect(response.body.toString('utf8')).toBe('named ok');
  }finally{await new Promise<void>(resolve=>dual.close(()=>resolve()));}
 });
 it('caps the body at maxBytes',async()=>{
  const response=await guardedFetch(base+'/huge',{...guard,maxBytes:500});
  expect(response.truncated).toBe(true);expect(response.body.length).toBe(500);
 });

 it('extracts readable text from HTML',()=>{
  const result=htmlToText(page,'https://site.example/dir/');
  expect(result.title).toBe('Hello & Welcome');
  expect(result.text).toContain('# Main Heading');
  expect(result.text).toContain('First **paragraph** with a [local link](https://site.example/local) and an [outside link](https://other.example.net/x).');
  expect(result.text).toContain('- one');expect(result.text).toContain('- two <3');
  expect(result.text).toContain('```\nline1\n  line2\n```');
  for(const gone of ['MENU-ITEM','FOOTER-TEXT','alert','color:red','track()'])expect(result.text).not.toContain(gone);
  expect(result.links.map(link=>link.url)).toEqual(['https://site.example/local','https://other.example.net/x']);
 });
 it('web_fetch: html with sources, json, text limits, pdf and binary',async()=>{
  const tool=webFetchTool({guard});
  const html=await tool.execute('1',{url:base+'/page'} as never);
  expect((html.content[0] as {text:string}).text).toContain('# Main Heading');
  expect(html.details).toMatchObject({status:200,contentType:'text/html',sources:{page:{url:base+'/page',title:'Hello & Welcome'},links:[{url:'https://other.example.net/x',title:'outside link'}]}});
  const json=await tool.execute('2',{url:base+'/json'} as never);
  expect((json.content[0] as {text:string}).text).toContain('"a": 1');
  const text=await tool.execute('3',{url:base+'/text',maxChars:1000} as never);
  expect((text.content[0] as {text:string}).text).toContain('생략');expect(text.details).toMatchObject({truncated:true});
  expect((await tool.execute('4',{url:base+'/pdf'} as never)).content[0]).toMatchObject({text:expect.stringContaining('PDF는 지원하지 않습니다')});
  expect((await tool.execute('5',{url:base+'/bin'} as never)).content[0]).toMatchObject({text:expect.stringContaining('지원하지 않는 콘텐츠')});
  const missing=await tool.execute('6',{url:base+'/missing'} as never);expect(missing.isError).toBe(true);
  await expect(webFetchTool({}).execute('7',{url:base+'/page'} as never)).rejects.toMatchObject({status:403});
 });

 it('parses the saved DuckDuckGo fixture, skipping ads and non-http links',()=>{
  expect(parseDuckDuckGo(fixture)).toEqual([
   {title:'First Result & more',url:'https://example.com/one?a=1&b=2',snippet:'The first snippet says "hello" to you.'},
   {title:'Second result',url:'https://docs.example.org/two',snippet:'Second snippet text.'},
  ]);
 });
 it('web_search falls back to DuckDuckGo, names the backend and caches identical queries for 10 minutes',async()=>{
  const store=memory(),tool=webSearchTool({store,search:{endpoints:{duckduckgo:base+'/ddg/'},guard}});
  const first=await tool.execute('1',{query:'AgentOS Test'} as never);
  const text=(first.content[0] as {text:string}).text;
  expect(text).toContain('DuckDuckGo(HTML)');expect(text).toContain('https://example.com/one?a=1&b=2');expect(text).toContain('Second snippet text.');
  expect(first.details).toMatchObject({backend:'duckduckgo',cached:false,count:2,sources:{page:null,links:[{url:'https://example.com/one?a=1&b=2'},{url:'https://docs.example.org/two'}]}});
  const second=await tool.execute('2',{query:'  agentos test '} as never);
  expect((second.content[0] as {text:string}).text).toContain('(캐시)');
  expect(hits['/ddg/']).toBe(1);
 });
 it('uses Brave, Tavily or SearXNG when configured, and never reveals keys',async()=>{
  const store=memory(),search={endpoints:{brave:base+'/brave',tavily:base+'/tavily'},guard};
  await updateWebSearchConfig(store,{braveKey:'BKEY'});
  expect(((await webSearchTool({store,search}).execute('1',{query:'q1'} as never)).content[0] as {text:string}).text).toContain('Brave Search');
  expect(hits.braveKey).toBe(1);
  await updateWebSearchConfig(store,{provider:'tavily',tavilyKey:'TKEY'});
  const tavily=await webSearchTool({store,search}).execute('2',{query:'q1'} as never);
  expect(tavily.details).toMatchObject({backend:'tavily'});
  await updateWebSearchConfig(store,{provider:'auto',braveKey:null,tavilyKey:null,searxngUrl:base+'/searx'});
  const searx=await webSearchTool({store,search}).execute('3',{query:'q1'} as never);
  expect(searx.details).toMatchObject({backend:'searxng'});
  const status=webSearchStatus(await readWebSearchConfig(store));
  expect(JSON.stringify(status)).not.toContain('KEY');expect(status).toMatchObject({braveKey:'없음',tavilyKey:'없음',searxngUrl:'설정됨',backend:'searxng'});
 });
 it('offers session_search to the main agent only',()=>{
  const names=(role:'main'|'task'|'coding')=>webToolSet({store:memory(),db:{} as never,role,sessionId:'s'}).map(tool=>tool.name);
  expect(names('main')).toEqual(['web_search','web_fetch','session_search']);
  expect(names('task')).toEqual(['web_search','web_fetch']);expect(names('coding')).toEqual(['web_search','web_fetch']);
 });
});
