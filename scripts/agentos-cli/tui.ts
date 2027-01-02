import {TaskPipelineScreen} from './tui-task-pipeline.ts';
import {join} from 'node:path';
import {ControlClient} from './client.ts';
import {colourEnabled,painter} from './text.ts';
import type {LogName} from './args.ts';
import {App,logsHelp,type AppContext,type MouseControl,type ScreenId,type Screen} from './tui-app.ts';
import {AgentScreen,type AgentOptions} from './tui-agent.ts';
import {LogsScreen,SettingsScreen} from './tui-screens.ts';
import {SetupScreen,type SetupDeps} from './tui-setup.ts';
import {ModelsScreen} from './tui-models.ts';
import {StatusScreen} from './tui-status.ts';
import {TasksScreen} from './tui-tasks.ts';
import {Terminal} from './tui-terminal.ts';

/*
 * `agentos` with no arguments in a terminal, `agentos tui [screen]`, `agentos chat`: the agent TUI (docs/tui.md). The conversation
 * (tui-agent.ts) is the TUI; the wizard (tui-setup.ts), tasks (tui-tasks.ts), settings, status and models open over it with a command or
 * key, under the same one-line header, and Esc brings the conversation back. `agentos logs` shows the log viewer alone (runLogs).
 * The App shell (tui-app.ts) is drawn on the terminal (tui-terminal.ts: line-diffing frames, synchronized output) at most every 30 ms.
 * Whatever happens, the terminal is restored on the way out.
 */

export interface TuiOptions {home:string;root:string;screen:ScreenId;session?:string|undefined;newSession?:boolean|undefined;continueLast?:boolean|undefined}

/** The web console's address: Control serves it on its own port. */
async function webUrl(home:string):Promise<string>{
 const {client}=await ControlClient.forHome(home);
 return 'http://127.0.0.1:'+client.port+'/';
}
/** The real deps of the setup wizard: Control's owner CLI routes, `agentos up`, and the provider store `agentos model add` uses. */
export function setupDeps(home:string,root:string,client:()=>Promise<ControlClient>):SetupDeps{
 return {
  workspace:join(home,'native-workspace'),
  health:async()=>(await client()).health(),
  overview:async()=>(await client()).overview(),
  startControl:async()=>{
   const {loadConfig}=await import('../../apps/control/src/config.ts');
   const services=await import('../services.ts');
   void root;
   await services.up(await loadConfig(home));
  },
  connectKey:async(provider,key)=>{const {connectKey}=await import('./model-connect.ts');return connectKey(home,provider,key);},
  models:async connectionId=>{
   const {ProviderCatalogRuntime}=await import('@agent-os/providers');
   const {resolveSecret}=await import('../../apps/control/src/secret-ref.ts');
   const runtime=new ProviderCatalogRuntime({privateRoot:join(home,'private','model-providers'),resolveSecret});
   try{return (await runtime.models(connectionId)).map(model=>model.id);}finally{await runtime.close().catch(()=>{});}
  },
  setSetting:async(key,value)=>(await (await client()).setSetting(key,value,{reason:'agentos tui 설정 마법사'})).message,
  webUrl:()=>webUrl(home),
 };
}

/** The screens and their context, without a terminal (tests drive App directly with a fake client and fake setup deps). */
export function buildApp(options:TuiOptions&{invalidate:()=>void;colour:boolean;client?:ControlClient;setup?:SetupDeps;mouse?:MouseControl;suspend?:AppContext['suspend'];agent?:Partial<AgentOptions>}){
 let client:ControlClient|null=options.client??null;
 const paint=painter(options.colour);
 const screens=new Map<ScreenId,Screen>();
 let app!:App;
 const ctx:AppContext={
  home:options.home,root:options.root,paint,
  client:async()=>client??=(await ControlClient.forHome(options.home)).client,
  invalidate:options.invalidate,
  notify:(text,tone)=>app.notify(text,tone),
  go:(id,goOptions)=>app.go(id,goOptions),
  current:()=>app.current,
  get modal(){return app;},
  notice:()=>app.notice,
  ...options.mouse?{mouse:options.mouse}:{},
  ...options.suspend?{suspend:options.suspend}:{},
  quit:()=>app.quit(),
 };
 const health=async()=>{try{app.connection=(await (await ctx.client()).health()).ok;}catch{app.connection=false;}ctx.invalidate();};
 const workspace=join(options.home,'native-workspace');
 const chat=new AgentScreen(ctx,{session:options.session,newSession:options.newSession,continueLast:options.continueLast,workspace,webUrl:()=>webUrl(options.home),setup:true,focus:true,...options.agent});
 screens.set('chat',chat);
 screens.set('setup',new SetupScreen(ctx,options.setup??setupDeps(options.home,options.root,ctx.client)));
 screens.set('settings',new SettingsScreen(ctx));
 screens.set('tasks',new TasksScreen(ctx,{session:()=>chat.mainSession,openAgent:task=>app.go('chat',{session:task.childSessionId??task.sessionId}),now:options.agent?.now}));
 screens.set('task-pipeline',new TaskPipelineScreen(ctx));
 screens.set('models',new ModelsScreen(ctx));
 screens.set('status',new StatusScreen(ctx));
 app=new App(screens,options.screen,paint,options.invalidate);
 return {app,screens,ctx,health};
}

/** Runs an App on the terminal until it ends; whatever happens, the terminal is restored. */
async function runShell(make:(terminal:Terminal,invalidate:()=>void)=>App,begin:(app:App)=>()=>void):Promise<void>{
 const terminal=new Terminal();
 let scheduled:NodeJS.Timeout|null=null;
 const draw=()=>{scheduled=null;const {columns,rows}=terminal.size;const frame=app.frame(columns,rows);terminal.draw(frame.lines,frame.cursor);};
 const invalidate=()=>{if(!scheduled)scheduled=setTimeout(draw,30);};
 const app=make(terminal,invalidate);
 let failure:unknown=null,end=()=>{};
 const fail=(error:unknown)=>{failure=error;app.quit();};
 process.on('uncaughtException',fail);process.on('unhandledRejection',fail);
 try{
  terminal.start(keys=>{void (async()=>{for(const key of keys){if(key.name==='ctrl'&&key.letter==='l')terminal.redraw();await app.handle(key);}invalidate();})().catch(fail);},()=>invalidate());
  end=begin(app);
  draw();
  await app.exited;
 }finally{
  if(scheduled)clearTimeout(scheduled);
  end();terminal.stop();
  process.off('uncaughtException',fail);process.off('unhandledRejection',fail);
  await Promise.all([...app.screens.values()].map(screen=>Promise.resolve(screen.close?.()).catch(()=>undefined)));
 }
 if(failure)throw failure;
}
export async function runTui(options:TuiOptions):Promise<void>{
 let built!:ReturnType<typeof buildApp>;
 await runShell((terminal,invalidate)=>{
  built=buildApp({...options,invalidate,colour:colourEnabled(process.stdout),mouse:{get on(){return terminal.mouse;},set:on=>terminal.setMouse(on)},suspend:work=>terminal.suspend(work)});
  return built.app;
 },app=>{
  const timer=setInterval(()=>void built.health(),15000);timer.unref();
  void built.health();
  app.go(options.screen);
  return ()=>clearInterval(timer);
 });
 const farewell=(built.screens.get('chat') as AgentScreen|undefined)?.farewell();
 if(farewell)process.stdout.write(farewell+'\n');
}

/** The log viewer of `agentos logs`: LogsScreen alone, Esc or q ends it. It reads files only, so it works while Control is down. */
export function buildLogs(options:{home:string;root:string;invalidate:()=>void;colour:boolean}):App{
 const paint=painter(options.colour),screens=new Map<ScreenId,Screen>();
 const app:App=new App(screens,'logs',paint,options.invalidate,{own:new Set<ScreenId>(),home:null,help:logsHelp});
 screens.set('logs',new LogsScreen({home:options.home,root:options.root,paint,client:async()=>(await ControlClient.forHome(options.home)).client,invalidate:options.invalidate,
  notify:(text,tone)=>app.notify(text,tone),go:(id,goOptions)=>app.go(id,goOptions),current:()=>app.current,modal:app,notice:()=>app.notice,quit:()=>app.quit()}));
 return app;
}
export async function runLogs(options:{home:string;root:string;name:LogName}):Promise<void>{
 await runShell((_terminal,invalidate)=>buildLogs({...options,invalidate,colour:colourEnabled(process.stdout)}),app=>{app.go('logs',{name:options.name});return ()=>{};});
}
