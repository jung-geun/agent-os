import {createHash,randomUUID} from 'node:crypto';
import {createServer,type Server as HttpServer} from 'node:http';
import {chmod,mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import Fastify,{type FastifyInstance} from 'fastify';
import {ZodError} from 'zod';
import {afterAll,afterEach,beforeAll,beforeEach,describe,expect,it} from 'vitest';
import {Server} from '@modelcontextprotocol/sdk/server/index.js';
import {StreamableHTTPServerTransport} from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import {CallToolRequestSchema,ListToolsRequestSchema} from '@modelcontextprotocol/sdk/types.js';
import {AppError} from '@agent-os/contracts';
import {McpConnectorList,mcpConnectors} from '@agent-os/contracts/mcp-connectors';
import {agentRoutePolicy} from '../../apps/control/src/agent-route-policy.ts';
import {PrivateStore} from '../../apps/control/src/config.ts';
import {afterglowMcpUrl,connectorToolPolicy,gogMcpArgs,McpConnectors,registerMcpConnectorRoutes,type McpConnectorOptions} from '../../apps/control/src/mcp-connectors.ts';
import {McpServerService,registerMcpServerRoutes} from '../../apps/control/src/mcp-servers.ts';

/*
 * MCP 커넥터 카탈로그 (apps/control/src/mcp-connectors.ts): every entry becomes the ordinary server it should, gog's arguments keep
 * writes off by default, Google servers log in with the owner's pre-registered OAuth client (a fake authorization server without
 * dynamic registration), default tool policies come from the tools' annotations, secrets never reach a response, and every route
 * is owner-only. All values are fake.
 */

const auth={ownerPrincipal:async(headers:Headers)=>who(headers),requireOwnerMutation:async(headers:Headers)=>who(headers)};
const who=(headers:Headers)=>{
 const kind=headers.get('x-who')??'';
 if(kind==='owner')return {kind:'owner' as const,id:'owner',permissions:['*'],prefixes:[]} as never;
 if(kind==='agent')return {kind:'agent' as const,id:'agent',permissions:[],prefixes:[]} as never;
 throw new AppError('unauthorized','login required',401);
};
const FAKE_NOTION='fake-notion-token-7f3a9c';
const FAKE_AFTERGLOW='fake-afterglow-pat-51d2e8';
const FAKE_GOOGLE_ID='fake-client-1234.apps.googleusercontent.com';
const FAKE_GOOGLE_SECRET='fake-google-secret-9b8c7d';
const FAKE_ACCOUNT='fake.user@example.invalid';

let dir='',store:PrivateStore,service:McpServerService|undefined,connectors:McpConnectors|undefined,app:FastifyInstance|undefined,gogPath='';
const inject=(method:'GET'|'POST'|'PUT'|'DELETE',url:string,whoIs:string|null,body?:unknown)=>app!.inject({method,url,headers:whoIs?{'x-who':whoIs}:{},...body!==undefined?{payload:body as object}:{}});
async function setup(options:McpConnectorOptions={}){
 dir=await mkdtemp(join(tmpdir(),'mcp-connectors-'));store=new PrivateStore(join(dir,'private'));await store.initialize();
 // A fake gog: accounts, version, the MCP help and --list-tools (echoing the flags it got, so the preview shows them).
 gogPath=join(dir,'gog');
 await writeFile(gogPath,['#!/bin/sh','case "$1" in',' --version) echo "v0.47.1-fake";;',` auth) echo '{"accounts":[{"email":"${FAKE_ACCOUNT}","services":["calendar","gmail"],"auth":"oauth"}]}';;`,
  ' mcp) for a in "$@"; do [ "$a" = "--help" ] && { echo "Usage: gog mcp"; exit 0; }; done',
  `  echo '{"tools":[{"name":"calendar_events","service":"calendar","risk":"read","description":"List events."}]}';;`,' *) exit 2;;','esac',''].join('\n'));
 await chmod(gogPath,0o755);
 service=new McpServerService(store);await service.start();
 connectors=new McpConnectors(store,service,{platform:'darwin',node:'/fake/bin/node',commands:{gog:gogPath,npx:'/fake/bin/npx',gcloud:null},...options});await connectors.start();
 app=Fastify();
 app.setErrorHandler((error,_request,reply)=>{
  if(error instanceof AppError)return reply.code(error.status).send({error:{code:error.code,message:error.message}});
  if(error instanceof ZodError)return reply.code(422).send({error:{code:'invalid_input',message:error.message}});
  return reply.code(500).send({message:String(error)});
 });
 registerMcpServerRoutes(app,{service,auth,origin:'http://127.0.0.1:4310'});
 registerMcpConnectorRoutes(app,{connectors,auth});
 await app.ready();
}
async function teardown(){await app?.close();app=undefined;await service?.close();service=undefined;connectors=undefined;await rm(dir,{recursive:true,force:true});}
const privateFile=async(name:string)=>JSON.parse(await readFile(join(dir,'private',name),'utf8'));

describe('pieces of the catalog',()=>{
 it('assembles gog mcp arguments: one account, chosen services, writes and Gmail sending off unless asked',()=>{
  expect(gogMcpArgs({account:FAKE_ACCOUNT,services:['calendar','drive']})).toEqual(['mcp','--account',FAKE_ACCOUNT,'--no-input','--wrap-untrusted','--allow-tool=calendar,drive','--readonly','--gmail-no-send']);
  expect(gogMcpArgs({account:FAKE_ACCOUNT,services:['gmail'],allowWrite:true})).toEqual(['mcp','--account',FAKE_ACCOUNT,'--no-input','--wrap-untrusted','--allow-tool=gmail','--allow-write','--gmail-no-send']);
  expect(gogMcpArgs({account:FAKE_ACCOUNT,services:['gmail','gmail'],allowWrite:true,allowGmailSend:true}).slice(-2)).toEqual(['--allow-write','--allow-gmail-send']);
  // Sending without writes is not possible: --readonly wins.
  expect(gogMcpArgs({account:FAKE_ACCOUNT,services:['gmail'],allowGmailSend:true}).slice(-2)).toEqual(['--readonly','--gmail-no-send']);
  expect(()=>gogMcpArgs({account:'--allow-write',services:['gmail']})).toThrow(/계정/);
  expect(()=>gogMcpArgs({account:FAKE_ACCOUNT,services:['photos']})).toThrow(/photos/);
  expect(()=>gogMcpArgs({account:FAKE_ACCOUNT,services:[]})).toThrow(/서비스/);
 });
 it('derives the Afterglow MCP address and the default tool policy from annotations',()=>{
  expect(afterglowMcpUrl('https://afterglow.example.invalid')).toBe('https://afterglow.example.invalid/api/v1/mcp');
  expect(afterglowMcpUrl('https://afterglow.example.invalid/custom/mcp')).toBe('https://afterglow.example.invalid/custom/mcp');
  expect(()=>afterglowMcpUrl('ftp://x.invalid')).toThrow();
  expect(()=>afterglowMcpUrl('https://user:pw@x.invalid')).toThrow();
  expect(connectorToolPolicy({readOnlyHint:true})).toBe('allow');
  expect(connectorToolPolicy({readOnlyHint:true,destructiveHint:true})).toBe('approval');
  expect(connectorToolPolicy({readOnlyHint:false})).toBe('approval');
  expect(connectorToolPolicy(undefined)).toBe('approval');
 });
 it('names every catalog entry the owner asked for, with the researched addresses and scopes',()=>{
  expect(mcpConnectors.map(item=>item.id)).toEqual(['notion','gog','google-calendar','google-cloud','google-home','afterglow','apple-home']);
  const urls=mcpConnectors.flatMap(item=>item.variants.flatMap(variant=>variant.url?[variant.url]:[]));
  expect(urls).toEqual(['https://mcp.notion.com/mcp','https://calendarmcp.googleapis.com/mcp/v1','https://bigquery.googleapis.com/mcp','https://compute.googleapis.com/mcp','https://home.googleapis.com/mcp']);
  expect(mcpConnectors.find(item=>item.id==='google-home')!.variants[0]!.scopes).toEqual(['https://www.googleapis.com/auth/home.platform.v2']);
 });
});

describe('catalog → stored servers',()=>{
 beforeEach(async()=>{await setup();});
 afterEach(async()=>{await teardown();});

 it('lists the entries with states; Apple Home only on macOS; nothing secret in the answer',async()=>{
  const listed=McpConnectorList.parse((await inject('GET','/api/mcp-connectors','owner')).json());
  expect(listed.items.map(item=>item.id)).toContain('apple-home');
  expect(listed.google).toEqual({configured:false,hasSecret:false,updatedAt:null});
  const cloud=listed.items.find(item=>item.id==='google-cloud')!;
  expect(cloud.state).toBe('missing');
  expect(cloud.variants.find(item=>item.id==='gcloud')!.missing).toEqual(['gcloud']);
  expect(listed.items.find(item=>item.id==='notion')!.state).toBe('not-connected');
  await teardown();await setup({platform:'linux'});
  expect(McpConnectorList.parse((await inject('GET','/api/mcp-connectors','owner')).json()).items.map(item=>item.id)).not.toContain('apple-home');
 });

 it('checks gog: version, accounts and a tool preview with the assembled flags',async()=>{
  const checked=(await inject('POST','/api/mcp-connectors/gog/check','owner',{variant:'stdio',values:{account:FAKE_ACCOUNT,services:['calendar']}})).json();
  expect(checked.ok).toBe(true);
  expect(checked.requirements.map((item:{id:string;ok:boolean})=>[item.id,item.ok])).toEqual([['gog',true],['gog-account',true]]);
  expect(checked.accounts).toEqual([{email:FAKE_ACCOUNT,services:['calendar','gmail'],auth:'oauth'}]);
  expect(checked.preview.command).toContain('--allow-tool=calendar');expect(checked.preview.command).toContain('--readonly');expect(checked.preview.command).toContain('--list-tools');
  expect(checked.preview.tools[0]).toMatchObject({name:'calendar_events',risk:'read'});
  const other=(await inject('POST','/api/mcp-connectors/gog/check','owner',{variant:'stdio',values:{account:'nobody@example.invalid'}})).json();
  expect(other.ok).toBe(false);expect(other.requirements[1].help).toMatch(/gog auth add nobody@example.invalid/);
  const cloud=(await inject('POST','/api/mcp-connectors/google-cloud/check','owner',{variant:'gcloud',values:{}})).json();
  expect(cloud.ok).toBe(false);
  expect(cloud.requirements.find((item:{id:string})=>item.id==='gcloud')).toMatchObject({ok:false,help:expect.stringMatching(/gcloud auth login/)});
  expect((await inject('POST','/api/mcp-connectors/google-cloud/connect','owner',{variant:'gcloud',values:{}})).statusCode).toBe(422);
 });

 it('builds each entry as an ordinary server, approval by default, remembered as made by the catalog',async()=>{
  const connect=async(id:string,body:unknown)=>{const reply=await inject('POST','/api/mcp-connectors/'+id+'/connect','owner',body);expect(reply.statusCode,reply.body).toBe(201);return reply.json();};
  const notion=await connect('notion',{variant:'remote'});
  expect(notion).toMatchObject({login:true,server:{name:'notion',transport:'http',url:'https://mcp.notion.com/mcp',oauth:true,requireApproval:true,auth:{state:'needs-login'}}});
  const notionToken=await connect('notion',{variant:'token',values:{token:FAKE_NOTION}});
  expect(notionToken).toMatchObject({login:false,server:{name:'notion-2',transport:'stdio',command:'/fake/bin/npx',args:['-y','@notionhq/notion-mcp-server'],env:[{name:'NOTION_TOKEN',configured:true},{name:'PATH',configured:true}]}});
  const gog=await connect('gog',{variant:'stdio',values:{account:FAKE_ACCOUNT,services:['gmail','calendar'],allowWrite:false,allowGmailSend:true}});
  expect(gog.server).toMatchObject({name:'gog',transport:'stdio',command:gogPath,args:['mcp','--account',FAKE_ACCOUNT,'--no-input','--wrap-untrusted','--allow-tool=gmail,calendar','--readonly','--gmail-no-send']});
  const calendar=await connect('google-calendar',{variant:'gog',values:{account:FAKE_ACCOUNT,services:['gmail'],allowWrite:true}});
  // The Calendar entry always uses only the calendar service, read-only.
  expect(calendar.server.args).toEqual(['mcp','--account',FAKE_ACCOUNT,'--no-input','--wrap-untrusted','--allow-tool=calendar','--readonly','--gmail-no-send']);
  expect((await inject('POST','/api/mcp-connectors/gog/connect','owner',{variant:'stdio',values:{account:'nobody@example.invalid'}})).statusCode).toBe(422);
  const afterglow=await connect('afterglow',{variant:'token',values:{url:'https://afterglow.example.invalid',token:FAKE_AFTERGLOW}});
  expect(afterglow.server).toMatchObject({name:'afterglow',label:'Afterglow · Afterglow MCP — 개인 액세스 토큰',transport:'http',url:'https://afterglow.example.invalid/api/v1/mcp',oauth:false,headers:[{name:'Authorization',configured:true}]});
  const afterglowOAuth=await connect('afterglow',{variant:'oauth',name:'afterglow-oauth',values:{url:'https://afterglow.example.invalid/api/v1/mcp'}});
  expect(afterglowOAuth.server).toMatchObject({name:'afterglow-oauth',oauth:true});
  const home=await connect('apple-home',{variant:'builtin'});
  expect(home.server).toMatchObject({transport:'stdio',command:'/fake/bin/node'});
  expect(home.server.args.at(-1)).toMatch(/mcp-builtin[/\\]apple-home\.ts$/);
  // Google servers wait for the owner's OAuth client.
  const google=await inject('POST','/api/mcp-connectors/google-home/connect','owner',{variant:'remote'});
  expect(google.statusCode).toBe(422);expect(google.json().error.message).toMatch(/Google OAuth 클라이언트/);
  // Secrets: in the private configuration only, never in an answer.
  const lists=[(await inject('GET','/api/mcp-servers','owner')).body,(await inject('GET','/api/mcp-connectors','owner')).body];
  for(const body of lists){expect(body).not.toContain(FAKE_NOTION);expect(body).not.toContain(FAKE_AFTERGLOW);}
  const stored=await privateFile('mcp-servers.json');
  expect(stored.servers.find((item:{name:string})=>item.name==='notion-2').env.NOTION_TOKEN).toBe(FAKE_NOTION);
  expect(stored.servers.find((item:{name:string})=>item.name==='afterglow').headers.Authorization).toBe('Bearer '+FAKE_AFTERGLOW);
  const meta=await privateFile('mcp-connectors.json');
  expect(Object.values(meta.servers).map(item=>(item as {connector:string;variant:string}).connector+'/'+(item as {variant:string}).variant).sort()).toEqual(['afterglow/oauth','afterglow/token','apple-home/builtin','gog/stdio','google-calendar/gog','notion/remote','notion/token']);
  expect(JSON.stringify(meta)).not.toContain(FAKE_NOTION);
  const view=McpConnectorList.parse((await inject('GET','/api/mcp-connectors','owner')).json());
  expect(view.items.find(item=>item.id==='notion')).toMatchObject({state:'needs-login',servers:[{name:'notion',variant:'remote',auth:'needs-login'},{name:'notion-2',variant:'token',auth:null}]});
  expect(view.items.find(item=>item.id==='gog')!.state).toBe('connected');
  // A server made by the catalog is edited and removed like any other; the catalog forgets it.
  expect((await inject('DELETE','/api/mcp-servers/'+gog.server.id,'owner')).statusCode).toBe(200);
  expect(McpConnectorList.parse((await inject('GET','/api/mcp-connectors','owner')).json()).items.find(item=>item.id==='gog')!.servers).toEqual([]);
 });

 it('refuses agents on every connector route, and they are all classified deny',async()=>{
  const routes=[['GET','/api/mcp-connectors'],['POST','/api/mcp-connectors/:id/check'],['POST','/api/mcp-connectors/:id/connect'],['POST','/api/mcp-connectors/servers/:id/finish'],['PUT','/api/mcp-connectors/google-client'],['DELETE','/api/mcp-connectors/google-client']] as const;
  for(const [method,url] of routes)expect(agentRoutePolicy(method,url),method+' '+url).toBe('deny');
  expect((await inject('GET','/api/mcp-connectors','agent')).statusCode).toBe(403);
  expect((await inject('POST','/api/mcp-connectors/notion/connect','agent',{variant:'remote'})).statusCode).toBe(403);
  expect((await inject('PUT','/api/mcp-connectors/google-client','agent',{clientId:FAKE_GOOGLE_ID,clientSecret:FAKE_GOOGLE_SECRET})).statusCode).toBe(403);
  expect((await inject('GET','/api/mcp-connectors',null)).statusCode).toBe(401);
  expect(service!.configured()).toEqual([]);
 });
});

describe('Google OAuth with the owner\'s pre-registered client, and Afterglow\'s address check',()=>{
 let http:HttpServer,base='';
 const codes=new Map<string,{challenge:string;redirect:string}>();
 const issued=new Set<string>();
 const seen={register:0,tokenAuth:[] as string[]};
 beforeAll(async()=>{
  http=createServer(async(request,response)=>{
   const url=new URL(request.url??'/','http://localhost');
   const json=(status:number,body:unknown)=>{response.writeHead(status,{'content-type':'application/json'}).end(JSON.stringify(body));};
   const body=async()=>{const chunks:Buffer[]=[];for await(const chunk of request)chunks.push(chunk as Buffer);return Buffer.concat(chunks).toString('utf8');};
   if(url.pathname==='/gone/api/v1/mcp')return json(404,{detail:'Not Found'});
   if(url.pathname==='/api/v1/mcp'){response.writeHead(401,{'www-authenticate':'Bearer'}).end();return;}
   if(url.pathname.startsWith('/.well-known/oauth-protected-resource'))return json(200,{resource:base+'/mcp',authorization_servers:[base],scopes_supported:['https://www.googleapis.com/auth/home.platform.v2','https://www.googleapis.com/auth/other']});
   // Like Google: no registration endpoint, confidential clients only.
   if(url.pathname==='/.well-known/oauth-authorization-server')return json(200,{issuer:base,authorization_endpoint:base+'/authorize',token_endpoint:base+'/token',response_types_supported:['code'],grant_types_supported:['authorization_code','refresh_token'],code_challenge_methods_supported:['S256'],token_endpoint_auth_methods_supported:['client_secret_post','client_secret_basic']});
   if(url.pathname==='/register'){seen.register++;return json(404,{error:'no registration'});}
   if(url.pathname==='/authorize'){
    if(url.searchParams.get('client_id')!==FAKE_GOOGLE_ID)return json(400,{error:'invalid_client'});
    const code='fake-code-'+randomUUID().slice(0,8);codes.set(code,{challenge:url.searchParams.get('code_challenge')!,redirect:url.searchParams.get('redirect_uri')!});
    response.writeHead(302,{location:url.searchParams.get('redirect_uri')+'?code='+code+'&state='+encodeURIComponent(url.searchParams.get('state')!)}).end();return;
   }
   if(url.pathname==='/token'){
    const form=new URLSearchParams(await body());
    const basic=/^Basic (.+)$/.exec(request.headers.authorization??'')?.[1];
    const [id,secret]=basic?Buffer.from(basic,'base64').toString('utf8').split(':').map(decodeURIComponent):[form.get('client_id'),form.get('client_secret')];
    seen.tokenAuth.push(basic?'basic':'post');
    if(id!==FAKE_GOOGLE_ID||secret!==FAKE_GOOGLE_SECRET)return json(401,{error:'invalid_client'});
    const entry=codes.get(form.get('code')!);codes.delete(form.get('code')!);
    if(!entry||createHash('sha256').update(form.get('code_verifier')??'').digest('base64url')!==entry.challenge)return json(400,{error:'invalid_grant'});
    const access='fake-google-access-'+randomUUID().slice(0,8);issued.add(access);
    return json(200,{access_token:access,token_type:'Bearer',expires_in:3600,refresh_token:'fake-google-refresh-'+randomUUID().slice(0,8)});
   }
   if(url.pathname==='/mcp'){
    const token=/^Bearer (.+)$/.exec(request.headers.authorization??'')?.[1];
    if(!token||!issued.has(token)){response.writeHead(401,{'www-authenticate':'Bearer resource_metadata="'+base+'/.well-known/oauth-protected-resource/mcp"'}).end();return;}
    const raw=await body();
    const transport=new StreamableHTTPServerTransport({sessionIdGenerator:undefined}),server=new Server({name:'fake-home',version:'1.0.0'},{capabilities:{tools:{}}});
    server.setRequestHandler(ListToolsRequestSchema,async()=>({tools:[
     {name:'list_devices',description:'List devices.',inputSchema:{type:'object',properties:{}},annotations:{readOnlyHint:true}},
     {name:'set_light',description:'Switch a light.',inputSchema:{type:'object',properties:{}},annotations:{readOnlyHint:false,destructiveHint:true}},
     {name:'plain',description:'No hints.',inputSchema:{type:'object',properties:{}}},
    ]}));
    server.setRequestHandler(CallToolRequestSchema,async()=>({content:[{type:'text',text:'ok'}]}));
    response.on('close',()=>{void transport.close();void server.close();});
    await server.connect(transport);
    await transport.handleRequest(request,response,raw?JSON.parse(raw):undefined);
    return;
   }
   response.writeHead(404).end();
  });
  await new Promise<void>(done=>http.listen(0,'127.0.0.1',()=>done()));
  base='http://127.0.0.1:'+(http.address() as {port:number}).port;
 });
 afterAll(async()=>{http.closeAllConnections();await new Promise(done=>http.close(done));});
 beforeEach(async()=>{await setup();});
 afterEach(async()=>{await teardown();});

 it('logs in with the owner\'s client and the connector\'s scopes, never registers, keeps the secret private, and sets policies from annotations',async()=>{
  // The client: the id and that a secret is stored are shown, the secret never.
  expect((await inject('PUT','/api/mcp-connectors/google-client','owner',{clientId:FAKE_GOOGLE_ID})).statusCode).toBe(422);
  const set=await inject('PUT','/api/mcp-connectors/google-client','owner',{clientId:FAKE_GOOGLE_ID,clientSecret:FAKE_GOOGLE_SECRET});
  expect(set.statusCode).toBe(200);expect(set.json()).toMatchObject({configured:true,hasSecret:true});
  expect(set.body).not.toContain(FAKE_GOOGLE_SECRET);
  // The same id without a secret keeps the stored one.
  expect((await inject('PUT','/api/mcp-connectors/google-client','owner',{clientId:FAKE_GOOGLE_ID})).statusCode).toBe(200);
  const listed=await inject('GET','/api/mcp-connectors','owner');
  expect(listed.body).not.toContain(FAKE_GOOGLE_SECRET);expect(listed.body).not.toContain(FAKE_GOOGLE_ID);
  expect(listed.json().items.find((item:{id:string})=>item.id==='google-home').variants[0].missing).toEqual([]);

  const connected=(await inject('POST','/api/mcp-connectors/google-home/connect','owner',{variant:'remote'})).json();
  expect(connected).toMatchObject({login:true,server:{name:'google-home',url:'https://home.googleapis.com/mcp',oauth:true}});
  // Point the stored server at the fake Google (the catalog entry stays attached to the server).
  const id=connected.server.id;
  const put=await inject('PUT','/api/mcp-servers/'+id,'owner',{name:'google-home',transport:'http',url:base+'/mcp',oauth:true,requireApproval:true});
  expect(put.statusCode,put.body).toBe(200);
  const started=await inject('POST','/api/mcp-servers/'+id+'/oauth/start','owner',{origin:'http://127.0.0.1:4310'});
  expect(started.statusCode,started.body).toBe(200);
  const authorization=new URL(started.json().authorizationUrl);
  expect(authorization.searchParams.get('client_id')).toBe(FAKE_GOOGLE_ID);
  expect(authorization.searchParams.get('scope')).toBe('https://www.googleapis.com/auth/home.platform.v2');
  expect(authorization.searchParams.get('access_type')).toBe('offline');
  expect(authorization.searchParams.get('prompt')).toBe('consent');
  expect(authorization.searchParams.get('redirect_uri')).toBe('http://127.0.0.1:4310/api/mcp/oauth/callback');
  expect(authorization.searchParams.get('client_secret')).toBeNull();
  const redirect=new URL((await fetch(authorization,{redirect:'manual'})).headers.get('location')!);
  const callback=await inject('GET','/api/mcp/oauth/callback'+redirect.search,'owner');
  expect(callback.statusCode,callback.body).toBe(200);
  expect(seen.register).toBe(0);
  expect(seen.tokenAuth.at(-1)).toBe('basic');
  const servers=await inject('GET','/api/mcp-servers','owner');
  expect(servers.json().items[0]).toMatchObject({auth:{state:'logged-in'}});
  expect(servers.body).not.toContain(FAKE_GOOGLE_SECRET);expect(servers.body).not.toContain('fake-google-access');
  // The client's values are never copied into the token store.
  const tokens=await readFile(join(dir,'private','mcp-oauth.json'),'utf8');
  expect(tokens).not.toContain(FAKE_GOOGLE_SECRET);expect(tokens).toContain('fake-google-access');

  // Connection test: read-only tools run freely, others wait for approval.
  const finished=await inject('POST','/api/mcp-connectors/servers/'+id+'/finish','owner',{});
  expect(finished.statusCode,finished.body).toBe(200);
  expect(finished.json()).toMatchObject({applied:3,test:{ok:true,server:{name:'fake-home'}}});
  const policies=Object.fromEntries(finished.json().test.tools.map((tool:{name:string;policy:string})=>[tool.name,tool.policy]));
  expect(policies).toEqual({list_devices:'allow',set_light:'approval',plain:'approval'});
  // The owner's own choice is kept on a second test.
  await inject('PUT','/api/mcp-servers/'+id,'owner',{name:'google-home',transport:'http',url:base+'/mcp',oauth:true,requireApproval:true,toolPolicies:{list_devices:'allow',set_light:'block',plain:'approval'}});
  expect((await inject('POST','/api/mcp-connectors/servers/'+id+'/finish','owner',{})).json()).toMatchObject({applied:0});
  expect(service!.configured()[0]!.toolPolicies.set_light).toBe('block');
  const {tools}=await service!.runTools({runId:'r1',sessionId:'s1',role:'main'});
  expect(tools.map(tool=>tool.name)).toContain('mcp__google-home__list_devices');
  expect(tools.map(tool=>tool.name)).not.toContain('mcp__google-home__set_light');

  // Another client: the old tokens no longer count. No client: logging in says what to do.
  await inject('PUT','/api/mcp-connectors/google-client','owner',{clientId:'fake-other-5678.apps.googleusercontent.com',clientSecret:'fake-other-secret'});
  expect((await inject('GET','/api/mcp-servers','owner')).json().items[0].auth.state).toBe('needs-login');
  expect((await inject('DELETE','/api/mcp-connectors/google-client','owner')).json()).toMatchObject({configured:false,hasSecret:false});
  const refused=await inject('POST','/api/mcp-servers/'+id+'/oauth/start','owner',{origin:'http://127.0.0.1:4310'});
  expect(refused.statusCode).toBe(422);expect(refused.json().error.message).toMatch(/Google OAuth 클라이언트/);
 },60000);

 it('keeps dynamic registration for other OAuth servers (no preset)',async()=>{
  await inject('PUT','/api/mcp-connectors/google-client','owner',{clientId:FAKE_GOOGLE_ID,clientSecret:FAKE_GOOGLE_SECRET});
  const created=(await inject('POST','/api/mcp-servers','owner',{name:'plain',transport:'http',url:base+'/mcp',oauth:true})).json();
  const started=await inject('POST','/api/mcp-servers/'+created.id+'/oauth/start','owner',{origin:'http://127.0.0.1:4310'});
  // The fake authorization server has no registration endpoint: an ordinary server tries to register and fails plainly.
  expect(started.statusCode).toBe(502);
  expect(started.body).not.toContain(FAKE_GOOGLE_ID);
 });

 it('checks an Afterglow address: 401 is fine, 404 means MCP is switched off there',async()=>{
  const ok=(await inject('POST','/api/mcp-connectors/afterglow/check','owner',{variant:'oauth',values:{url:base}})).json();
  expect(ok).toMatchObject({ok:true,requirements:[{id:'endpoint',ok:true}]});
  expect(ok.requirements[0].detail).toContain(base+'/api/v1/mcp');
  const off=(await inject('POST','/api/mcp-connectors/afterglow/check','owner',{variant:'token',values:{url:base+'/gone/api/v1/mcp'}})).json();
  expect(off).toMatchObject({ok:false,requirements:[{id:'endpoint',ok:false}]});
  expect(off.requirements[0].help).toMatch(/MCP 서비스가 꺼져/);
 });
});
