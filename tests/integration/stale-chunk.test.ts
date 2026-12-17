import {mkdtemp,mkdir,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterAll,describe,expect,it} from 'vitest';
import {staleAssetFinder,releaseLayoutOf} from '../../apps/control/src/stale-assets.ts';
import {indexAssetOf,isChunkLoadError,recoverFromStaleChunk,reloadGuardKey,type ChunkRecoveryDeps} from '../../apps/web/src/stale-chunk.ts';

const home=await mkdtemp(join(tmpdir(),'stale-chunk-'));
afterAll(()=>rm(home,{recursive:true,force:true}));
const dist=(v:string)=>join(home,'releases',v,'lib','node_modules','@agentos-ai','agentos','apps','web','dist');
for(const v of ['0.1.25','0.1.26','0.1.27'])await mkdir(join(dist(v),'assets'),{recursive:true});
await writeFile(join(dist('0.1.26'),'assets','feeds-IHBPRvXX.js'),'old');
await writeFile(join(dist('0.1.27'),'assets','feeds-CNNr4wQx.js'),'new');
await writeFile(join(home,'secret-AAAAAAAA.js'),'x');

describe('stale assets (server)',()=>{
 it('serves a hashed file only an earlier release still has',async()=>{
  const finder=staleAssetFinder(dist('0.1.27'));
  expect(await finder.find('feeds-IHBPRvXX.js')).toBe(join(dist('0.1.26'),'assets','feeds-IHBPRvXX.js'));
  expect(await finder.find('feeds-IHBPRvXX.js')).not.toBeNull();
  expect(await finder.find('feeds-CNNr4wQx.js')).toBeNull();// current release is not searched
 });
 it('refuses missing files, odd names and traversal',async()=>{
  const finder=staleAssetFinder(dist('0.1.27'));
  for(const name of ['nope-ABCDEFGH.js','../../../../../../../../../secret-AAAAAAAA.js','..%2Fsecret-AAAAAAAA.js','feeds.js','index.html','a/b-ABCDEFGH.js','.hidden-ABCDEFGH.js'])expect(await finder.find(name)).toBeNull();
 });
 it('does nothing for a source install',async()=>{
  expect(releaseLayoutOf('/work/agentos/apps/web/dist/')).toBeNull();
  expect(await staleAssetFinder('/work/agentos/apps/web/dist/').find('feeds-IHBPRvXX.js')).toBeNull();
 });
});

const deps=(over:Partial<ChunkRecoveryDeps>={}):ChunkRecoveryDeps&{reloads:number;store:Map<string,string>}=>{
 const store=new Map<string,string>();
 const d:ChunkRecoveryDeps&{reloads:number;store:Map<string,string>}={reloads:0,store,currentAsset:()=>'assets/index-OLD11111.js',fetchIndex:async()=>'<script src="/assets/index-NEW22222.js"></script>',storage:{getItem:(k:string)=>store.get(k)??null,setItem:(k:string,v:string)=>{store.set(k,v);}},now:()=>1_000_000,reload:()=>{d.reloads++;},...over};
 return d;
};
const chunkError=new TypeError('Failed to fetch dynamically imported module: https://x/assets/feeds-IHBPRvXX.js');
describe('stale chunk recovery (web)',()=>{
 it('recognizes chunk errors',()=>{
  for(const m of ['Failed to fetch dynamically imported module: x','Importing a module script failed.','error loading dynamically imported module','HTTP 404'])expect(isChunkLoadError(new Error(m))).toBe(true);
  expect(isChunkLoadError(new Error('boom'))).toBe(false);
  expect(indexAssetOf('<script src="/assets/index-AbC_-1.js">')).toBe('assets/index-AbC_-1.js');
 });
 it('reloads once when the server index differs; a second failure shows the error',async()=>{
  const d=deps();
  expect(await recoverFromStaleChunk(chunkError,d)).toBe('reloading');
  expect(d.reloads).toBe(1);expect(d.store.has(reloadGuardKey)).toBe(true);
  expect(await recoverFromStaleChunk(chunkError,d)).toBe('guarded');
  expect(d.reloads).toBe(1);
 });
 it('may reload again after the guard window',async()=>{
  const d=deps();let t=1_000_000;(d as {now:()=>number}).now=()=>t;
  await recoverFromStaleChunk(chunkError,d);t+=11_000;
  expect(await recoverFromStaleChunk(chunkError,d)).toBe('reloading');expect(d.reloads).toBe(2);
 });
 it('keeps the error screen for the same version, other errors and failed checks',async()=>{
  const same=deps({fetchIndex:async()=>'<script src="/assets/index-OLD11111.js">'});
  expect(await recoverFromStaleChunk(chunkError,same)).toBe('same-version');expect(same.reloads).toBe(0);
  const other=deps();expect(await recoverFromStaleChunk(new Error('boom'),other)).toBe('not-chunk');expect(other.reloads).toBe(0);
  const down=deps({fetchIndex:async()=>{throw new Error('offline');}});
  expect(await recoverFromStaleChunk(chunkError,down)).toBe('unknown');expect(down.reloads).toBe(0);
 });
});
