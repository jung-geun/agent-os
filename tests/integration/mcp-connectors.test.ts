import {createHash,randomUUID} from 'node:crypto';
import {createServer,type Server as HttpServer} from 'node:http';
import {chmod,mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import Fastify,{type FastifyInstance} from 'fastify';
import {ZodError} from 'zod';
import {afterAll,afterEach,beforeAll,beforeEach,describe,expect,it,vi} from 'vitest';
import {Server} from '@modelcontextprotocol/sdk/server/index.js';
import {StreamableHTTPServerTransport} from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import {CallToolRequestSchema,ListToolsRequestSchema} from '@modelcontextprotocol/sdk/types.js';
import {AppError} from '@agent-os/contracts';
import {McpConnectorList,mcpConnectors,mcpConnectorScopes} from '@agent-os/contracts/mcp-connectors';
import {mcpToolPolicy} from '@agent-os/contracts/mcp-servers';
import {agentRoutePolicy} from '../../apps/control/src/agent-route-policy.ts';
import {cliTokenFile} from '@agent-os/contracts/local-cli';
import {registerCliRoutes} from '../../apps/control/src/cli-routes.ts';
import {ControlClient} from '../../scripts/agentos-cli/client.ts';
import {mcpConnectorCommand} from '../../scripts/agentos-cli/mcp-connectors.ts';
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
async function setup(options:McpConnectorOptions={},cli=false){
 dir=await mkdtemp(join(tmpdir(),'mcp-connectors-'));store=new PrivateStore(join(dir,'private'));await store.initialize();
 // A fake gog: accounts, version, the MCP help and --list-tools (echoing the flags it got, so the preview shows them).
 gogPath=join(dir,'gog');
 await writeFile(gogPath,['#!/bin/sh','case "$1" in',' --version) echo "v0.47.1-fake";;',` auth) echo '{"accounts":[{"email":"${FAKE_ACCOUNT}","services":["calendar","gmail"],"auth":"oauth"}]}';;`,
  ' mcp) for a in "$@"; do [ "$a" = "--help" ] && { echo "Usage: gog mcp"; exit 0; }; done',
  `  echo '{"tools":[{"name":"calendar_events","service":"calendar","risk":"read","description":"List events."}]}';;`,' *) exit 2;;','esac',''].join('\n'));
 await chmod(gogPath,0o755);
 service=new McpServerService(store,{...options.audit?{audit:options.audit}:{},...options.onError?{onError:options.onError}:{}});await service.start();
 connectors=new McpConnectors(store,service,{platform:'darwin',node:'/fake/bin/node',commands:{gog:gogPath,npx:'/fake/bin/npx',gcloud:null},...options});await connectors.start();
 app=Fastify();
 app.setErrorHandler((error,_request,reply)=>{
  if(error instanceof AppError)return reply.code(error.status).send({error:{code:error.code,message:error.message}});
  if(error instanceof ZodError)return reply.code(422).send({error:{code:'invalid_input',message:error.message}});
  return reply.code(500).send({message:String(error)});
 });
 registerMcpServerRoutes(app,{service,auth,origin:'http://127.0.0.1:4310'});
 registerMcpConnectorRoutes(app,{connectors,auth});
 if(cli){service.connectors=connectors;await registerCliRoutes(app,{agent:{} as never,settings:{} as never,store,controlPort:4310,mcpServers:service,mcpCallbackOrigin:'http://127.0.0.1:4310'});}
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
  expect(mcpConnectors.map(item=>item.id)).toEqual(['figma','sentry','supabase','linear','cloudflare','stripe','google-workspace','colab','adsense','google-ads','notion','gog','google-calendar','google-cloud','google-home','afterglow','apple-home']);
  const urls=mcpConnectors.flatMap(item=>item.variants.flatMap(variant=>variant.url?[variant.url]:[]));
  expect(urls).toEqual(['http://127.0.0.1:3845/mcp','https://mcp.sentry.dev/mcp','https://mcp.supabase.com/mcp','https://mcp.linear.app/mcp/readonly','https://mcp.cloudflare.com/mcp','https://mcp.stripe.com/',
   ...['gmail','drive','docs','sheets','slides','calendar','chat','tasks'].map(id=>`https://${id}mcp.googleapis.com/mcp/v1self`),'https://people.googleapis.com/mcp/v1','https://colaboratory.googleapis.com/mcp','https://adsense.googleapis.com/v2','https://mcp.notion.com/mcp' ,'https://calendarmcp.googleapis.com/mcp/v1','https://bigquery.googleapis.com/mcp','https://compute.googleapis.com/mcp','https://home.googleapis.com/mcp']);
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

 it('offers the Figma desktop alternative but refuses an approved-clients-only remote request',async()=>{
  const reply=await inject('POST','/api/mcp-connectors/figma/connect','owner',{variant:'remote'});
  expect(reply.statusCode).toBe(422);expect(reply.json().error.message).toMatch(/승인된 클라이언트.*데스크톱/);
  expect(service!.configured()).toHaveLength(0);
  const local=(await inject('POST','/api/mcp-connectors/figma/connect','owner',{variant:'desktop'})).json();
  expect(local).toMatchObject({login:false,server:{url:'http://127.0.0.1:3845/mcp',oauth:false,requireApproval:true}});
 });
 it('scopes Supabase to one test project in read-only mode',async()=>{
  const endpoint='/api/mcp-connectors/supabase/connect';
  expect((await inject('POST',endpoint,'owner',{variant:'remote',values:{projectRef:'not a project'}})).statusCode).toBe(422);
  const created=(await inject('POST',endpoint,'owner',{variant:'remote',values:{projectRef:'abcdefghijklmnopqrst'}})).json();
  expect(created).toMatchObject({login:true,server:{requireApproval:true,url:'https://mcp.supabase.com/mcp?read_only=true&project_ref=abcdefghijklmnopqrst'}});
 });
 it('validates a Workspace batch before creating distinct servers with independently selected scopes',async()=>{
  const endpoint='/api/mcp-connectors/google-workspace/connect-products';
  const products=[{variant:'gmail'},{variant:'drive',allowWrite:true},{variant:'people'}];
  expect((await inject('POST',endpoint,'owner',{products})).statusCode).toBe(422);
  await inject('PUT','/api/mcp-connectors/google-client','owner',{clientId:FAKE_GOOGLE_ID,clientSecret:FAKE_GOOGLE_SECRET});
  expect((await inject('POST',endpoint,'owner',{products:[{variant:'gmail'},{variant:'people',allowWrite:true}]})).statusCode).toBe(422);
  expect((await inject('POST',endpoint,'owner',{products:[{variant:'gmail'},{variant:'gmail'}]})).statusCode).toBe(422);
  expect(service!.configured()).toHaveLength(0);
  const reply=await inject('POST',endpoint,'owner',{products});expect(reply.statusCode).toBe(201);
  const saved=reply.json().connections;
  expect(saved.map((item:{login:boolean;server:{name:string}})=>[item.server.name,item.login])).toEqual([['workspace-gmail',true],['workspace-drive',true],['workspace-people',true]]);
  const meta=await privateFile('mcp-connectors.json'),scopes=(...names:string[])=>names.map(name=>'https://www.googleapis.com/auth/'+name);
  expect(Object.values(meta.servers).map(row=>(row as {scopes:string[]}).scopes)).toEqual([scopes('gmail.readonly'),scopes('drive.readonly','drive.file'),scopes('directory.readonly','userinfo.profile','contacts.readonly')]);
  const workspace=mcpConnectors.find(item=>item.id==='google-workspace')!;
  expect(workspace.variants.map(item=>mcpConnectorScopes(item,{}))).toEqual([
   scopes('gmail.readonly'),scopes('drive.readonly'),scopes('documents.readonly','drive.readonly'),scopes('spreadsheets.readonly','drive.readonly'),scopes('presentations.readonly','drive.readonly'),
   scopes('calendar.calendarlist.readonly','calendar.events.readonly','calendar.events.freebusy'),scopes('chat.spaces.readonly','chat.memberships.readonly','chat.messages.readonly'),scopes('tasks.readonly'),scopes('directory.readonly','userinfo.profile','contacts.readonly'),
  ]);
  expect(reply.body).not.toContain(FAKE_GOOGLE_SECRET);
  expect((await connectors!.list()).items.find(item=>item.id==='google-workspace')?.state).toBe('needs-login');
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
  const routes=[['GET','/api/mcp-connectors'],['POST','/api/mcp-connectors/:id/check'],['POST','/api/mcp-connectors/:id/connect'],['POST','/api/mcp-connectors/google-workspace/connect-products'],['POST','/api/mcp-connectors/servers/:id/finish'],['PUT','/api/mcp-connectors/google-client'],['DELETE','/api/mcp-connectors/google-client']] as const;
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


describe('new connector credential boundaries',()=>{
 afterEach(async()=>{vi.restoreAllMocks();vi.unstubAllGlobals();await teardown();});
 it('runs the CLI with the owner-only loopback routes and only sends the Google client through stdin',async()=>{
  await setup({},true);
  const ownerToken=(await store.get(cliTokenFile))!;
  const base='/api/cli/mcp/connectors';
  expect(agentRoutePolicy('PUT',base+'/google-client')).toBe('deny');
  const headers={host:'127.0.0.1:4310',authorization:'Bearer '+ownerToken};
  expect((await app!.inject({method:'GET',url:base,headers:{...headers,origin:'https://example.invalid'}})).statusCode).toBe(403);
  expect((await app!.inject({method:'GET',url:base,headers:{host:headers.host}})).statusCode).toBe(401);
  const call=async(method:string,path:string,schema:{parse(value:unknown):unknown},body?:object)=>{
   const reply=await app!.inject({method:method as 'GET'|'PUT'|'POST',url:path,headers,...body?{payload:body}:{}});
   expect(reply.statusCode).toBeLessThan(300);
   return schema.parse(reply.json());
  };
  vi.spyOn(ControlClient,'forHome').mockResolvedValue({client:{call},endpoint:{port:4310}} as never);
  const output:string[]=[],errors:string[]=[];
  const io={out:(value:string)=>output.push(value),err:(value:string)=>errors.push(value),tty:false,styled:false,colour:false,width:100,
   stdin:async()=>JSON.stringify({web:{client_id:FAKE_GOOGLE_ID,client_secret:FAKE_GOOGLE_SECRET}})};
  expect(await mcpConnectorCommand(['google-client'],{home:dir,io,json:true})).toBe(0);
  expect(await mcpConnectorCommand(['workspace','gmail','drive:write'],{home:dir,io,json:false})).toBe(0);
  expect(await mcpConnectorCommand(['list','Workspace'],{home:dir,io,json:false})).toBe(0);
  const combined=output.join('\n');expect(combined).toContain('http://127.0.0.1:4310/api/mcp/oauth/callback');expect(combined).toMatch(/workspace-gmail.*로그인 필요/);
  for(const secret of [ownerToken,FAKE_GOOGLE_ID,FAKE_GOOGLE_SECRET])expect(combined).not.toContain(secret);
  expect(errors).toEqual([]);
 });
 it('dynamically registers Linear with only read and honors its resource metadata',async()=>{
  await setup();
  const requests:{url:string;method:string;body:unknown}[]=[];
  vi.stubGlobal('fetch',vi.fn(async(url:URL|string,init?:RequestInit)=>{
   const address=new URL(String(url)),base='https://mcp.linear.app';
   requests.push({url:address.href,method:init?.method??'GET',body:init?.body});
   expect(address.origin).toBe(base);
   if(address.pathname.startsWith('/.well-known/oauth-protected-resource'))return Response.json({resource:base+'/mcp/readonly',authorization_servers:[base],scopes_supported:['read','write']});
   if(address.pathname==='/.well-known/oauth-authorization-server')return Response.json({issuer:base,authorization_endpoint:base+'/authorize',token_endpoint:base+'/token',registration_endpoint:base+'/register',response_types_supported:['code'],code_challenge_methods_supported:['S256']});
   if(address.pathname==='/register')return Response.json({...JSON.parse(String(init?.body)),client_id:'fake-linear-dynamic'});
   return new Response(null,{status:401});
  }));
  const created=await connectors!.connect('linear',{variant:'remote'});
  const start=await service!.oauthStart(created.server.id,'http://127.0.0.1:4310/api/mcp/oauth/callback');
  expect(new URL(start.authorizationUrl).searchParams.get('scope')).toBe('read');
  expect(requests.filter(request=>request.method==='POST').map(request=>[request.url,JSON.parse(String(request.body)).scope])).toEqual([['https://mcp.linear.app/register','read']]);
 });
 it('pins the Ads package and read-only YAML, checks ADC path without reading it, and gates all non-read tools',async()=>{
  const run=vi.fn(async(file:string)=>({code:0,stdout:file.endsWith('python3')?'Python 3.11.1':'1.7.2',stderr:''}));
  await setup({commands:{pipx:'/fake/bin/pipx',python3:'/fake/bin/python3'},run});
  const adcPath=join(dir,'adc.json'),secret='fake-ads-adc-sensitive-file-contents';
  await writeFile(adcPath,secret);
  const values={project:'demo-ads',adcPath,loginCustomerId:'1234567890'};
  expect((await connectors!.check('google-ads',{variant:'stdio',values})).requirements.map(item=>[item.id,item.ok])).toEqual([['pipx',true],['python',true],['adc',true]]);
  expect((await connectors!.check('google-ads',{variant:'stdio',values:{...values,adcPath:dir}})).ok).toBe(false);
  const result=await connectors!.connect('google-ads',{variant:'stdio',values});
  const server=service!.configured()[0]!;
  expect(server).toMatchObject({requireApproval:true,command:'/fake/bin/pipx',args:['run','--python','/fake/bin/python3','--spec','google-ads-mcp==0.0.7','google-ads-mcp'],env:{GOOGLE_CLOUD_PROJECT:'demo-ads',GOOGLE_APPLICATION_CREDENTIALS:adcPath,GOOGLE_ADS_LOGIN_CUSTOMER_ID:'1234567890'}});
  expect(JSON.stringify(result)).not.toContain(secret);expect(JSON.stringify(server)).not.toContain(secret);
  expect(JSON.stringify(server)).not.toContain('DEVELOPER_TOKEN');
  if(server.transport !== 'stdio')throw new Error('expected stdio');
  const config=await readFile(server.env.GOOGLE_ADS_MCP_TOOLS_CONFIG!,'utf8');
  expect(config).toBe('namespaces:\n  customers: true\n  search: true\n  metadata: true\n  labels: false\n  assets: false\n  criteria: false\n');
  expect(mcpToolPolicy({...server,requireApproval:false,toolPolicies:{campaign_update:'allow'}},'campaign_update')).toBe('approval');
  expect(run.mock.calls.every(([file])=>file==='/fake/bin/python3'||file==='/fake/bin/pipx')).toBe(true);
 });
 it('uses only the pinned Google endpoints, refreshes AdSense privately and handles 403 without echoing vendor data',async()=>{
  const audit:unknown[]=[],logs:unknown[]=[];
  await setup({audit:async(type,payload)=>{audit.push({type,payload});},onError:error=>{logs.push(String(error));}});
  const api='https://adsense.googleapis.com/v2',token1='fake-adsense-access-1',token2='fake-adsense-access-2',refresh='fake-adsense-refresh-81';
  const account='accounts/pub-1234567890123456',adClient=account+'/adclients/ca-pub-1234567890123456';
  const calls:{path:string;query:URLSearchParams;method:string}[]=[];
  let grants=0,denied=false;
  vi.stubGlobal('fetch',vi.fn(async(input:URL|string,init?:RequestInit)=>{
   const url=new URL(String(input));
   if(url.href==='https://oauth2.googleapis.com/token'){
    expect(init?.redirect).toBe('error');
    const body=new URLSearchParams(String(init?.body));
    expect(new Headers(init?.headers).get('authorization')).toMatch(/^Basic /);
    grants++;
    if(grants===1){expect(body.get('code')).toBe('fake-code');expect(body.get('code_verifier')).toBeTruthy();return Response.json({token_type:'Bearer',access_token:token1,refresh_token:refresh,expires_in:3600});}
    expect(body.get('grant_type')).toBe('refresh_token');expect(body.get('refresh_token')).toBe(refresh);
    return Response.json({token_type:'Bearer',access_token:token2,expires_in:3600});
   }
   expect(url.href.startsWith(api+'/')).toBe(true);
   expect(init?.redirect).toBe('error');
   const bearer=new Headers(init?.headers).get('authorization');
   if(bearer==='Bearer '+token1)return new Response(null,{status:401});
   expect(bearer).toBe('Bearer '+token2);
   calls.push({path:url.pathname,query:url.searchParams,method:init?.method??''});
   return denied?Response.json({error:refresh+' '+token2+' '+FAKE_GOOGLE_SECRET},{status:403}):Response.json({rows:[{value:'vendor data'}]});
  }));
  await connectors!.setGoogleClient({clientId:FAKE_GOOGLE_ID,clientSecret:FAKE_GOOGLE_SECRET});
  const {server,login}=await connectors!.connect('adsense',{variant:'builtin'});expect(login).toBe(true);
  expect((await connectors!.list()).items.find(item=>item.id==='adsense')?.state).toBe('needs-login');
  const authUrl=new URL((await service!.oauthStart(server.id,'http://127.0.0.1:4310/api/mcp/oauth/callback')).authorizationUrl);
  expect(authUrl.origin).toBe('https://accounts.google.com');expect(authUrl.searchParams.get('scope')).toBe('https://www.googleapis.com/auth/adsense.readonly');
  expect(authUrl.searchParams.get('code_challenge')).toBeTruthy();expect(authUrl.searchParams.get('access_type')).toBe('offline');
  expect((await service!.oauthFinish(authUrl.searchParams.get('state')!,'fake-code')).transport).toBe('http');
  const finish=await connectors!.finish(server.id);expect(finish.test.ok).toBe(true);expect(finish.test.tools.map(tool=>tool.policy)).toEqual(Array(7).fill('allow'));
  const connection=service!.runtime.get(server.id)!;
  const report={account,startDate:'2026-11-01',endDate:'2026-11-10',dimensions:['DATE','COUNTRY_CODE'],metrics:['ESTIMATED_EARNINGS','PAGE_VIEWS'],limit:25};
  const requests=[['list_accounts',{}],['list_sites',{account}],['list_ad_clients',{account}],['list_ad_units',{adClient}],['list_payments',{account}],['list_alerts',{account}],['generate_report',report]] as const;
  for(const [name,args] of requests){const result=await connection.call(name,args);expect(result.isError).not.toBe(true);expect(JSON.stringify(result)).toContain('신뢰할 수 없는');}
  expect(calls.map(item=>item.path)).toEqual(['/v2/accounts',...['sites','adclients','adclients/ca-pub-1234567890123456/adunits','payments','alerts','reports:generate'].map(item=>'/v2/'+account+'/'+item)]);
  expect(calls.every(item=>item.method==='GET')).toBe(true);
  const query=calls.at(-1)!.query;expect(query.getAll('dimensions')).toEqual(report.dimensions);expect(query.getAll('metrics')).toEqual(report.metrics);expect(query.get('startDate.year')).toBe('2026');expect(query.get('endDate.day')).toBe('10');expect(query.get('limit')).toBe('25');
  expect(grants).toBe(2);
  const reversed=await connection.call('generate_report',{...report,startDate:'2026-12-01'});expect(reversed.isError).toBe(true);expect(calls).toHaveLength(7);
  denied=true;
  const failure=await connection.call('list_sites',{account});expect(failure.isError).toBe(true);expect(JSON.stringify(failure)).toContain('접근이 거부');expect(grants).toBe(2);
  const view=JSON.stringify([failure,finish,service!.list(),await connectors!.list(),audit,logs]);
  for(const secret of [token1,token2,refresh,FAKE_GOOGLE_SECRET])expect(view).not.toContain(secret);
  expect(JSON.stringify(await privateFile('mcp-oauth.json'))).toContain(token2);
 });
});
