import type {NativeCommandName} from '@agent-os/contracts/native-agent';
import type {QueryClient} from '@tanstack/react-query';
/** Keep unrelated transcript, file, git, preset and integration queries warm. */
export function refreshChoice(cache:QueryClient,kind:'mode'|'model'|'preset'|'config',session:string|null){
 // A default mode change also changes every conversation that inherits it.
 const mode=session?['permission-mode',session]:['permission-mode'];
 const keys=kind==='mode'?[mode,['sessions'],['questions']]:kind==='model'?[['status',session],['sessions']]:kind==='preset'?[mode,['sessions'],['questions'],['status',session]]:[['status'],['fallbacks']];
 return Promise.all(keys.map(key=>cache.invalidateQueries({queryKey:['native-agent',...key]})));
}

/** Session-local mutations must not refetch providers, files, or other open windows. */
export function refreshConversation(cache:QueryClient,id:string|null,change:'send'|'question'|'branch'|'compact'){
 const keys=change==='question'?[['questions','session:'+id],['questions','all']]:change==='branch'?[['sessions'],['branches',id],['session-git',id],['context',id]]:change==='compact'?[['sessions'],['context',id]]:[['sessions'],['queue',id],['questions','session:'+id],['questions','all']];
 return Promise.all(keys.map(key=>cache.invalidateQueries({queryKey:['native-agent',...key]})));
}

/** A side command has no journal invalidation of its own. Read-only commands do no work here. */
export function refreshCommand(cache:QueryClient,id:string|null,command:{name:NativeCommandName;args:string}|null){
 if(!command)return;
 switch(command.name){
  case 'mode':case 'model':case 'preset':return command.args?refreshChoice(cache,command.name,id):undefined;
  case 'effort':case 'fast':return command.args?refreshChoice(cache,'config',id):undefined;
  case 'compact':case 'clear':return refreshConversation(cache,id,'compact');
  case 'fork':case 'clone':case 'rewind':return refreshConversation(cache,id,'branch');
  case 'queue':return command.args?cache.invalidateQueries({queryKey:['native-agent','queue',id]}):undefined;
  case 'neon':return cache.invalidateQueries({queryKey:['native-agent','neon',id]});
  case 'stop':return refreshConversation(cache,id,'send');
  case 'pin':case 'archive':case 'new':case 'resume':case 'sandbox':case 'style':return cache.invalidateQueries({queryKey:['native-agent','sessions']});
 }
}
