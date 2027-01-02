import {parseRemote,UsageError,type RemoteCommand} from './args.ts';
import {runRemote,type RemoteDeps} from './remote.ts';
import type {Tone} from './text.ts';
import type {AppContext} from './tui-app.ts';

/** The words of a `/remote` line; quotes keep a path with spaces together. Nothing is expanded. */
export function slashWords(text:string):string[]{
 const words:string[]=[];let word='',started=false,quote='';
 for(const char of text){
  if(quote){if(char===quote)quote='';else word+=char;continue;}
  if(char==='"'||char==="'"){quote=char;started=true;continue;}
  if(/\s/.test(char)){if(started)words.push(word);word='';started=false;continue;}
  word+=char;started=true;
 }
 if(quote)throw new UsageError('따옴표가 닫히지 않았습니다.');
 if(started)words.push(word);
 return words;
}

/**
 * `/remote` in the agent TUI: the same commands and functions as `agentos remote`. Questions are the TUI's dialogs; `add`, `set` and `open`
 * hand the terminal to ssh (fingerprint question, remote TUI) and the screen comes back after. The result stays beside the conversation.
 */
export async function remoteSlash(args:string,ctx:Pick<AppContext,'home'|'modal'|'suspend'|'invalidate'|'notify'|'client'>,aside:(text:string,tone?:Tone)=>void,given:Partial<RemoteDeps>={}):Promise<void>{
 let command:RemoteCommand;
 try{command=parseRemote(slashWords(args));}catch(error){if(error instanceof UsageError){aside(error.message.replaceAll('agentos remote','/remote'),'warn');return;}throw error;}
 const suspend=ctx.suspend,said:string[]=[];
 ctx.notify('원격 서버를 확인하는 중…','accent');ctx.invalidate();
 try{
  const code=await runRemote(command,{home:ctx.home,out:text=>{said.push(text);},interactive:!!suspend,askDuringReads:false,
   // A dialog cuts what does not fit: a long list is read first (it scrolls), then agreed to.
   confirm:async(title,body,action)=>{
    if(body.length<=10)return ctx.modal.confirm({title,body,action});
    await ctx.modal.message({title:title+' — 끝까지 확인하고 Enter',body});
    return ctx.modal.confirm({title,body:[...body.filter(line=>/^(?:서버:|인증 정보 \d|대화 \d)/.test(line)),'앞에서 확인한 목록을 이 컴퓨터로 복제합니다.'],action});
   },
 terminal:suspend?work=>suspend(work):work=>work(),...given});
  ctx.notify('');
  if(said.length)aside(said.join('\n'),code===0?undefined:'warn');
 }catch(error){ctx.notify('');throw error;}
}
