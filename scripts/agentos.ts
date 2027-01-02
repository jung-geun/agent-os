import {startupExit} from './agentos-cli/startup-failure.ts';
import {readFile} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {createInterface} from 'node:readline/promises';
import {defaultHome,loadConfig,readPrivateConfig} from '../apps/control/src/config.ts';
import {parseCli,settingValue,usage,UsageError,type CliCommand} from './agentos-cli/args.ts';
import {ControlClient,ControlError} from './agentos-cli/client.ts';
import {pendingQuestion,renderChat,runStateText,type ChatModel} from './agentos-cli/chat-model.ts';
import {ChatSession,defaultSession} from './agentos-cli/chat-session.ts';
import {runDoctor} from './agentos-cli/doctor.ts';
import {autoFix,requireOwnInstall} from './agentos-cli/doctor-fix.ts';
import {followLog,formatLogLine,logPath,summarizeErrors,tailLines} from './agentos-cli/logs.ts';
import {collectStatus} from './agentos-cli/status.ts';
import {colourEnabled,painter,redact,type Paint} from './agentos-cli/text.ts';
import {renderAutoFix,renderDoctor,renderSetting,renderSettings,renderStatus,settingValueText} from './agentos-cli/views.ts';
import {repoRoot} from './services.ts';

/*
 * `agentos`: the AgentOS terminal tool (launched by scripts/bin/agentos). With no arguments in a terminal it opens the TUI
 * (agentos-cli/tui.ts); every subcommand also works without a terminal, printing plain text or, with --json, JSON.
 * It talks to the local Control over 127.0.0.1 with the owner CLI token (agentos-cli/client.ts, apps/control/src/cli-routes.ts) and
 * runs the existing scripts/services.ts functions for up/down/restart.
 */

export interface CliIo {
 out:(text:string)=>void;
 err:(text:string)=>void;
 tty:boolean;
 /** stdout is a terminal: bold/inverse may be used (colour only when `colour` too). Off for pipes and files: plain text. */
 styled:boolean;
 colour:boolean;
 width:number;
 /** Asks the owner one line (TTY only); null when not interactive. */
 ask?:((question:string)=>Promise<string>)|undefined;
 /** Everything piped to stdin (`agentos exec`); null when stdin is a terminal. */
 stdin?:(()=>Promise<string|null>)|undefined;
}
const root=resolve(repoRoot);

function terminalIo():CliIo{
 const tty=Boolean(process.stdout.isTTY&&process.stdin.isTTY);
 return {
  out:text=>{process.stdout.write(text+'\n');},
  err:text=>{process.stderr.write(text+'\n');},
  tty,styled:Boolean(process.stdout.isTTY),colour:colourEnabled(process.stdout),width:process.stdout.columns||100,
  ask:tty?async question=>{const input=createInterface({input:process.stdin,output:process.stdout});try{return await input.question(question);}finally{input.close();}}:undefined,
  stdin:async()=>{
   if(process.stdin.isTTY)return null;
   const chunks:Buffer[]=[];let size=0;
   for await(const chunk of process.stdin as AsyncIterable<Buffer>){size+=chunk.length;if(size>4*1024*1024)throw new Error('stdin이 4 MB를 넘습니다.');chunks.push(chunk);}
   return Buffer.concat(chunks).toString('utf8');
  },
 };
}
async function useDockerContext(home:string){
 // Like `agent-os doctor`: the gateway and compose checks must see the Docker context this installation uses.
 try{const stored=await readPrivateConfig(home);if(stored.dockerContext){process.env.DOCKER_CONTEXT=stored.dockerContext;delete process.env.DOCKER_HOST;}}catch{/* not set up */}
}
const json=(value:unknown)=>JSON.stringify(value,null,2);
/** After the TUI closes: exit even when the setup wizard's `agentos up` still waits for slow services (it keeps running detached). */
const leaveSoon=()=>{setTimeout(()=>process.exit(process.exitCode??0),300).unref();};
const plain:Paint=Object.assign((_tone:Parameters<Paint>[0],text:string)=>text,{enabled:false});
/** No escape sequence at all when stdout is not a terminal. */
const outputPaint=(io:Pick<CliIo,'styled'|'colour'>):Paint=>io.styled?painter(io.colour):plain;

/** Runs one invocation; resolves with the exit code. */
export async function main(argv=process.argv.slice(2),io:CliIo=terminalIo()):Promise<number>{
 // This command must not resolve an installed home or contact Control.
 if(argv[0]==='red-team'){const {redTeamCommand}=await import('./agentos-cli/red-team.ts');return redTeamCommand(argv.slice(1),io);}
 // `agentos vm …`: the Linux VM on this Mac (scripts/linux-vm.ts). Passed through before parseCli, whose strict options would refuse --disk and the like.
 if(argv[0]==='vm'){const vm=await import('./linux-vm.ts');return await vm.main(argv.slice(1),vm.terminalIo());}
 // npm-package commands (scripts/agentos-cli/update.ts): update, setup/install, migrate-to-package, package verify, service install|uninstall,
 // switch-install (a home run by a source install → this release bundle, scripts/agentos-cli/switch-install.ts).
 const lead=argv[0]==='--home'?2:argv[0]?.startsWith('--home=')?1:0;
 if(['update','setup','install','migrate-to-package','package','service','switch-install'].includes(argv[lead]??'')){
  const rest=[...argv.slice(lead),...argv.slice(0,lead)];
  const homeIndex=rest.indexOf('--home'),homeArg=homeIndex>=0?rest[homeIndex+1]:rest.find(arg=>arg.startsWith('--home='))?.slice(7);
  const {packageCommand}=await import('./agentos-cli/update.ts');
  return await packageCommand(rest,{home:resolve(homeArg??defaultHome()),root:fileURLToPath(new URL('../',import.meta.url)),io});
 }
 // `agentos owner bootstrap`: the first owner from this computer's terminal (scripts/agentos-cli/owner-bootstrap.ts).
 if(argv[lead]==='owner'){
  const rest=[...argv.slice(lead+1),...argv.slice(0,lead)];
  const homeIndex=rest.indexOf('--home'),homeArg=homeIndex>=0?rest[homeIndex+1]:rest.find(arg=>arg.startsWith('--home='))?.slice(7);
  const {ownerCommand}=await import('./agentos-cli/owner-bootstrap.ts');
  try{return await ownerCommand(rest,{home:resolve(homeArg??defaultHome()),io});}
  catch(error){io.err('agentos: '+redact(error instanceof Error?error.message:String(error)));return 1;}
 }
 // `agentos permissions list|add|rm`: the tool permission rules (scripts/agentos-cli/permissions.ts).
 if(argv[lead]==='permissions'){
  const rest=[...argv.slice(lead+1),...argv.slice(0,lead)];
  const homeIndex=rest.indexOf('--home'),homeArg=homeIndex>=0?rest[homeIndex+1]:rest.find(arg=>arg.startsWith('--home='))?.slice(7);
  const {permissionsCommand}=await import('./agentos-cli/permissions.ts');
  try{return await permissionsCommand(rest,{home:resolve(homeArg??defaultHome()),io});}
  catch(error){io.err('agentos: '+redact(error instanceof Error?error.message:String(error)));return 1;}
 }
 // `agentos auto-mode defaults|config|critique|reset|setup|blocked|approve|add`: the auto mode classifier (scripts/agentos-cli/auto-mode.ts).
 if(argv[lead]==='auto-mode'){
  const rest=[...argv.slice(lead+1),...argv.slice(0,lead)];
  const homeIndex=rest.indexOf('--home'),homeArg=homeIndex>=0?rest[homeIndex+1]:rest.find(arg=>arg.startsWith('--home='))?.slice(7);
  const {autoModeCliCommand}=await import('./agentos-cli/auto-mode.ts');
  try{return await autoModeCliCommand(rest,{home:resolve(homeArg??defaultHome()),io});}
  catch(error){io.err('agentos: '+redact(error instanceof Error?error.message:String(error)));return 1;}
 }
 if(argv[lead]==='meet'){
  const rest=[...argv.slice(lead+1),...argv.slice(0,lead)];
  const homeIndex=rest.indexOf('--home'),homeArg=homeIndex>=0?rest[homeIndex+1]:rest.find(arg=>arg.startsWith('--home='))?.slice(7);
  const {meetCommand}=await import('./agentos-cli/meet.ts');
  try{return await meetCommand(rest,{home:resolve(homeArg??defaultHome()),io});}
  catch(error){io.err('agentos: '+redact(error instanceof Error?error.message:String(error)));return 1;}
 }
 // `agentos mcp|a2a status|enable|disable|scope|test|token|connect`: external agents' MCP and A2A connections (scripts/agentos-cli/mcp.ts, docs/mcp-server.md).
 if(argv[lead]==='mcp'||argv[lead]==='a2a'){
  const kind=argv[lead];
  const rest=[...argv.slice(lead+1),...argv.slice(0,lead)];
  const homeIndex=rest.indexOf('--home'),homeArg=homeIndex>=0?rest[homeIndex+1]:rest.find(arg=>arg.startsWith('--home='))?.slice(7);
  const {mcpCommand}=await import('./agentos-cli/mcp.ts');
  try{return await mcpCommand(rest,{home:resolve(homeArg??defaultHome()),io,kind});}
  catch(error){io.err('agentos: '+redact(error instanceof Error?error.message:String(error)));return 1;}
 }
 // `agentos session list|pin|archive|delete|import|export`: conversation management (scripts/agentos-cli/session.ts).
 if(argv[lead]==='session'||argv[lead]==='sessions'){
  const rest=[...argv.slice(lead+1),...argv.slice(0,lead)];
  const homeIndex=rest.indexOf('--home'),homeArg=homeIndex>=0?rest[homeIndex+1]:rest.find(arg=>arg.startsWith('--home='))?.slice(7);
  const {sessionCommand}=await import('./agentos-cli/session.ts');
  try{return await sessionCommand(rest,{home:resolve(homeArg??defaultHome()),io});}
  catch(error){io.err('agentos: '+redact(error instanceof Error?error.message:String(error)));return 1;}
 }
 // `agentos project list|todo …`: projects and their shared TODO boards (scripts/agentos-cli/project.ts).
 if(argv[lead]==='project'||argv[lead]==='projects'){
  const rest=[...argv.slice(lead+1),...argv.slice(0,lead)];
  const homeIndex=rest.indexOf('--home'),homeArg=homeIndex>=0?rest[homeIndex+1]:rest.find(arg=>arg.startsWith('--home='))?.slice(7);
  const {projectCommand}=await import('./agentos-cli/project.ts');
  try{return await projectCommand(rest,{home:resolve(homeArg??defaultHome()),io});}
  catch(error){io.err('agentos: '+redact(error instanceof Error?error.message:String(error)));return 1;}
 }
 // `agentos git list|login|add|test|token|key|pin|set|rm`: 설정 › Git 소스 (scripts/agentos-cli/git.ts, docs/git-sources.md).
 if(argv[lead]==='git'){
  const rest=[...argv.slice(lead+1),...argv.slice(0,lead)];
  const homeIndex=rest.indexOf('--home'),homeArg=homeIndex>=0?rest[homeIndex+1]:rest.find(arg=>arg.startsWith('--home='))?.slice(7);
  const {gitCommand}=await import('./agentos-cli/git.ts');
  try{return await gitCommand(rest,{home:resolve(homeArg??defaultHome()),io});}
  catch(error){io.err('agentos: '+redact(error instanceof Error?error.message:String(error)));return 1;}
 }
 // `agentos remote …` (scripts/agentos-cli/remote.ts, docs/remote.md): other AgentOS servers over SSH. A `--home` after `add` or `set` is the
 // remote's; this computer's is given before `remote`, or after the other subcommands. `remote-serve` is its other end, started by ssh.
 if(argv[lead]==='remote'||argv[lead]==='remote-serve'){
  const rest=argv.slice(lead+1),own=lead===2?argv[1]:lead===1?argv[0]!.slice('--home='.length):undefined;
  let homeArg=own;
  if(argv[lead]==='remote-serve'){const {remoteServe}=await import('./agentos-cli/remote-serve.ts');return await remoteServe(rest,resolve(homeArg??defaultHome()));}
  if(rest[0]!=='add'&&rest[0]!=='set'){const at=rest.findIndex(arg=>arg==='--home'||arg.startsWith('--home='));if(at>=0){const [flag,value]=rest.splice(at,rest[at]==='--home'?2:1);homeArg=flag==='--home'?value:flag!.slice('--home='.length);}}
  const {remoteCommandLine}=await import('./agentos-cli/remote.ts');
  try{return await remoteCommandLine(rest,{home:resolve(homeArg||defaultHome()),io});}
  catch(error){io.err('agentos: '+redact(error instanceof Error?error.message:String(error)));return 1;}
 }
 if(argv[lead]==='pipeline'){
  const rest=[...argv.slice(lead+1),...argv.slice(0,lead)];
  const homeIndex=rest.indexOf('--home'),homeArg=homeIndex>=0?rest[homeIndex+1]:rest.find(arg=>arg.startsWith('--home='))?.slice(7);
  const {pipelineCommand}=await import('./agentos-cli/dev-pipeline.ts');
  try{return await pipelineCommand(rest,{home:resolve(homeArg??defaultHome()),io});}
  catch(error){io.err('agentos: '+redact(error instanceof Error?error.message:String(error)));return 1;}
 }
 // `agentos security scan|findings|list|rm`: 보안 점검 (scripts/agentos-cli/security.ts, docs/security-check.md).
 if(argv[lead]==='security'){
  const rest=[...argv.slice(lead+1),...argv.slice(0,lead)];
  const homeIndex=rest.indexOf('--home'),homeArg=homeIndex>=0?rest[homeIndex+1]:rest.find(arg=>arg.startsWith('--home='))?.slice(7);
  const {securityCommand}=await import('./agentos-cli/security.ts');
  try{return await securityCommand(rest,{home:resolve(homeArg??defaultHome()),io});}
  catch(error){io.err('agentos: '+redact(error instanceof Error?error.message:String(error)));return 1;}
 }
 // `agentos quota [first|open|hours|log]`: 먼저 쓰기 and 5시간 창 미리 열기 (scripts/agentos-cli/quota.ts, docs/quota-control.md).
 if(argv[lead]==='quota'){
  const rest=[...argv.slice(lead+1),...argv.slice(0,lead)];
  const homeIndex=rest.indexOf('--home'),homeArg=homeIndex>=0?rest[homeIndex+1]:rest.find(arg=>arg.startsWith('--home='))?.slice(7);
  const {quotaCommand}=await import('./agentos-cli/quota.ts');
  try{return await quotaCommand(rest,{home:resolve(homeArg??defaultHome()),io});}
  catch(error){io.err('agentos: '+redact(error instanceof Error?error.message:String(error)));return 1;}
 }
 // `agentos vault status|update|rollback`: the AgentOS-managed Agent Vault bundle (scripts/agentos-cli/vault.ts).
 if(argv[lead]==='vault'){
  const rest=[...argv.slice(lead+1),...argv.slice(0,lead)];
  const homeIndex=rest.indexOf('--home'),homeArg=homeIndex>=0?rest[homeIndex+1]:rest.find(arg=>arg.startsWith('--home='))?.slice(7);
  const {vaultCommand}=await import('./agentos-cli/vault.ts');
  try{return await vaultCommand(rest,{home:resolve(homeArg??defaultHome()),io});}
  catch(error){io.err('agentos: '+redact(error instanceof Error?error.message:String(error)));return 1;}
 }
 // `agentos connect [--check]`: the guided model connection and the diagnosis of every connection (scripts/agentos-cli/connect-guide.ts).
 if(argv[lead]==='connect'){
  const rest=[...argv.slice(lead+1),...argv.slice(0,lead)];
  const homeIndex=rest.indexOf('--home'),homeArg=homeIndex>=0?rest[homeIndex+1]:rest.find(arg=>arg.startsWith('--home='))?.slice(7);
  const home=resolve(homeArg??defaultHome());
  const {connectCommand,Connections,CheckResult}=await import('./agentos-cli/connect-guide.ts');
  try{
   return await connectCommand(rest,{io,
    list:async()=>{const {client}=await ControlClient.forHome(home);return (await client.call('GET','/api/cli/model-connections',Connections)).items;},
    // A check waits for one model reply: up to the server's 60 s, plus the model listing.
    check:async(id,inference)=>{const {endpoint}=await ControlClient.forHome(home);const client=new ControlClient(endpoint.port,endpoint.token,150_000,home);return client.call('POST','/api/cli/model-connections/'+encodeURIComponent(id)+'/check',CheckResult,{inference});},
    webUrl:async()=>{try{return (await loadConfig(home)).origin+'/model-connections';}catch{return 'http://127.0.0.1:4310/model-connections';}},
    addKey:async args=>{const {modelCommand}=await import('./agentos-cli/model-connect.ts');return modelCommand([...args,'--home',home],{home,io});},
   });
  }catch(error){io.err('agentos connect: '+redact(error instanceof Error?error.message:String(error))+(error instanceof ControlError&&error.code==='unreachable'?' — Control이 꺼져 있으면 agentos up 으로 켜세요.':''));return 1;}
 }
 // `agentos model add|list`: model connections of this home from the terminal (scripts/agentos-cli/model-connect.ts; used by remote "모델 연결").
 if(argv[lead]==='model'){
  const rest=[...argv.slice(lead+1),...argv.slice(0,lead)];
  const homeIndex=rest.indexOf('--home'),homeArg=homeIndex>=0?rest[homeIndex+1]:rest.find(arg=>arg.startsWith('--home='))?.slice(7);
  if(rest[0]==='ollama'){const {ollamaCommand}=await import('./agentos-cli/ollama-connect.ts');try{return await ollamaCommand(rest.slice(1),{home:resolve(homeArg??defaultHome()),io});}catch(error){io.err('agentos: '+redact(error instanceof Error?error.message:String(error)));return 1;}}
  const {modelCommand}=await import('./agentos-cli/model-connect.ts');
  try{return await modelCommand(rest,{home:resolve(homeArg??defaultHome()),io});}
  catch(error){io.err('agentos: '+redact(error instanceof Error?error.message:String(error)));return 1;}
 }
 let command:CliCommand,home:string;
 try{const parsed=parseCli(argv,io.tty);command=parsed.command;home=resolve(parsed.home??defaultHome());}
 catch(error){if(error instanceof UsageError){io.err(error.message);return 2;}throw error;}
 const paint=outputPaint(io),view={width:io.width,paint};
 try{
  switch(command.kind){
   case 'help':{if(command.topic==='restart'){const {restartUsage}=await import('./agentos-cli/restart.ts');io.out(restartUsage);return 0;}io.out(usage);return 0;}
   case 'version':{const pkg=JSON.parse(await readFile(join(root,'package.json'),'utf8')) as {version?:string};const {currentInstallMethod}=await import('../apps/control/src/edition.ts');io.out('agentos '+(pkg.version??'?')+' ('+root+(currentInstallMethod()==='npm'?', npm 패키지':currentInstallMethod()==='container'?', Docker 이미지':'')+')');return 0;}
   case 'tui':{if(command.remote){const {runRemoteTui}=await import('./agentos-cli/tui-remote.ts');await runRemoteTui(command.remote);leaveSoon();return 0;}const {restartUpdatedTui}=await import('./agentos-cli/tui-start.ts');if(await restartUpdatedTui(argv,{home,root,io}))return 0;await useDockerContext(home);const {runTui}=await import('./agentos-cli/tui.ts');await runTui({home,root,screen:command.screen});leaveSoon();return 0;}
   case 'doctor':{
    await useDockerContext(home);
    if(command.fix){
     const outcome=await autoFix({home,root});
     if(command.json)io.out(json({applied:outcome.results,refused:outcome.refused,remaining:outcome.remaining.map(item=>({check:item.check,...item.fix})),report:outcome.after}));
     else io.out(renderAutoFix(outcome,view).join('\n'));
     return outcome.after.summary.error?1:0;
    }
    let report=await runDoctor({home,root});
    io.out(command.json?json(report):renderDoctor(report,view).join('\n'));
    // In a terminal the fixes that need a yes or a word can be run right here.
    if(io.tty&&io.ask&&!command.json){const {askFixes}=await import('./agentos-cli/doctor-ask.ts');report=await askFixes(report,{out:io.out,ask:io.ask},{home,root,check:()=>runDoctor({home,root})});}
    return report.summary.error?1:0;
   }
   case 'resources':{const {client}=await ControlClient.forHome(home),rows=await client.resources();io.out(command.json?json(rows):rows.map(r=>`${r.provider}/${r.account_id} ${r.name} · ${r.state} · 일 비용 ${r.dailyUsd===null?'알 수 없음':'$'+r.dailyUsd} ${r.flags.join(', ')}`).join('\n')||'등록된 리소스 없음');return 0;}
   case 'usage':{
    const {client}=await ControlClient.forHome(home),{usageLines}=await import('./agentos-cli/usage.ts');
    const usage=await client.dashboardUsage(command.period);
    io.out(command.json?json(usage):usageLines(usage).join('\n'));
    return 0;
   }
   case 'status':{
    await useDockerContext(home);
    const status=await collectStatus(home,root);
    io.out(command.json?json(status):renderStatus(status,view).join('\n'));
    return 0;
   }
   case 'kube':{const {kubeCommand}=await import('./agentos-cli/kube.ts');return await kubeCommand(command,home,io,view);}
   case 'edition':{const {editionCommand}=await import('./agentos-cli/edition.ts');return await editionCommand(command,io);}
   case 'logs':
    if(command.viewer&&io.tty){const {runLogs}=await import('./agentos-cli/tui.ts');await runLogs({home,root,name:command.name});return 0;}
    return await logs(command,home,io);
   case 'clean':{const {cleanCommand}=await import('./agentos-cli/clean.ts');return await cleanCommand(command,await loadConfig(home),io);}
   case 'service':return await service(command,home,io);
   case 'restart':{
    await useDockerContext(home);await requireOwnInstall(home,root);
    const {restartCommand}=await import('./agentos-cli/restart.ts');
    return await restartCommand(command,{config:await loadConfig(home),root,io});
   }
   case 'upgrade':{
    const {client}=await ControlClient.forHome(home);
    let items:unknown;
    try{items=(await client.overview()).upgrade;}
    catch{
     // Control is down or older: read the proposals directly, as `agent-os upgrade status` does.
     const {upgradeCommand}=await import('./upgrade.ts');
     items={items:await upgradeCommand(await loadConfig(home),'status',undefined),source:'files'};
    }
    io.out(command.json?json(items):upgradeText(items));
    return 0;
   }
   case 'settings':return await settings(command,home,io);
   case 'term':{const {termCommand}=await import('./agentos-cli/term.ts');return await termCommand(command,home,io);}
   case 'auth':{const {authCommand}=await import('./agentos-cli/auth-recovery.ts');return await authCommand(command,home,io);}
   case 'exec':{
    // Ctrl+C closes the request; Control cancels the run (native-exec.ts serveExec).
    const abort=new AbortController(),stop=()=>abort.abort();
    process.once('SIGINT',stop);process.once('SIGTERM',stop);
    const {execCommand}=await import('./agentos-cli/exec.ts');
    try{return await execCommand(command,home,{out:io.out,err:io.err,stdin:io.stdin,signal:abort.signal});}
    finally{process.off('SIGINT',stop);process.off('SIGTERM',stop);}
   }
   case 'chat':{
    if(!command.message){const {runTui}=await import('./agentos-cli/tui.ts');await runTui({home,root,screen:'chat',...command.session?{session:command.session}:{},newSession:command.newSession,...command.continueLast?{continueLast:true}:{}});leaveSoon();return 0;}
    return await chatOnce(command,home,io);
   }
  }
 }catch(error){
  io.err('agentos: '+redact(error instanceof Error?error.message:String(error)));
  return startupExit(error);
 }
}

function upgradeText(value:unknown):string{
 const data=value as {items:{id:string;state:string;summary:string;createdAt:string;message:string|null}[];busy?:boolean;releases?:{installedVersion:string|null;latestTag:string|null;auto:boolean}|null};
 const lines:string[]=[];
 if(data.releases)lines.push('설치 버전 '+(data.releases.installedVersion??'?')+' · 최신 '+(data.releases.latestTag??'?')+' · 자동 적용 '+(data.releases.auto?'켜짐':'꺼짐'));
 if(data.busy)lines.push('⏳ 업그레이드 진행 중');
 if(!data.items.length)lines.push('업그레이드 기록이 없습니다.');
 for(const item of data.items)lines.push(item.createdAt.slice(0,16).replace('T',' ')+'  '+item.state.padEnd(11)+' '+item.id.slice(0,8)+'  '+item.summary.replace(/\s+/g,' ').slice(0,80)+(item.message?'\n    → '+item.message.replace(/\s+/g,' ').slice(0,160):''));
 return lines.join('\n');
}

async function logs(command:Extract<CliCommand,{kind:'logs'}>,home:string,io:CliIo):Promise<number>{
 const path=logPath(home,command.name);
 const lines=await tailLines(path,command.lines);
 if(command.errors){
  const summary=summarizeErrors(lines);
  io.out('최근 '+summary.total+'줄: 오류 '+summary.errors+' · 경고 '+summary.warnings);
  for(const kind of summary.kinds)io.out((kind.level==='error'?'❌ ':'⚠️ ')+String(kind.count).padStart(4)+'× '+kind.signature);
  return 0;
 }
 if(!lines.length&&!command.follow){io.out('로그가 없습니다: '+path);return 0;}
 for(const line of lines)io.out(formatLogLine(line));
 if(command.follow){
  const abort=new AbortController();
  const stop=()=>abort.abort();
  process.once('SIGINT',stop);process.once('SIGTERM',stop);
  try{await followLog(path,batch=>{for(const line of batch)io.out(formatLogLine(line));},abort.signal);}
  finally{process.off('SIGINT',stop);process.off('SIGTERM',stop);}
 }
 return 0;
}

async function service(command:Extract<CliCommand,{kind:'service'}>,home:string,io:CliIo):Promise<number>{
 await useDockerContext(home);
 await requireOwnInstall(home,root);
 const config=await loadConfig(home);
 const services=await import('./services.ts');
 if(command.action==='up'){
  if(process.env.AGENTOS_RESCUE_SWITCH==='1'){const {restartServiceManager,defaultRunner}=await import('./agentos-cli/update.ts');await restartServiceManager(home,root,defaultRunner);}
  io.out('AgentOS를 시작합니다 (Control 준비까지 최대 3분)…');io.out(json(await services.up(config)));return 0;}
 let stopActive=command.stopActive;
 if(!stopActive&&io.ask&&await services.inspectService(config,'control')){
  const current=await services.operator(config,'quiesce');
  if(!services.ownedWorkQuiescent(current)){
   io.out('진행 중인 격리 작업: '+services.activeWorkSummary(current));
   stopActive=(await io.ask('이 작업을 취소하고 멈추려면 STOP을 입력하세요 (그 밖의 입력은 취소): '))==='STOP';
   if(!stopActive){await services.operator(config,'resume').catch(()=>undefined);io.out('멈추지 않았습니다.');return 1;}
  }
 }
 io.out('AgentOS를 멈춥니다…');
 io.out(json(await services.down(config,stopActive)));
 return 0;
}

async function settings(command:Extract<CliCommand,{kind:'settings'}>,home:string,io:CliIo):Promise<number>{
 const {client}=await ControlClient.forHome(home);
 const view={width:io.width,paint:outputPaint(io)};
 if(command.action==='list'){
  const data=await client.settings();
  io.out(command.json?json({items:data.items,secrets:data.secrets}):renderSettings(data,view).join('\n'));
  return 0;
 }
 if(command.action==='history'){
  const data=await client.settings();
  io.out(command.json?json(data.history):renderHistory(data.history).join('\n'));
  return 0;
 }
 if(command.action==='get'){
  const data=await client.settings();
  const item=data.items.find(entry=>entry.key===command.key);
  if(!item){
   const secret=data.secrets.find(entry=>entry.key===command.key);
   if(secret){io.out(command.json?json(secret):secret.key+': '+secret.state+' (비밀 값은 보여 주지 않습니다)');return 0;}
   io.err('"'+command.key+'" 설정은 없습니다. agentos settings 로 목록을 보세요.');return 1;
  }
  io.out(command.json?json(item):renderSetting(item,view).join('\n'));
  return 0;
 }
 const value=settingValue(command.value??'');
 const reason=command.reason??'agentos CLI에서 설치 소유자가 변경';
 try{
  const result=await client.setSetting(command.key!,value,{confirm:command.confirm,reason});
  io.out(command.json?json(result):result.message);
  return 0;
 }catch(error){
  if(!(error instanceof ControlError)||error.code!=='confirmation_required')throw error;
  io.out('⚠️ '+error.message);
  if(!io.ask){io.err('확인이 필요한 변경입니다. 위험을 확인했다면 --confirm 을 붙여 다시 실행하세요.');return 1;}
  const answer=await io.ask('정말 '+command.key+'를 '+settingValueText(value)+'(으)로 바꾸려면 "확인"을 입력하세요: ');
  if(answer.trim()!=='확인'){io.out('바꾸지 않았습니다.');return 1;}
  const result=await client.setSetting(command.key!,value,{confirm:true,reason});
  io.out(command.json?json(result):result.message);
  return 0;
 }
}

/** One line per audited change, newest first (the server returns the latest 10). */
function renderHistory(history:readonly Record<string,unknown>[]):string[]{
 if(!history.length)return ['아직 바뀐 설정이 없습니다.'];
 const text=(value:unknown)=>{const out=JSON.stringify(value)??'(없음)';return out.length>60?out.slice(0,59)+'…':out;};
 return history.map(entry=>String(entry.at??'').slice(0,19).replace('T',' ')+'  '+String(entry.key)+'  '+text(entry.old)+' → '+text(entry.new)+'  ['+String(entry.status)+'] '+String(entry.actor??''));
}

/** `agentos chat "메시지"`: sends one message and prints the agent's answer when the run ends. */
async function chatOnce(command:Extract<CliCommand,{kind:'chat'}>,home:string,io:CliIo):Promise<number>{
 const {client}=await ControlClient.forHome(home);
 let sessionId=command.session;
 if(!sessionId&&!command.newSession)sessionId=defaultSession((await client.sessions()).items)?.id;
 if(!sessionId)sessionId=(await client.createSession()).id;
 const chat=new ChatSession(client,sessionId);
 await chat.load();
 const before=new Set(chat.model.runs.map(run=>run.id));
 chat.start();
 try{
  const result=await chat.input(command.message!);
  if(result.kind==='info'){io.out(command.json?json({sessionId,text:result.text}):result.text);return 0;}
  if(result.kind==='new'){io.out(command.json?json({sessionId:result.sessionId}):'새 대화: '+result.sessionId);return 0;}
  if(result.kind==='stopped'){io.out(result.runId?'작업을 멈췄습니다.':'진행 중인 작업이 없습니다.');return 0;}
  if(!io.tty&&!command.json)io.err('대화 '+sessionId+' — 답을 기다립니다…');
  const state=await chat.waitFor(result.runId);
  const model:ChatModel={...chat.model,runs:chat.model.runs.filter(run=>!before.has(run.id)||run.id===result.runId)};
  const run=chat.model.runs.find(item=>item.id===result.runId)!;
  if(command.json){
   const question=pendingQuestion(chat.model);
   io.out(json({sessionId,runId:result.runId,state,steered:result.steered,text:run.items.filter(item=>item.kind==='text').map(item=>(item as {text:string}).text).join('\n\n')||run.finalText,error:run.errorMessage,...question?{question}:{}}));
  }else{
   io.out(renderChat(model,{width:io.width,showThinking:false,paint:outputPaint(io)}).join('\n'));
   const question=pendingQuestion(chat.model);
   if(question){io.out('');io.out('❓ '+question.question);for(const option of question.options??[])io.out('  - '+option.label+(option.description?': '+option.description:''));io.out('답하려면: agentos chat --session '+sessionId+' "답변"');}
   if(state!=='succeeded')io.err(runStateText(state as never)+(run.errorMessage?': '+run.errorMessage:''));
  }
  return state==='succeeded'?0:1;
 }finally{await chat.close();}
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href)
 main().then(code=>{process.exitCode=code;},error=>{process.stderr.write('agentos: '+redact(error instanceof Error?error.message:String(error))+'\n');process.exitCode=1;});
