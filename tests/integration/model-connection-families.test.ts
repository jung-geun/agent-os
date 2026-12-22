import {describe,expect,it} from 'vitest';
import {connectionFamilies,connectionFamilyId,splitFamilies,tileColumns,tileTarget} from '../../apps/web/src/model-connection-families.ts';
import {providerAccountOptions} from '../../apps/web/src/provider-account-kinds.ts';

const provider=(id:string,label=id)=>({id,label,chat:true,authMethods:[{id:'key',label:'API key',kind:'api_key'}]});

describe('AI provider screen families',()=>{
 it('groups Gemini transports for display while preserving account and add identities',()=>{
  const google=provider('google'),cli=provider('antigravity-cli');
  const accounts=[{id:'a',providerId:'google',status:'configured'},{id:'b',providerId:'antigravity-cli',status:'configured'},{id:'c',providerId:'google',status:'disconnected'}];
  const [gemini]=connectionFamilies([google,cli],accounts);
  expect(gemini).toMatchObject({id:'google',label:'Gemini',providers:[google,cli],connections:accounts.slice(0,2)});
  expect(gemini?.connections[1]).toBe(accounts[1]);
  expect(connectionFamilyId(cli.id)).toBe(google.id);
  expect(providerAccountOptions(google)).toEqual(expect.arrayContaining([
   expect.objectContaining({kind:'api_key',state:'available'}),
   expect.objectContaining({kind:'cli',cliEngine:'antigravity'}),
  ]));
 });
 it('splits registered providers from the ones to add, and neither lists nor counts a disconnected connection',()=>{
  const retired={id:'retired-1',providerId:'retired',status:'configured'};
  const off=[{id:'off-1',providerId:'groq',status:'disconnected'},{id:'off-2',providerId:'openai',status:'disconnected'},{id:'off-3',providerId:'gone',status:'disconnected'}];
  const families=connectionFamilies([provider('openai'),provider('groq','Groq')],[retired,{id:'on',providerId:'openai',status:'configured'},...off]);
  const {registered,addable}=splitFamilies(families);
  // An account whose provider left the catalog is still shown; a disconnected one makes no family of its own.
  expect(registered.map(family=>[family.id,family.connections.map(item=>item.id)])).toEqual([['openai',['on']],['retired',['retired-1']]]);
  expect(addable).toMatchObject([{id:'groq',connections:[]}]);
 });
 it('makes no tile for a provider without a sign-in method AgentOS supports',()=>{
  const none={id:'silent',label:'Silent',chat:true,authMethods:[]},refused={id:'apple-fm',label:'Apple Foundation Models',chat:true,authMethods:[{id:'local',label:'on-device',kind:'custom'}]};
  const voice={...provider('voice'),chat:false},cloud={id:'anthropic-vertex',label:'Anthropic Vertex',chat:true,authMethods:[{id:'service-account',label:'service account',kind:'custom'}]};
  expect(connectionFamilies([none,refused,voice,cloud,provider('groq')],[]).map(family=>family.id)).toEqual(['anthropic-vertex','groq']);
 });
 it('moves by rows and columns in the grid, wraps sideways and supports Home and End',()=>{
  expect(tileTarget('ArrowLeft',0,3)).toBe(2);
  expect(tileTarget('ArrowRight',2,3)).toBe(0);
  expect(tileTarget('ArrowDown',1,7,3)).toBe(4);
  expect(tileTarget('ArrowDown',5,7,3)).toBe(5);
  expect(tileTarget('ArrowUp',4,7,3)).toBe(1);
  expect(tileTarget('ArrowUp',1,7,3)).toBe(1);
  expect(tileTarget('Home',1,3)).toBe(0);
  expect(tileTarget('End',1,3)).toBe(2);
  expect(tileTarget('Tab',1,3)).toBeUndefined();
  expect(tileColumns([{offsetTop:4},{offsetTop:4},{offsetTop:90}])).toBe(2);
 });
});
