import {describe,expect,it} from 'vitest';
import {connectionFamilies,connectionFamilyId,familyTabTarget} from '../../apps/web/src/model-connection-families.ts';
import {providerAccountOptions} from '../../apps/web/src/provider-account-kinds.ts';

const provider=(id:string,label=id)=>({id,label,chat:true,authMethods:[{id:'key',label:'API key',kind:'api_key'}]});

describe('model connection settings family tabs',()=>{
 it('groups Gemini transports for display while preserving account and add identities',()=>{
  const google=provider('google'),cli=provider('antigravity-cli');
  const accounts=[{id:'a',providerId:'google',status:'configured'},{id:'b',providerId:'antigravity-cli',status:'configured'},{id:'c',providerId:'google',status:'disconnected'}];
  const [gemini]=connectionFamilies([google,cli],accounts);
  expect(gemini).toMatchObject({id:'google',label:'Gemini',providers:[google,cli],connections:accounts});
  expect(gemini?.connections[1]).toBe(accounts[1]);
  expect(connectionFamilyId(cli.id)).toBe(google.id);
  expect(providerAccountOptions(google)).toEqual(expect.arrayContaining([
   expect.objectContaining({kind:'api_key',state:'available'}),
   expect.objectContaining({kind:'cli',cliEngine:'antigravity'}),
  ]));
 });
 it('includes zero-count add families and existing accounts absent from the catalog',()=>{
  const retired={id:'retired-1',providerId:'retired'};
  expect(connectionFamilies([provider('openai')],[retired])).toMatchObject([
   {id:'openai',connections:[]},{id:'retired',providers:[],connections:[retired]},
  ]);
 });
 it('wraps arrow navigation and supports Home and End',()=>{
  expect(familyTabTarget('ArrowLeft',0,3)).toBe(2);
  expect(familyTabTarget('ArrowRight',2,3)).toBe(0);
  expect(familyTabTarget('Home',1,3)).toBe(0);
  expect(familyTabTarget('End',1,3)).toBe(2);
  expect(familyTabTarget('Tab',1,3)).toBeUndefined();
 });
});
