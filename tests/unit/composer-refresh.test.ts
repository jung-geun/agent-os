import {QueryClient} from '@tanstack/react-query';
import {expect,it} from 'vitest';
import {refreshChoice,refreshConversation} from '../../apps/web/src/composer-refresh.ts';
it('only refetches dependencies of the changed conversation model or mode',async()=>{
 for(const kind of ['mode','model'] as const){const cache=new QueryClient();const keys=[['sessions'],['status','one'],['status','two'],['permission-mode','one'],['permission-mode','two'],['session-git','one'],['questions']];
 for(const key of keys)cache.setQueryData(['native-agent',...key],1);await refreshChoice(cache,kind,'one');
 expect(keys.filter(key=>cache.getQueryState(['native-agent',...key])?.isInvalidated)).toEqual(kind==='model'?[keys[0],keys[1]]:[keys[0],keys[3],keys[6]]);cache.clear();}
});

it('a normal send keeps unrelated chat resources warm',async()=>{
 const cache=new QueryClient(),keys=[['sessions'],['queue','here'],['questions','all'],['questions','session:here'],['queue','other'],['questions','session:other'],['session-git','here'],['connections']];
 for(const key of keys)cache.setQueryData(['native-agent',...key],0);
 await refreshConversation(cache,'here','send');
 expect(keys.filter(key=>cache.getQueryState(['native-agent',...key])?.isInvalidated)).toEqual(keys.slice(0,4));cache.clear();
});

it('a preset updates the session model and mode; inherited defaults update modes in other sessions too',async()=>{
 const {refreshCommand}=await import('../../apps/web/src/composer-refresh.ts');
 const cache=new QueryClient(),keys=[['permission-mode','here'],['permission-mode','other'],['status','here'],['status','other'],['session-git','here']];
 for(const key of keys)cache.setQueryData(['native-agent',...key],0);
 const stale=()=>keys.filter(k=>cache.getQueryState(['native-agent',...k])?.isInvalidated);
 await refreshCommand(cache,'here',{name:'model',args:''});expect(stale()).toEqual([]);
 await refreshCommand(cache,'here',{name:'preset',args:'code'});expect(stale()).toEqual([keys[0],keys[2]]);
 await refreshChoice(cache,'mode',null);expect(stale()).toEqual([keys[0],keys[1],keys[2]]);cache.clear();
});
