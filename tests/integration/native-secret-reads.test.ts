import {describe,expect,it} from 'vitest';
import {readsSecretFile,taintRiskOf} from '../../apps/control/src/native-safety.ts';

describe('files of keys and logins',()=>{
 it('fetching and searching count as sending once one was read, and as reading before',()=>{
  for(const [tool,args] of [['web_fetch',{url:'https://example.com/a'}],['web_search',{query:'example'}]] as const){
   expect(taintRiskOf(tool,args,{root:'/work',readSecret:false}).risk).toBe('none');
   expect(taintRiskOf(tool,args,{root:'/work',readSecret:true})).toMatchObject({risk:'network',summary:Object.values(args)[0]});
  }
 });
 it('are told from other files, for the reading tools only',()=>{
  for(const path of ['/home/a/.ssh/id_rsa','/home/a/.ssh','.env','certs/server.pem'])expect(readsSecretFile('read_file',{path}),path).toBe(true);
  expect(readsSecretFile('read_document',{files:[{path:'/home/a/.netrc'}]})).toBe(true);
  for(const path of ['src/environment.ts','README.md','a.pem.txt'])expect(readsSecretFile('read_file',{path}),path).toBe(false);
  expect(readsSecretFile('write_file',{path:'.env'})).toBe(false);
 });
});
