import {describe,expect,it} from 'vitest';
import {nativeCommands} from '@agent-os/contracts/native-agent';
import {completionItems,typedCommand,type CustomCommandEntry} from '../../apps/web/src/agent-chat-commands.ts';

const entry=(name:string,kind:'command'|'skill',extra:Partial<CustomCommandEntry>={}):CustomCommandEntry=>({name,description:'',argumentHint:'',kind,scope:kind==='skill'?'skill':'project',origin:'claude',displayPath:kind==='skill'?'스킬 '+name:'.claude/commands/'+name+'.md',...extra});
const custom=[entry('review','command',{description:'코드 검토',argumentHint:'[파일]'}),entry('frontend:component','command'),entry('skill:pdf-tools','skill',{description:'PDF'})];

describe('the "/" list of the chat input: built-ins, user commands, skills',()=>{
 it('reads the word being typed, with digits and : _ . -',()=>{
  expect([typedCommand('/'),typedCommand('/re'),typedCommand('/skill:pd'),typedCommand('/front-1_x.y'),typedCommand('/re view'),typedCommand('hello'),typedCommand('/etc/hosts')]).toEqual(['','re','skill:pd','front-1_x.y',undefined,undefined,undefined]);
 });
 it('offers built-ins first, then user commands with their description and argument hint, then skills',()=>{
  const all=completionItems('',nativeCommands,custom);
  // The user's own /review gives way to no built-in of that name: it replaces the built-in /review in the list.
  expect(all.slice(0,nativeCommands.length-1).every(item=>item.kind==='builtin')).toBe(true);
  expect(all.filter(item=>item.name==='review').map(item=>item.kind)).toEqual(['command']);
  expect(all.slice(nativeCommands.length-1).map(item=>[item.name,item.kind])).toEqual([['review','command'],['frontend:component','command'],['skill:pdf-tools','skill']]);
  expect(completionItems('rev',nativeCommands,custom)).toEqual([{name:'review',args:'[파일]',description:'코드 검토',kind:'command'}]);
  expect(completionItems('SKILL:p',nativeCommands,custom).map(item=>item.name)).toEqual(['skill:pdf-tools']);
  // No description: the file's place says where it is.
  expect(completionItems('front',nativeCommands,custom)[0]!.description).toContain('.claude/commands/frontend:component.md');
  expect(completionItems('mo',nativeCommands,custom).map(item=>item.name)).toEqual(['model','mode']);
 });
 it('offers nothing when no word is being typed, and works before the list loaded',()=>{
  expect(completionItems(undefined,nativeCommands,custom)).toEqual([]);
  expect(completionItems('us',nativeCommands,undefined).map(item=>item.name)).toEqual(['usage','usages']);
 });
});
