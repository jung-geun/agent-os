/*
 * A tab that stays open across a zero-downtime update still holds the old index, whose lazy chunks (/assets/feeds-<hash>.js) are gone.
 * When a chunk fails to load, compare the server's current index (assets/index-<hash>.js) with the one this tab runs: different →
 * reload once (sessionStorage guard against loops); same → a real network error, the caller shows its error screen.
 */
export const staleChunkMessage='AgentOS가 새 버전으로 업데이트되어 화면을 새로 불러옵니다…';
const chunkErrorPattern=/Failed to fetch dynamically imported module|Importing a module script failed|error loading dynamically imported module|Unable to preload CSS|\b404\b/i;
export function isChunkLoadError(error:unknown):boolean{
 const text=error instanceof Error?error.name+' '+error.message:typeof error==='string'?error:error&&typeof error==='object'&&'message' in error?String((error as {message:unknown}).message):'';
 return chunkErrorPattern.test(text);
}
const indexAsset=/assets\/index-[A-Za-z0-9_-]+\.js/;
export function indexAssetOf(html:string):string|null{return indexAsset.exec(html)?.[0]??null;}
export const reloadGuardKey='agentos:stale-chunk-reload';
export const reloadGuardMs=10_000;
export type ChunkRecovery='not-chunk'|'same-version'|'reloading'|'guarded'|'unknown';
export interface ChunkRecoveryDeps{
 currentAsset():string|null;
 fetchIndex():Promise<string>;
 storage:Pick<Storage,'getItem'|'setItem'>|null;
 now():number;
 reload():void;
}
export function browserDeps():ChunkRecoveryDeps{
 return {
  currentAsset:()=>{for(const s of Array.from(document.querySelectorAll('script[type="module"][src]'))){const found=indexAsset.exec(s.getAttribute('src')??'');if(found)return found[0];}return null;},
  fetchIndex:async()=>{const r=await fetch('/?stale-chunk-check='+Date.now(),{cache:'no-store',headers:{accept:'text/html'}});if(!r.ok)throw new Error('index '+r.status);return r.text();},
  storage:(()=>{try{return window.sessionStorage;}catch{return null;}})(),
  now:()=>Date.now(),
  reload:()=>window.location.reload(),
 };
}
/** Returns 'reloading' when a reload was started (show staleChunkMessage); anything else means: show the normal error screen. */
export async function recoverFromStaleChunk(error:unknown,deps:ChunkRecoveryDeps=browserDeps()):Promise<ChunkRecovery>{
 if(!isChunkLoadError(error))return 'not-chunk';
 const mine=deps.currentAsset();if(!mine)return 'unknown';
 let latest:string|null;
 try{latest=indexAssetOf(await deps.fetchIndex());}catch{return 'unknown';}
 if(!latest)return 'unknown';
 if(latest===mine)return 'same-version';
 const last=Number(deps.storage?.getItem(reloadGuardKey)??0);
 if(Number.isFinite(last)&&last>0&&deps.now()-last<reloadGuardMs)return 'guarded';
 try{deps.storage?.setItem(reloadGuardKey,String(deps.now()));}catch{/* storage blocked: reload anyway, once per page load */}
 deps.reload();
 return 'reloading';
}
export function installStaleChunkListener(target:Window=window,deps?:ChunkRecoveryDeps):void{
 target.addEventListener('vite:preloadError',event=>{void recoverFromStaleChunk((event as Event&{payload?:unknown}).payload,deps);});
}
