import {ControlClient} from './client.ts';
import {colourEnabled,painter} from './text.ts';
import {App,type AppContext,type ScreenId,type Screen} from './tui-app.ts';
import {ChatScreen} from './tui-chat.ts';
import {DoctorScreen,HomeScreen,LogsScreen,SettingsScreen} from './tui-screens.ts';
import {Terminal} from './tui-terminal.ts';

/*
 * `agentos` with no arguments (or doctor/chat in a terminal): the full-screen TUI. Builds the screens on one App shell (tui-app.ts) and
 * draws it on the terminal (tui-terminal.ts), redrawing at most every 30 ms. Whatever happens, the terminal is restored on the way out.
 */

export interface TuiOptions {home:string;root:string;screen:ScreenId;session?:string|undefined;newSession?:boolean|undefined}

/** The screens and their context, without a terminal (tests drive App directly). */
export function buildApp(options:TuiOptions&{invalidate:()=>void;colour:boolean;client?:ControlClient}){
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
 };
 screens.set('home',new HomeScreen(ctx));
 screens.set('doctor',new DoctorScreen(ctx));
 screens.set('chat',new ChatScreen(ctx,{session:options.session,newSession:options.newSession}));
 screens.set('settings',new SettingsScreen(ctx));
 screens.set('logs',new LogsScreen(ctx));
 app=new App(screens,options.screen,paint,options.invalidate);
 return {app,screens,ctx};
}

export async function runTui(options:TuiOptions):Promise<void>{
 const terminal=new Terminal();
 let scheduled:NodeJS.Timeout|null=null;
 const draw=()=>{scheduled=null;const {columns,rows}=terminal.size;const frame=built.app.frame(columns,rows);terminal.draw(frame.lines,frame.cursor);};
 const invalidate=()=>{if(!scheduled)scheduled=setTimeout(draw,30);};
 const built=buildApp({...options,invalidate,colour:colourEnabled(process.stdout)});
 const {app,screens}=built;
 let failure:unknown=null;
 const fail=(error:unknown)=>{failure=error;app.quit();};
 process.on('uncaughtException',fail);process.on('unhandledRejection',fail);
 try{
  terminal.start(keys=>{void (async()=>{for(const key of keys){if(key.name==='ctrl'&&key.letter==='l')terminal.redraw();await app.handle(key);}invalidate();})().catch(fail);},()=>invalidate());
  app.go(options.screen);
  draw();
  await app.exited;
 }finally{
  if(scheduled)clearTimeout(scheduled);
  terminal.stop();
  process.off('uncaughtException',fail);process.off('unhandledRejection',fail);
  await Promise.all([...screens.values()].map(screen=>Promise.resolve(screen.close?.()).catch(()=>undefined)));
 }
 if(failure)throw failure;
}
