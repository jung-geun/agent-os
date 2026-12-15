import {readdir,readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {describe,expect,it} from 'vitest';
import {agentRoutePolicies} from '../../apps/control/src/agent-route-policy.ts';

/**
 * Control refuses to start when a registered route is missing from the inventory (the onRoute hook), and an upgrade that adds
 * a route without classifying it is rolled back at the start step. This finds such a route before it is proposed.
 */
describe('route inventory covers the routes in the source',()=>{
 it('classifies every literal app.<method>(path) route',async()=>{
  const dir=join(import.meta.dirname,'../../apps/control/src');
  const known=new Set(agentRoutePolicies.map(([method,url])=>method+' '+url));
  const missing:string[]=[];
  for(const name of (await readdir(dir)).filter(file=>file.endsWith('.ts'))){
   const text=await readFile(join(dir,name),'utf8');
   for(const match of text.matchAll(/\bapp\.(get|post|put|delete|patch)\(\s*'(\/api\/[^']*)'\s*[,)]/g)){
    const key=match[1]!.toUpperCase()+' '+match[2]!;
    if(!known.has(key))missing.push(name+': '+key);
   }
  }
  expect(missing).toEqual([]);
 });
});
