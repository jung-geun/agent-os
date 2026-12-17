import {randomBytes} from 'node:crypto';
import {execFile} from 'node:child_process';
import {join} from 'node:path';
import {arch,platform,release} from 'node:os';
import {promisify} from 'node:util';
import {AppError,type Principal} from '@agent-os/contracts';
import {
 AgentVaultWikiLint,
 type AgentVaultEmbedJob,type AgentVaultEmbedStatus,type AgentVaultEmbedding,type AgentVaultNeuralEngine,type AgentVaultWikiLintStatus,
} from '@agent-os/contracts/agent-vault-update';
import {agentProject} from './native-memory.ts';
import {embeddingOf} from './agent-vault-service.ts';
import {compareVersions} from './agent-vault-updater.ts';

/*
 * Agent Vault 1.4/1.5 upkeep the owner starts from the Vault app (docs/agent-vault.md):
 *  - re-embedding: `vault-cli memory embed` for global memory and every project, in the background with progress. Since 1.4.0 `auto`
 *    embedding search ranks by embedding only when every active knowledge memory in the scope has a vector, and 1.5.0 may pick another
 *    model, so after an update this fills the vectors again. It runs the skill's CLI as its own process over the same vault and home
 *    the MCP client uses (SQLite handles the two writers), at most 5000 memories per call and 20 calls per scope;
 *  - the wiki lint (MCP `tidy` with `wiki`, report only, 1.4.0+): the last result is kept for the checks area;
 *  - the Neural Engine embedding server of 1.5.0 (integrations/coreai-embed, macOS 27+ on Apple silicon): advice only, never installed.
 */
const run=promisify(execFile);
type Row=Record<string,unknown>;
const lintFile='agent-vault-wiki-lint.json';
const message=(error:unknown)=>{
 const text=error instanceof Error?error.message:String(error);
 const stderr=typeof (error as {stderr?:unknown})?.stderr==='string'?(error as {stderr:string}).stderr:'';
 return ((stderr.trim()||text).replace(/\s+/g,' ')).slice(-600);
};

/** What maintenance needs from the vault client: tool calls, the bundle and folders, and the version its server reported. */
export interface MaintenanceVault {tool(name:string,args?:Record<string,unknown>):Promise<Row>;readonly bundle:string;readonly vaultPath:string;readonly version:string|null}
export interface AgentVaultMaintenanceDeps {
 vault:MaintenanceVault|undefined;
 /** The vault's own HOME (`<home>/native-agent/vault-home`), as the MCP client runs it. */
 homePath:string;
 store:{get(name:string):Promise<string|undefined>;set(name:string,value:string):Promise<void>};
 /** The bundle is being replaced: no embedding run starts then. */
 updating?:(()=>boolean)|undefined;
 now?:(()=>Date)|undefined;
 /** Tests: the CLI runner (args after `vault-cli.mjs`) → stdout. */
 cli?:((args:string[])=>Promise<string>)|undefined;
 /** Tests: the machine (default this one). */
 machine?:{platform:string;arch:string;darwin:number}|undefined;
}

/** macOS major version from the Darwin kernel major (Darwin 25 is macOS 26; earlier ones are 10.x/11–15 and do not matter here). */
export function macosMajor(darwin:number){return darwin>=25?darwin+1:darwin>=20?darwin-9:10;}

export class AgentVaultMaintenance {
 private job:AgentVaultEmbedJob|undefined;
 private running:Promise<void>|undefined;
 private lint:AgentVaultWikiLint|null|undefined;
 constructor(private readonly deps:AgentVaultMaintenanceDeps){}
 private now(){return this.deps.now?.()??new Date();}
 /** "임베딩 다시 만들기" while it runs (the updater waits for it), else null. */
 busy(){return this.running?'임베딩 다시 만들기':null;}
 private owner(principal:Principal){if(principal.kind!=='owner'||principal.delegated)throw new AppError('forbidden','Agent Vault 관리는 소유자만 할 수 있습니다.',403);}
 private vault(){if(!this.deps.vault)throw new AppError('agent_vault_missing','Agent Vault가 설치되어 있지 않습니다. 상태 탭에서 설치하세요.',503);return this.deps.vault;}

 private async cli(args:string[]):Promise<string>{
  if(this.deps.cli)return this.deps.cli(args);
  const vault=this.vault();
  const {stdout}=await run(process.execPath,[join(vault.bundle,'bin','vault-cli.mjs'),...args,'--path',vault.vaultPath],{cwd:vault.vaultPath,timeout:15*60_000,maxBuffer:4*1024*1024,
   env:{PATH:process.env.PATH??'',HOME:this.deps.homePath,OMP_VAULT_PATH:vault.vaultPath,AGENT_VAULT_HARNESS:'generic',AGENT_VAULT_DISABLE_ACCESS_LOG:'1'}});
  return stdout;
 }

 /** The Neural Engine embedding server: only advice (macOS 27+ on Apple silicon), and whether the vault already uses it. */
 neuralEngine(embedding:AgentVaultEmbedding|null):AgentVaultNeuralEngine{
  const machine=this.deps.machine??{platform:platform(),arch:arch(),darwin:Number.parseInt(release(),10)||0};
  const supported=machine.platform==='darwin'&&machine.arch==='arm64'&&macosMajor(machine.darwin)>=27;
  const active=Boolean(embedding?.available&&embedding.endpoint&&/:11435(?:\/|$)/.test(embedding.endpoint));
  if(active)return {supported,active,hint:'Neural Engine 임베딩 서버(127.0.0.1:11435)를 쓰고 있습니다. 임베딩 중 전력은 작업 관리자 › GPU 탭(또는 메뉴바 GPU · Neural Engine)에서 볼 수 있습니다.'};
  if(!supported)return {supported,active,hint:null};
  const version=this.deps.vault?.version??null;
  if(version&&compareVersions(version,'1.5.0')<0)return {supported,active,hint:'이 Mac(macOS 27 이상, Apple silicon)은 Agent Vault 1.5.0의 Neural Engine 임베딩 서버를 쓸 수 있습니다. 먼저 Agent Vault를 1.5.0 이상으로 업데이트하세요.'};
  return {supported,active,hint:'이 Mac(macOS 27 이상, Apple silicon)은 Agent Vault의 Neural Engine 임베딩 서버(EmbeddingGemma 2, 127.0.0.1:11435)를 쓸 수 있습니다. AgentOS는 설치하지 않습니다: 터미널에서 '+(this.deps.vault?join(this.deps.vault.bundle,'integrations','coreai-embed','install.sh'):'<번들>/integrations/coreai-embed/install.sh')+'를 실행하세요(Hugging Face google/embeddinggemma-2 접근 권한 필요, 첫 실행은 수 분). 그다음 "임베딩 다시 만들기"를 누르면 auto 감지가 이 서버를 먼저 씁니다.'};
 }

 async embedStatus(principal:Principal):Promise<AgentVaultEmbedStatus>{
  this.owner(principal);
  let embedding:AgentVaultEmbedding|null=null,vectors:string|null=null;
  if(this.deps.vault){
   embedding=embeddingOf((await this.deps.vault.tool('stats',{project:agentProject}).catch(()=>({}) as Row)).embedding);
   if(!this.running){
    const diagnosis=await this.deps.vault.tool('diagnose',{project:agentProject}).catch(()=>({}) as Row);
    const check=(Array.isArray(diagnosis.checks)?diagnosis.checks as Row[]:[]).find(row=>row.name==='vectors');
    if(check)vectors=String(check.detail??'').slice(0,400)+(typeof check.fix==='string'?' '+check.fix.slice(0,300):'');
   }
  }
  return {embedding,job:this.job?{...this.job,scopes:{...this.job.scopes}}:null,neuralEngine:this.neuralEngine(embedding),vectors};
 }

 /** Starts "임베딩 다시 만들기" in the background (refused while one runs or the bundle is being replaced). */
 async embedStart(principal:Principal,options:{wait?:boolean}={}):Promise<AgentVaultEmbedJob>{
  this.owner(principal);
  const vault=this.vault();
  if(this.running)throw new AppError('revision_conflict','임베딩을 이미 만들고 있습니다.',409);
  if(this.deps.updating?.())throw new AppError('revision_conflict','Agent Vault 번들을 바꾸는 중입니다. 끝난 뒤 다시 시도하세요.',409);
  const listed=await vault.tool('project_list',{});
  const projects=(Array.isArray(listed.projects)?listed.projects as Row[]:[]).map(project=>String(project.id??'')).filter(id=>/^[a-z0-9][a-z0-9-]*$/.test(id));
  const scopes=['global',...projects];
  const job:AgentVaultEmbedJob={id:'ave-'+randomBytes(5).toString('hex'),state:'running',startedAt:this.now().toISOString(),finishedAt:null,model:null,scopes:{done:0,total:scopes.length},current:null,embedded:0,remaining:0,detail:null};
  this.job=job;
  this.running=(async()=>{
   try{
    for(const scope of scopes){
     job.current=scope;
     for(let round=0;round<20;round++){
      const out=await this.cli(['memory','embed',...scope==='global'?['--scope','global']:['--project',scope],'--limit','5000']);
      let body:Row={};
      try{body=JSON.parse(out) as Row;}catch{throw new Error('vault-cli memory embed의 출력을 읽지 못했습니다: '+out.slice(0,200));}
      job.model=typeof body.model==='string'?body.model:job.model;
      job.embedded+=Number(body.embedded??0)||0;
      const remaining=Number(body.remaining??0)||0;
      if(remaining<=0||Number(body.embedded??0)===0){job.remaining+=Math.max(0,remaining);break;}
     }
     job.scopes.done++;
    }
    job.state='succeeded';job.current=null;
    job.detail=job.embedded?'벡터 '+job.embedded+'개를 만들었습니다'+(job.model?' ('+job.model+')':'')+'.':'새로 만들 벡터가 없었습니다(이미 모두 최신).';
   }catch(error){
    job.state='failed';
    const text=message(error);
    job.detail=/local embedding server|embedding server|embedding is off|--embedding (?:auto|http)/i.test(text)
     ?'임베딩 서버를 찾지 못했습니다. Ollama·LM Studio(또는 macOS 27+의 Neural Engine 서버)를 켜고 임베딩 모델을 받은 뒤 다시 시도하세요. ('+text.slice(0,300)+')'
     :'임베딩을 만들지 못했습니다: '+text;
   }finally{job.finishedAt=this.now().toISOString();}
  })().finally(()=>{this.running=undefined;});
  if(options.wait)await this.running;
  return {...job,scopes:{...job.scopes}};
 }

 async wikiLintStatus(principal:Principal):Promise<AgentVaultWikiLintStatus>{
  this.owner(principal);
  if(this.lint===undefined){
   try{const parsed=AgentVaultWikiLint.safeParse(JSON.parse(await this.deps.store.get(lintFile)??'null'));this.lint=parsed.success?parsed.data:null;}catch{this.lint=null;}
  }
  const version=this.deps.vault?.version??null;
  return {last:this.lint,supported:Boolean(this.deps.vault)&&(version===null||compareVersions(version,'1.4.0')>=0)};
 }
 /** The wiki lint now (report only; the skill records it for its diagnose reminder). */
 async wikiLintRun(principal:Principal,raw:unknown):Promise<AgentVaultWikiLint>{
  this.owner(principal);
  const vault=this.vault();
  const project=typeof (raw as {project?:unknown})?.project==='string'&&/^[a-z0-9][a-z0-9-]*$/.test((raw as {project:string}).project)?(raw as {project:string}).project:undefined;
  const body=await vault.tool('tidy',{wiki:true,limit:20,...project?{project}:{}});
  const wiki=body.wiki as Row|undefined;
  if(!wiki||typeof wiki!=='object')throw new AppError('unavailable','이 Agent Vault('+(vault.version??'버전 모름')+')에는 위키 점검이 없습니다. 1.4.0 이상으로 업데이트하세요.',422);
  const scope=(wiki.scope??{}) as Row,counts=(wiki.counts??{}) as Row,links=(wiki.links??{}) as Row;
  const severities:Record<string,'error'|'warn'|'info'>={'frontmatter-missing':'error','id-duplicate':'error','alias-shared':'error','index-missing-target':'error','sources-empty':'info','conflict-open':'info'};
  const checks=Object.entries((wiki.checks??{}) as Record<string,Row>).slice(0,30).map(([id,found])=>({id,severity:severities[id]??'warn' as const,total:Math.trunc(Number(found.total??0))||0,
   items:(Array.isArray(found.items)?found.items as Row[]:[]).slice(0,20).map(item=>({note:String(item.note??'').slice(0,300),line:typeof item.line==='number'?Math.trunc(item.line):null,detail:String(item.detail??'').slice(0,400)}))}));
  const result=AgentVaultWikiLint.parse({auditedAt:typeof body.auditedAt==='string'?body.auditedAt:this.now().toISOString(),
   scope:{notes:Math.trunc(Number(scope.notes??0))||0,roots:Array.isArray(scope.roots)?scope.roots.map(String).slice(0,20):[],project:typeof scope.project==='string'?scope.project:null},
   counts:{error:Math.trunc(Number(counts.error??0))||0,warn:Math.trunc(Number(counts.warn??0))||0,info:Math.trunc(Number(counts.info??0))||0},
   checks,links:{broken:Math.trunc(Number(links.broken??0))||0,fixable:Math.trunc(Number(links.fixable??0))||0}});
  this.lint=result;
  await this.deps.store.set(lintFile,JSON.stringify(result)).catch(()=>undefined);
  return result;
 }
 async close(){await this.running?.catch(()=>undefined);}
}
