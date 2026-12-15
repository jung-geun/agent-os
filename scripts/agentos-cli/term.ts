import {spawn} from 'node:child_process';
import type {AgentTerminals} from '../../apps/control/src/agent-terminals.ts';
import {isViewerChoice,viewerLabels,type ViewerChoice} from '../../apps/control/src/terminal-viewer.ts';
import type {CliCommand} from './args.ts';

/*
 * `agentos term list|attach|open`: the agent terminals (herdr-core) from this Mac's terminal. It talks to hc directly (no Control
 * needed); only `open` asks Control for the terminal.viewer setting (auto when Control is not reachable). attach runs
 * `hc attach tN` with this terminal's stdio (Ctrl+\ detaches); open starts a window of Ghostty/iTerm/Terminal.app.
 */
export interface TermIo {out:(text:string)=>void;err:(text:string)=>void}
export interface TermDeps {
 terminals:()=>Promise<AgentTerminals>;
 viewer:(home:string)=>Promise<ViewerChoice>;
 /** Runs `hc attach <address>` on the caller's terminal; resolves with its exit code. */
 attach:(hc:string,address:string)=>Promise<number>;
}
async function defaultDeps():Promise<TermDeps>{
 const {AgentTerminals}=await import('../../apps/control/src/agent-terminals.ts');
 return {
  terminals:async()=>new AgentTerminals(),
  viewer:async home=>{
   try{
    const {ControlClient}=await import('./client.ts');
    const {client}=await ControlClient.forHome(home);
    const item=(await client.settings()).items.find(entry=>entry.key==='terminal.viewer');
    return isViewerChoice(item?.value)?item.value:'auto';
   }catch{return 'auto';}
  },
  attach:(hc,address)=>new Promise<number>(done=>{const child=spawn(hc,['attach',address],{stdio:'inherit'});child.on('error',()=>done(1));child.on('exit',code=>done(code??0));}),
 };
}
const stateText={blocked:'답 기다림',working:'작업 중',idle:'대기',exited:'끝남'} as const;

export async function termCommand(command:Extract<CliCommand,{kind:'term'}>,home:string,io:TermIo,given?:TermDeps):Promise<number>{
 const deps=given??await defaultDeps();
 const terminals=await deps.terminals();
 try{
  if(command.action==='list'){
   const list=await terminals.list(true);
   if(!list.available){io.err(list.reason??'herdr-core(hc)를 쓸 수 없습니다.');return 1;}
   if(command.json){io.out(JSON.stringify(list,null,2));return 0;}
   if(!list.terminals.length){io.out('터미널이 없습니다.');return 0;}
   for(const item of list.terminals)io.out(item.address.padEnd(5)+(item.name??'').padEnd(14)+stateText[item.state].padEnd(10)+(item.program??'?').padEnd(12)+(item.cwd??''));
   io.out('\n이 터미널에서 붙기: agentos term attach <t>   ·   새 창으로 열기: agentos term open <t>');
   return 0;
  }
  const item=await terminals.get(command.target??'');
  if(command.action==='attach'){
   const hc=await (await import('../../apps/control/src/agent-terminals.ts')).AgentTerminals.findHcPath();
   if(!hc){io.err('herdr-core(hc)가 설치되어 있지 않습니다. https://herdr.dev 에서 설치하세요.');return 1;}
   return await deps.attach(hc,item.address);
  }
  const result=await terminals.openViewer(item.address,await deps.viewer(home));
  io.out(item.address+'을(를) '+viewerLabels[result.app]+' 새 창으로 열었습니다.');
  await result.cleanup;
  return 0;
 }catch(error){io.err(error instanceof Error?error.message:String(error));return 1;}
}
