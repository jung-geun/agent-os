import {join} from 'node:path';
import {ControlClient} from './client.ts';
import {colourEnabled,painter} from './text.ts';
import {App,type AppContext,type ScreenId,type Screen} from './tui-app.ts';
import {AgentScreen,type AgentOptions} from './tui-agent.ts';
import {DoctorScreen,HomeScreen,LogsScreen,SettingsScreen} from './tui-screens.ts';
import {SetupScreen,type SetupDeps} from './tui-setup.ts';
import {Terminal} from './tui-terminal.ts';

/*
 * `agentos` with no arguments in a terminal, `agentos tui [screen]`, `agentos chat`: the agent TUI (docs/tui.md). The conversation
 * (tui-agent.ts), wizard (tui-setup.ts) and management screens share the shell's header, navigation and footer; Esc brings the
 * conversation back from a management screen. Tab cycles tabs unless the composer is completing a command or path.
 * The App shell (tui-app.ts) is drawn on the terminal (tui-terminal.ts: line-diffing frames, synchronized output) at most every 30 ms.
 * Whatever happens, the terminal is restored on the way out.
 */

export interface TuiOptions {home:string;root:string;screen:ScreenId;session?:string|undefined;newSession?:boolean|undefined}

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
export function buildApp(options:TuiOptions&{invalidate:()=>void;colour:boolean;client?:ControlClient;setup?:SetupDeps;agent?:Partial<AgentOptions>}){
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
  quit:()=>app.quit(),
 };
 const health=async()=>{try{app.connection=(await (await ctx.client()).health()).ok;}catch{app.connection=false;}ctx.invalidate();};
 const workspace=join(options.home,'native-workspace');
 screens.set('chat',new AgentScreen(ctx,{session:options.session,newSession:options.newSession,workspace,webUrl:()=>webUrl(options.home),setup:true,focus:true,...options.agent}));
 screens.set('setup',new SetupScreen(ctx,options.setup??setupDeps(options.home,options.root,ctx.client)));
 screens.set('home',new HomeScreen(ctx,()=>app.issues));
 screens.set('doctor',new DoctorScreen(ctx,count=>{app.issues=count;}));
 screens.set('settings',new SettingsScreen(ctx));
 screens.set('logs',new LogsScreen(ctx));
 app=new App(screens,options.screen,paint,options.invalidate,{screens:new Set<ScreenId>(['chat','setup']),home:'chat'});
 return {app,screens,ctx,health};
}

export async function runTui(options:TuiOptions):Promise<void>{
 const terminal=new Terminal();
 let scheduled:NodeJS.Timeout|null=null;
 const draw=()=>{scheduled=null;const {columns,rows}=terminal.size;const frame=built.app.frame(columns,rows);terminal.draw(frame.lines,frame.cursor);};
 const invalidate=()=>{if(!scheduled)scheduled=setTimeout(draw,30);};
 const built=buildApp({...options,invalidate,colour:colourEnabled(process.stdout)});
 const {app,screens}=built;
 const healthTimer=setInterval(()=>void built.health(),15000);healthTimer.unref();
 let failure:unknown=null;
 const fail=(error:unknown)=>{failure=error;app.quit();};
 process.on('uncaughtException',fail);process.on('unhandledRejection',fail);
 try{
  terminal.start(keys=>{void (async()=>{for(const key of keys){if(key.name==='ctrl'&&key.letter==='l')terminal.redraw();await app.handle(key);}invalidate();})().catch(fail);},()=>invalidate());
  void built.health();
  app.go(options.screen);
  draw();
  await app.exited;
 }finally{
  if(scheduled)clearTimeout(scheduled);
  clearInterval(healthTimer);terminal.stop();
  process.off('uncaughtException',fail);process.off('unhandledRejection',fail);
  await Promise.all([...screens.values()].map(screen=>Promise.resolve(screen.close?.()).catch(()=>undefined)));
 }
 if(failure)throw failure;
}
