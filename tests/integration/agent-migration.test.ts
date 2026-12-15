import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {lstat,mkdir,mkdtemp,readdir,readFile,realpath,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import Fastify from 'fastify';
import {afterAll,beforeAll,describe,test} from 'vitest';
import {AppError,type Principal} from '@agent-os/contracts';
import {AutomationInput,AutomationPatch} from '@agent-os/contracts/automation';
import {McpServerInput} from '@agent-os/contracts/mcp-servers';
import {NativeDiscordUpdate} from '@agent-os/contracts/native-agent';
import {NativeSlackUpdate,NativeTelegramUpdate} from '@agent-os/contracts/native-chat-channels';
import {MigrationScan,MigrationApplyResult,type MigrationItem} from '@agent-os/contracts/agent-migration';
import {parseCredentialImport} from '../../packages/providers/src/credential-import.ts';
import {AgentMigrationService,type AgentMigrationDeps} from '../../apps/control/src/agent-migration.ts';
import {registerAgentMigrationRoutes} from '../../apps/control/src/agent-migration-routes.ts';
import {parseSkillMarkdown} from '../../apps/control/src/skill-workshop.ts';

/*
 * The OpenClaw / Hermes settings migration against fake homes in a temporary folder: scan (read-only preview), mapping of every
 * category to the AgentOS services (fakes that validate with the real schemas), apply, idempotency, conflicts, no secret in any
 * answer or in the ledger, and the source files unchanged (hash of every file, SQLite WAL and shared-memory files included).
 */

const owner:Principal={id:'owner-1',kind:'owner',permissions:['*'],prefixes:[]};
const secrets={
 discord:'discord-bot-token-SECRET-0123456789abcdef',telegram:'123456:ABCDEFGHIJKLMNOPQRSTUVWXYZsecret',openaiEnv:'sk-openai-env-fake-SECRET-abcdef1234567890',
 anthropic:'sk-ant-profile-fake-SECRET-1234567890abcdef',copilot:'ghu_SQLITE_TOKEN_SECRET_1234567890',mcpEnv:'mcp-env-SECRET-value-0987654321',
 hermesDiscord:'hermes-discord-token-SECRET-zyxwvutsrq',hermesAnthropic:'sk-ant-hermes-fake-SECRET-0987654321fedcba',hermesHeader:'Bearer hermes-mcp-SECRET-555',
};

let base:string,openclaw:string,hermes:string,privateDir:string,openDbs:DatabaseSync[]=[];

async function hashTree(root:string):Promise<Record<string,string>>{
 const out:Record<string,string>={};
 const walk=async(dir:string)=>{for(const entry of await readdir(dir,{withFileTypes:true})){const path=join(dir,entry.name);if(entry.isDirectory())await walk(path);else{const info=await lstat(path);out[path]=createHash('sha256').update(await readFile(path)).digest('hex')+':'+info.size+':'+info.mtimeMs;}}};
 await walk(root);return out;
}
async function put(path:string,content:string){await mkdir(join(path,'..'),{recursive:true});await writeFile(path,content,{mode:0o600});}
/** A WAL-mode database left open, so its -wal and -shm files exist the way a running OpenClaw leaves them. */
function walDatabase(path:string,setup:(db:DatabaseSync)=>void){const db=new DatabaseSync(path);db.exec('PRAGMA journal_mode=WAL');setup(db);openDbs.push(db);}

beforeAll(async()=>{
 base=await realpath(await mkdtemp(join(tmpdir(),'agentos-migration-test-')));
 openclaw=join(base,'openclaw');hermes=join(base,'hermes');privateDir=join(base,'agentos-private');
 await mkdir(privateDir,{recursive:true});
 const workspace=join(openclaw,'workspace');
 await put(join(openclaw,'openclaw.json'),`// JSON5 like the real file
{
 agents:{defaults:{workspace:${JSON.stringify(workspace)},model:{primary:'openai/gpt-x'}},entries:{ops:{workspace:${JSON.stringify(join(privateDir,'ws'))}}}},
 auth:{profiles:{'anthropic:manual':{provider:'anthropic',mode:'api_key'},'openai:gmail':{provider:'openai',mode:'oauth'}}},
 models:{providers:{openai:{apiKey:'\${OPENAI_API_KEY}'}}},
 channels:{
  discord:{enabled:true,token:'${secrets.discord}',allowFrom:['user:123456789012345678','*'],guilds:{'111111111111111111':{channels:{'222222222222222222':{allow:true,requireMention:true}}},'*':{requireMention:false}}},
  telegram:{botToken:'${secrets.telegram}',allowFrom:['987654321'],groups:{'-1001234567':{requireMention:false}}},
  whatsapp:{enabled:true},
 },
 mcp:{servers:{docs:{command:'uvx',args:['mcp-server-fetch'],env:{API_TOKEN:'${secrets.mcpEnv}'}},bridge:{command:'node',args:['/x/scripts/agentos-computer-mcp.ts']}}},
}`);
 await put(join(openclaw,'.env'),'OPENAI_API_KEY='+secrets.openaiEnv+'\n');
 await put(join(openclaw,'agents','main','agent','auth-profiles.json'),JSON.stringify({version:1,profiles:{'anthropic:manual':{type:'api_key',provider:'anthropic',key:secrets.anthropic},'openrouter:ref':{type:'api_key',provider:'openrouter',keyRef:{source:'env',provider:'default',id:'OPENROUTER_KEY'}}}}));
 await mkdir(join(openclaw,'agents','ops','agent'),{recursive:true});
 walDatabase(join(openclaw,'agents','ops','agent','openclaw-agent.sqlite'),db=>{
  db.exec('CREATE TABLE auth_profile_store (store_key TEXT PRIMARY KEY, store_json TEXT NOT NULL, updated_at INTEGER NOT NULL)');
  db.prepare('INSERT INTO auth_profile_store VALUES (?,?,?)').run('primary',JSON.stringify({version:1,profiles:{'github-copilot:default':{type:'token',provider:'github-copilot',token:secrets.copilot}}}),Date.now());
 });
 await mkdir(join(openclaw,'state'),{recursive:true});
 walDatabase(join(openclaw,'state','openclaw.sqlite'),db=>{
  db.exec('CREATE TABLE cron_jobs (store_key TEXT NOT NULL, job_id TEXT NOT NULL, job_json TEXT NOT NULL, sort_order INTEGER NOT NULL DEFAULT 0)');
  db.exec('CREATE TABLE channel_pairing_allow_entries (channel_key TEXT NOT NULL, account_id TEXT NOT NULL, entry TEXT NOT NULL, sort_order INTEGER NOT NULL, updated_at INTEGER NOT NULL)');
  db.prepare('INSERT INTO cron_jobs VALUES (?,?,?,?)').run('jobs','job-cmd',JSON.stringify({id:'job-cmd',name:'Disk cleanup',enabled:true,schedule:{kind:'every',everyMs:1_800_000},payload:{kind:'command',argv:['bash','-lc','echo "hi there"'],timeoutSeconds:60},delivery:{mode:'none'}}),1);
  db.prepare('INSERT INTO channel_pairing_allow_entries VALUES (?,?,?,?,?)').run('discord','default','234567890123456789',0,Date.now());
 });
 await put(join(openclaw,'cron','jobs.json'),JSON.stringify({version:1,jobs:[
  {id:'job-a',name:'Daily digest',enabled:true,schedule:{kind:'cron',expr:'30 9 * * *',tz:'Asia/Seoul'},payload:{kind:'agentTurn',message:'Summarize the news'},delivery:{mode:'announce',channel:'discord'}},
  {id:'job-hb',name:'heartbeat-main',enabled:true,schedule:{kind:'every',everyMs:1_800_000},payload:{kind:'heartbeat'}},
  {id:'job-at',name:'Once',enabled:true,schedule:{kind:'at',at:'2030-01-01T00:00:00Z'},payload:{kind:'agentTurn',message:'x'}},
 ]}));
 await put(join(workspace,'AGENTS.md'),'# Rules\n\nAlways answer in Korean.\n');
 await put(join(workspace,'SOUL.md'),'# Soul\n\nCalm and precise.\n');
 await put(join(workspace,'MEMORY.md'),'# Memory\n\nThe owner likes short answers.\n');
 await put(join(workspace,'memory','2026-01-01.md'),'Met the owner. Prefers dark mode.\n');
 await put(join(workspace,'memory','leak.md'),'temporary note api_key = "sk-'+'a'.repeat(40)+'"\n');
 await put(join(workspace,'skills','hello','SKILL.md'),'---\nname: hello-world\ndescription: Says hello to the user politely\n---\n\n# Hello\n\nGreet the user and ask how to help today.\n');
 await put(join(privateDir,'ws','AGENTS.md'),'private state must not be read\n');

 await put(join(hermes,'config.yaml'),['model:','  default: anthropic/claude-sonnet','mcp_servers:','  github:','    url: https://mcp.example.com/mcp','    headers:','      Authorization: "'+secrets.hermesHeader+'"','  agentos:','    command: node','    args: ["/x/agentos-computer-mcp.ts"]','telegram:','  allowed_chats: ""',''].join('\n'));
 await put(join(hermes,'.env'),'DISCORD_BOT_TOKEN='+secrets.hermesDiscord+'\nDISCORD_ALLOWED_USERS=555555555555555555,123456789012345678\nANTHROPIC_API_KEY='+secrets.hermesAnthropic+'\n');
 await put(join(hermes,'auth.json'),JSON.stringify({version:1,providers:{},credential_pool:{copilot:[{access_token:'pool-SECRET-token'}]}}));
 await put(join(hermes,'SOUL.md'),'# Hermes soul\n\nCurious.\n');
 await put(join(hermes,'memories','USER.md'),'The user is a developer.\n');
 await put(join(hermes,'skills','research','arxiv','SKILL.md'),'---\nname: arxiv\ndescription: Search arXiv papers and summarize them\n---\n\nSearch arXiv for the topic and summarize the top papers.\n');
 await put(join(hermes,'cron','jobs.json'),JSON.stringify({jobs:[
  {id:'h1',name:'Morning brief',prompt:'Brief me on arXiv',skills:['arxiv'],skill:'arxiv',schedule:{kind:'cron',expr:'0 8 * * *',display:'0 8 * * *'},enabled:true,deliver:'discord'},
  {id:'h2',name:'Script job',script:'x.py',no_agent:true,schedule:{kind:'interval',minutes:30},enabled:true},
 ]}));
});
afterAll(async()=>{for(const db of openDbs)db.close();await rm(base,{recursive:true,force:true});});

/* ------------------------------------------------------------------ fakes validating with the real schemas */
function fakes(){
 const memory=new Map<string,string>();
 const connections:{id:string;providerId:string;label:string;secret:string}[]=[];
 const discord={enabled:false,tokenSet:false,token:'',allowedUserIds:[] as string[],allowedChannels:[] as {guildId:string;channelId:string;requireMention:boolean}[]};
 const telegram={enabled:false,tokenSet:false,token:'',allowedUserIds:[] as string[],allowedChats:[] as {chatId:string;requireMention:boolean}[]};
 const slack={enabled:false,botTokenSet:false,appTokenSet:false,allowedUserIds:[] as string[],allowedChannels:[] as {channelId:string;requireMention:boolean}[]};
 const automations:{id:string;name:string;enabled:boolean;input:unknown}[]=[];
 const servers:{id:string;name:string;input:Record<string,unknown>}[]=[];
 const skills=new Map<string,{name:string;source:'import'|'manual'|'workshop';origin:string|null;content:string}>();
 const docs=new Map<string,{title:string;content:string}>();
 let next=0;const id=()=>'00000000-0000-4000-8000-'+String(++next).padStart(12,'0');
 const deps:Omit<AgentMigrationDeps,'store'|'protectedRoots'>={
  models:{
   connections:async()=>({items:connections.map(({secret:_secret,...item})=>item)}),
   importCredential:async(input)=>{
    const parsed=parseCredentialImport(input);
    const record=parsed.credential as {key?:string;token?:string};
    if(parsed.connectionId){const existing=connections.find(item=>item.id===parsed.connectionId);assert.ok(existing);existing.secret=record.key??record.token??'';return {id:existing.id};}
    const row={id:id(),providerId:parsed.providerId,label:parsed.label??parsed.providerId,secret:record.key??record.token??''};connections.push(row);return {id:row.id};
   },
  },
  discord:{status:()=>({...discord}),update:async(input)=>{const value=NativeDiscordUpdate.parse(input);if(value.token){discord.token=value.token;discord.tokenSet=true;}discord.enabled=value.enabled;discord.allowedUserIds=value.allowedUserIds;if(value.allowedChannels)discord.allowedChannels=value.allowedChannels;return discord;}},
  telegram:{status:()=>({...telegram}),update:async(input)=>{const value=NativeTelegramUpdate.parse(input);if(value.token){telegram.token=value.token;telegram.tokenSet=true;}telegram.enabled=value.enabled;telegram.allowedUserIds=value.allowedUserIds;if(value.allowedChats)telegram.allowedChats=value.allowedChats;return telegram;}},
  slack:{status:()=>({...slack}),update:async(input)=>{NativeSlackUpdate.parse(input);return slack;}},
  automations:{
   list:()=>({items:automations.map(item=>({id:item.id,name:item.name})),timezone:'Asia/Seoul'}),
   create:async(input)=>{const value=AutomationInput.parse(input);const row={id:id(),name:value.name,enabled:value.enabled,input:value};automations.push(row);return {id:row.id};},
   update:async(target,input)=>{const value=AutomationPatch.parse(input);const row=automations.find(item=>item.id===target)!;Object.assign(row,{input:{...row.input as object,...value},...value.name?{name:value.name}:{}});return row;},
  },
  skills:{
   named:async(name:string)=>{const skill=skills.get(name);return skill?{source:skill.source,origin:skill.origin,name} as never:undefined;},
   add:async(_principal:Principal,input:unknown,source:'manual'|'import'='manual',origin:string|null=null)=>{
    const value=input as {name:string;description:string;body:string;replace?:boolean};const existing=skills.get(value.name);
    if(existing&&!value.replace)throw new AppError('revision_conflict','같은 이름의 스킬이 이미 있습니다: '+value.name,409);
    skills.set(value.name,{name:value.name,source,origin,content:value.body});return {skill:{name:value.name} as never,replaced:!!existing};
   },
  },
  vault:{tool:async(name,args)=>{
   if(name==='history')return {records:[],hasMore:false};
   if(name==='doc_list')return {notes:[...docs].map(([path,doc])=>({path,title:doc.title}))};
   if(name==='doc_read')return {content:docs.get(String(args.path))?.content??''};
   if(name==='doc_write'){const path=String(args.path);if(docs.has(path))throw new AppError('revision_conflict','exists',409);docs.set(path,{title:String(args.title),content:String(args.content)});return {path};}
   throw new Error('unexpected vault tool '+name);
  }},
  mcp:{
   list:()=>({items:servers.map(item=>({id:item.id,name:item.name}))}),
   create:async(input)=>{const value=McpServerInput.parse(input);if(servers.some(item=>item.name===value.name))throw new AppError('conflict','dup',409);const row={id:id(),name:value.name,input:value as Record<string,unknown>};servers.push(row);return {id:row.id};},
   update:async(target,input)=>{const value=McpServerInput.parse(input);const row=servers.find(item=>item.id===target)!;row.input=value as Record<string,unknown>;return {id:row.id};},
  },
 };
 const store={get:async(key:string)=>memory.get(key),set:async(key:string,value:string)=>{memory.set(key,value);}};
 return {deps,store,memory,connections,discord,telegram,automations,servers,skills,docs};
}
const service=(f:ReturnType<typeof fakes>)=>new AgentMigrationService({...f.deps,store:f.store,protectedRoots:[privateDir],homes:{openclaw,hermes},home:base});
const items=(scan:MigrationScan)=>scan.sources.flatMap(source=>source.items);
const find=(scan:MigrationScan,id:string)=>{const item=items(scan).find(entry=>entry.id===id);assert.ok(item,'missing item '+id+' in '+items(scan).map(entry=>entry.id).join(', '));return item;};
const noSecrets=(text:string,where:string)=>{for(const [name,value] of Object.entries(secrets))assert.ok(!text.includes(value),where+' leaks '+name);assert.ok(!text.includes('pool-SECRET-token'),where+' leaks the Hermes pool token');};

describe('agent settings migration',()=>{
 test('scan is a read-only preview of both sources with a status for every item and no secret value',async()=>{
  const before=await hashTree(base);
  const f=fakes(),migration=service(f),scan=MigrationScan.parse(await migration.scan(owner));
  const text=JSON.stringify(scan);noSecrets(text,'scan');
  assert.deepEqual(scan.sources.map(source=>[source.source,source.detected]),[['openclaw',true],['hermes',true]]);
  assert.ok(!text.includes('private state must not be read'));
  assert.ok(scan.sources[0]!.warnings.some(line=>line.includes('비공개 상태')),'protected AgentOS state is refused as a source');
  // Credentials: profile store JSON, SQLite profile store, .env key (the ${OPENAI_API_KEY} provider key is the same one), SecretRef-only and config-only profiles.
  assert.equal(find(scan,'openclaw:credential:anthropic:anthropic:manual:main').status,'ready');
  assert.equal(find(scan,'openclaw:credential:github-copilot:github-copilot:default:ops').status,'ready');
  assert.equal(find(scan,'openclaw:credential:openai:env-openai_api_key').status,'ready');
  assert.ok(!items(scan).some(item=>item.id==='openclaw:credential:openai:config'),'models.providers key equal to the .env key is listed once');
  assert.match(find(scan,'openclaw:credential:openrouter:openrouter:ref:main').reason!,/SecretRef/);
  assert.equal(find(scan,'openclaw:credential:openai:gmail:profile').status,'unsupported');
  assert.ok(!items(scan).some(item=>item.id==='openclaw:credential:anthropic:manual:profile'),'a profile with a stored body is not listed twice');
  // Channels, with pairing entries from SQLite and the * wildcard left out.
  const discord=find(scan,'openclaw:channel:discord');
  assert.equal(discord.status,'ready');assert.equal(discord.secret,true);assert.match(discord.detail,/허용 사용자 2명/);assert.match(discord.detail,/채널 1개/);assert.match(discord.detail,/\*/);
  assert.equal(find(scan,'openclaw:channel:telegram').status,'ready');
  assert.equal(find(scan,'openclaw:channel:whatsapp').status,'unsupported');
  // Documents (credential-looking memory refused), cron jobs, skills, MCP, settings.
  assert.equal(find(scan,'openclaw:document:main:agents.md').status,'ready');
  assert.equal(find(scan,'openclaw:document:main:memory-2026-01-01.md').status,'ready');
  assert.equal(find(scan,'openclaw:document:main:memory-leak.md').status,'unsupported');
  assert.equal(find(scan,'openclaw:automation:job-a').status,'ready');
  assert.equal(find(scan,'openclaw:automation:job-cmd').status,'ready');
  assert.match(find(scan,'openclaw:automation:job-hb').reason!,/하트비트/);
  assert.equal(find(scan,'openclaw:automation:job-at').status,'unsupported');
  assert.equal(find(scan,'openclaw:skill:workspace-main:hello/SKILL.md').status,'ready');
  assert.equal(find(scan,'openclaw:mcp:docs').status,'ready');assert.equal(find(scan,'openclaw:mcp:docs').secret,true);
  assert.equal(find(scan,'openclaw:mcp:bridge').status,'unsupported');
  assert.equal(find(scan,'openclaw:setting:default-model').status,'unsupported');
  // Hermes.
  assert.equal(find(scan,'hermes:credential:anthropic:env-anthropic_api_key').status,'ready');
  assert.equal(find(scan,'hermes:credential:copilot:auth').status,'unsupported');
  assert.equal(find(scan,'hermes:channel:discord').status,'ready');
  assert.equal(find(scan,'hermes:document:root:soul.md').status,'ready');
  assert.equal(find(scan,'hermes:document:root:memories-user.md').status,'ready');
  assert.equal(find(scan,'hermes:automation:h1').status,'ready');
  assert.equal(find(scan,'hermes:automation:h2').status,'unsupported');
  assert.equal(find(scan,'hermes:skill:skills:research/arxiv/SKILL.md').status,'ready');
  assert.equal(find(scan,'hermes:mcp:github').status,'ready');assert.equal(find(scan,'hermes:mcp:agentos').status,'unsupported');
  assert.deepEqual(await hashTree(base),before,'the scan changed no source file (SQLite main, -wal and -shm included)');
  assert.equal(f.memory.size,0,'a scan writes nothing but may create the ledger salt in memory only');
 });

 test('apply maps every category, reports each item, is idempotent and leaves the sources unchanged',async()=>{
  const before=await hashTree(base);
  const f=fakes(),migration=service(f);
  const scan=await migration.scan(owner);
  const ready=items(scan).filter(item=>item.status==='ready'&&!item.id.startsWith('hermes:channel'));
  const first=MigrationApplyResult.parse(await migration.apply(owner,{items:ready.map(item=>({id:item.id,fingerprint:item.fingerprint}))}));
  noSecrets(JSON.stringify(first),'apply result');noSecrets([...f.memory.values()].join('\n'),'ledger');
  const failed=first.results.filter(item=>item.outcome==='failed');
  assert.deepEqual(failed,[],'no item failed');
  assert.equal(first.counts.imported,ready.length);
  // Credentials went through the real credential-import schema with the secret, under an owner-recognisable label.
  assert.deepEqual(f.connections.map(item=>[item.providerId,item.secret]).sort(),[['anthropic',secrets.anthropic],['anthropic',secrets.hermesAnthropic],['github-copilot',secrets.copilot],['openai',secrets.openaiEnv]].sort());
  // Channels saved switched off, with the allow lists and the guild channel.
  assert.equal(f.discord.token,secrets.discord);assert.equal(f.discord.enabled,false);
  assert.deepEqual(f.discord.allowedUserIds,['123456789012345678','234567890123456789']);
  assert.deepEqual(f.discord.allowedChannels,[{guildId:'111111111111111111',channelId:'222222222222222222',name:null,guildName:null,requireMention:true}]);
  assert.equal(f.telegram.token,secrets.telegram);assert.deepEqual(f.telegram.allowedChats,[{chatId:'-1001234567',title:null,requireMention:false}]);
  // Automations off, with schedule, action and notice mapped.
  const digest=f.automations.find(item=>item.name==='Daily digest (OpenClaw)')!.input as {enabled:boolean;trigger:unknown;action:unknown;notify:unknown};
  assert.equal(digest.enabled,false);assert.deepEqual(digest.trigger,{type:'cron',expr:'30 9 * * *',timezone:'Asia/Seoul',missed:'skip'});
  assert.deepEqual(digest.action,{type:'agent',prompt:'Summarize the news',sessionMode:'dedicated'});assert.deepEqual(digest.notify,{when:'always',target:'dm'});
  const cleanup=f.automations.find(item=>item.name==='Disk cleanup (OpenClaw)')!.input as {trigger:{expr:string};action:{command:string;timeoutSec:number}};
  assert.equal(cleanup.trigger.expr,'@every 30m');assert.equal(cleanup.action.command,`bash -lc 'echo "hi there"'`);assert.equal(cleanup.action.timeoutSec,60);
  const brief=f.automations.find(item=>item.name==='Morning brief (Hermes)')!.input as {action:{type:string;skill:string}};
  assert.equal(brief.action.type,'skill');assert.equal(brief.action.skill,'arxiv');
  // MCP: off, approval required, secret env value copied; the AgentOS bridge was not.
  const docs=f.servers.find(item=>item.name==='docs')!.input as {enabled:boolean;requireApproval:boolean;env:{name:string;value:string}[]};
  assert.equal(docs.enabled,false);assert.equal(docs.requireApproval,true);assert.deepEqual(docs.env,[{name:'API_TOKEN',value:secrets.mcpEnv}]);
  assert.equal((f.servers.find(item=>item.name==='github')!.input as {headers:{value:string}[]}).headers[0]!.value,secrets.hermesHeader);
  assert.ok(!f.servers.some(item=>item.name==='bridge'||item.name==='agentos'));
  // Skills and documents.
  assert.equal(f.skills.get('hello-world')?.origin,join(openclaw,'workspace','skills','hello','SKILL.md'));
  assert.ok(f.skills.has('arxiv'));
  assert.equal(parseSkillMarkdown('---\nname: x\ndescription: y\n---\nbody').name,'x');
  assert.ok([...f.docs.values()].some(doc=>doc.title==='OpenClaw main · AGENTS.md'&&doc.content.includes('Always answer in Korean.')));
  assert.ok(![...f.docs.values()].some(doc=>doc.content.includes('sk-aaaa')),'credential-looking memory was never written');

  // Running the same selection again changes nothing and says so per item.
  const rescan=await migration.scan(owner);
  for(const item of ready)assert.equal(find(rescan,item.id).status,'imported',item.id);
  const counts={connections:f.connections.length,automations:f.automations.length,servers:f.servers.length,docs:f.docs.size};
  const second=await migration.apply(owner,{items:ready.map(item=>({id:item.id}))});
  assert.equal(second.counts.already,ready.length);assert.equal(second.counts.imported,0);
  assert.deepEqual({connections:f.connections.length,automations:f.automations.length,servers:f.servers.length,docs:f.docs.size},counts);
  // A fresh service over the same ledger (a Control restart) still knows.
  assert.equal(find(await service(f).scan(owner),'openclaw:automation:job-a').status,'imported');
  assert.deepEqual(await hashTree(base),before,'apply changed no source file');
 });

 test('conflicts: skip, merge (both) and overwrite; unsupported and changed items are refused per item',async()=>{
  const f=fakes(),migration=service(f);
  const scan=await migration.scan(owner);
  await migration.apply(owner,{items:[{id:'openclaw:channel:discord'}]});
  const after=await migration.scan(owner),hermesDiscord=find(after,'hermes:channel:discord');
  assert.equal(hermesDiscord.status,'conflict');assert.deepEqual(hermesDiscord.conflictModes,['skip','overwrite','both']);
  const skipped=await migration.apply(owner,{items:[{id:hermesDiscord.id}]});
  assert.equal(skipped.results[0]!.outcome,'skipped');assert.equal(f.discord.token,secrets.discord);
  const merged=await migration.apply(owner,{items:[{id:hermesDiscord.id,conflict:'both'}]});
  assert.equal(merged.results[0]!.outcome,'imported');
  assert.equal(f.discord.token,secrets.discord,'merge keeps the AgentOS token');
  assert.deepEqual(f.discord.allowedUserIds,['123456789012345678','234567890123456789','555555555555555555']);
  assert.equal(find(await migration.scan(owner),hermesDiscord.id).status,'imported');
  // An automation of the same name that the migration did not make: conflict; overwrite replaces it in place.
  await f.deps.automations!.create({name:'Daily digest (OpenClaw)',enabled:true,trigger:{type:'cron',expr:'0 1 * * *',timezone:'UTC'},action:{type:'notify',message:'old'}},'owner');
  const digest=find(await migration.scan(owner),'openclaw:automation:job-a');
  assert.equal(digest.status,'conflict');
  const overwritten=await migration.apply(owner,{items:[{id:digest.id,conflict:'overwrite'}]});
  assert.equal(overwritten.results[0]!.outcome,'imported');assert.equal(f.automations.length,1);
  assert.deepEqual((f.automations[0]!.input as {action:unknown}).action,{type:'agent',prompt:'Summarize the news',sessionMode:'dedicated'});
  assert.equal((f.automations[0]!.input as {enabled:boolean}).enabled,true,'overwrite keeps the on/off state');
  // Same-name MCP server: both keeps the old one and adds a numbered name.
  await f.deps.mcp!.create({name:'docs',transport:'stdio',command:'other'});
  const both=await migration.apply(owner,{items:[{id:'openclaw:mcp:docs',conflict:'both'}]});
  assert.equal(both.results[0]!.outcome,'imported');assert.deepEqual(f.servers.map(item=>item.name),['docs','docs-2']);
  // Unsupported, unknown, stale fingerprint, a mode the item does not offer.
  const refused=await migration.apply(owner,{items:[{id:'openclaw:automation:job-hb'},{id:'openclaw:nope'},{id:'openclaw:automation:job-cmd',fingerprint:'0'.repeat(16)},{id:'openclaw:credential:openai:env-openai_api_key',fingerprint:find(scan,'openclaw:credential:openai:env-openai_api_key').fingerprint}]});
  assert.deepEqual(refused.results.map(item=>[item.id,item.outcome]),[['openclaw:credential:openai:env-openai_api_key','imported'],['openclaw:automation:job-hb','unsupported'],['openclaw:automation:job-cmd','failed'],['openclaw:nope','failed']]);
  noSecrets(JSON.stringify([skipped,merged,overwritten,both,refused]),'conflict results');
 });

 test('secrets omitted: allow lists only, marked so a later run can add the token; a changed source shows as a conflict',async()=>{
  const f=fakes(),migration=service(f);
  const result=await migration.apply(owner,{secrets:'omit',items:[{id:'hermes:channel:discord'},{id:'hermes:credential:anthropic:env-anthropic_api_key'},{id:'openclaw:mcp:docs'}]});
  assert.deepEqual(result.results.map(item=>[item.id,item.outcome]),[['hermes:credential:anthropic:env-anthropic_api_key','skipped'],['hermes:channel:discord','imported'],['openclaw:mcp:docs','imported']]);
  assert.equal(f.discord.tokenSet,false);assert.deepEqual(f.discord.allowedUserIds,['555555555555555555','123456789012345678']);
  assert.deepEqual((f.servers[0]!.input as {env:unknown[]}).env,[]);
  assert.equal(f.connections.length,0);
  const scan=await migration.scan(owner);
  assert.equal(find(scan,'hermes:channel:discord').status,'conflict');assert.match(find(scan,'hermes:channel:discord').reason!,/토큰 없이/);
  const token=await migration.apply(owner,{items:[{id:'hermes:channel:discord',conflict:'overwrite'}]});
  assert.equal(token.results[0]!.outcome,'imported');assert.equal(f.discord.token,secrets.hermesDiscord);
  // Change a source job after it was imported (fixture only): the next scan reports a conflict instead of re-importing silently.
  await migration.apply(owner,{items:[{id:'hermes:automation:h1'}]});
  const path=join(hermes,'cron','jobs.json'),original=await readFile(path,'utf8');
  try{
   await writeFile(path,original.replace('Brief me on arXiv','Brief me on bioRxiv'));
   const changed=find(await migration.scan(owner),'hermes:automation:h1');
   assert.equal(changed.status,'conflict');assert.match(changed.reason!,/바뀌었습니다/);
  }finally{await writeFile(path,original);}
 });

 test('routes: owner session for the scan, owner CSRF for apply, delegated and agent credentials refused',async()=>{
  const f=fakes(),migration=service(f),app=Fastify();
  let principal:Principal=owner;
  app.setErrorHandler((error,_request,reply)=>reply.code(error instanceof AppError?error.status:500).send({error:{code:error instanceof AppError?error.code:'internal'}}));
  registerAgentMigrationRoutes(app,{migration,auth:{
   ownerPrincipal:async()=>principal,
   requireOwnerMutation:async headers=>{if(headers.get('x-csrf-token')!=='csrf')throw new AppError('forbidden','csrf',403);return principal;},
  }});
  try{
   const scan=await app.inject({url:'/api/agent-migration/scan'});
   assert.equal(scan.statusCode,200);assert.equal(scan.headers['cache-control'],'no-store');noSecrets(scan.body,'scan route');
   const item:MigrationItem=find(scan.json(),'openclaw:skill:workspace-main:hello/SKILL.md');
   assert.equal((await app.inject({method:'POST',url:'/api/agent-migration/apply',payload:{items:[{id:item.id}]}})).statusCode,403);
   assert.equal((await app.inject({method:'POST',url:'/api/agent-migration/apply',headers:{'x-csrf-token':'csrf'},payload:{items:[]}})).statusCode,422);
   const applied=await app.inject({method:'POST',url:'/api/agent-migration/apply',headers:{'x-csrf-token':'csrf'},payload:{items:[{id:item.id,fingerprint:item.fingerprint}]}});
   assert.equal(applied.statusCode,200);assert.equal(applied.json().results[0].outcome,'imported');
   principal={...owner,delegated:true};
   assert.equal((await app.inject({url:'/api/agent-migration/scan'})).statusCode,403);
   principal={id:'agent-1',kind:'agent',permissions:['*'],prefixes:[]};
   assert.equal((await app.inject({url:'/api/agent-migration/scan'})).statusCode,403);
  }finally{await app.close();}
 });
});
