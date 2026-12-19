import {browserDeps,indexAssetOf,reloadGuardKey,reloadGuardMs,type ChunkRecoveryDeps} from './stale-chunk.ts';

/*
 * A page left open across an AgentOS update (a browser tab, the phone's home-screen app) keeps running the web build it loaded, and
 * reads the new version's answers with its older strict schemas: a field the new version adds (owner, 2026-12-19: 0.1.36's
 * `origin.categoryName`) failed every session such a page opened ("Unrecognized key"). stale-chunk.ts only notices when a lazy chunk
 * is gone; this notices on the first API answer.
 *
 * Every API answer says which web build the server serves (`x-agentos-web: assets/index-<hash>.js`, main.ts). When it is not the build
 * this page runs, the page reloads at once (sharing stale-chunk.ts's guard, so a cached page cannot loop), unless the owner has typed
 * something not sent yet: then a bar asks for the reload.
 */
export const webBuildHeader='x-agentos-web';
export type BuildCheck='same'|'unknown'|'reloading'|'guarded'|'typing';

export function checkWebBuild(served:string|null,deps:ChunkRecoveryDeps,typing:()=>boolean):BuildCheck{
 const latest=served?indexAssetOf(served):null,mine=deps.currentAsset();
 if(!latest||!mine)return 'unknown';
 if(latest===mine)return 'same';
 if(typing())return 'typing';
 const last=Number(deps.storage?.getItem(reloadGuardKey)??0);
 if(Number.isFinite(last)&&last>0&&deps.now()-last<reloadGuardMs)return 'guarded';
 try{deps.storage?.setItem(reloadGuardKey,String(deps.now()));}catch{/* storage blocked: reload anyway, once per page load */}
 deps.reload();
 return 'reloading';
}

let handled=false;
/** Called with the header of each API answer (api.ts); acts once per page. */
export function noteWebBuild(served:string|null){
 if(handled||!served||typeof document==='undefined')return;
 const result=checkWebBuild(served,browserDeps(),typing);
 if(result==='same'||result==='unknown')return;
 handled=true;
 if(result!=='reloading')showBar();
}

/** Text typed and not sent yet would be lost by a reload. */
function typing(){
 return [...document.querySelectorAll('textarea,input[type="text"],input:not([type])')].some(item=>(item as HTMLInputElement).value.trim()!=='');
}

function showBar(){
 if(document.getElementById('agentos-new-build'))return;
 const bar=document.createElement('div');
 bar.id='agentos-new-build';bar.setAttribute('role','status');
 bar.style.cssText='position:fixed;left:50%;bottom:max(16px,env(safe-area-inset-bottom));transform:translateX(-50%);z-index:2147483000;display:flex;gap:12px;align-items:center;padding:10px 14px;border-radius:8px;background:var(--surface,#fff);color:var(--text,#17202a);border:1px solid var(--border-strong,#9aa7b4);box-shadow:0 6px 24px rgb(0 0 0/.18);font:14px/1.4 system-ui,sans-serif;max-width:calc(100vw - 32px)';
 const text=document.createElement('span');
 text.textContent='AgentOS가 새 버전으로 업데이트되었습니다. 새로고침하면 새 화면을 씁니다.';
 const button=document.createElement('button');
 button.type='button';button.textContent='새로고침';
 button.style.cssText='min-height:30px;padding:0 12px;border-radius:5px;border:0;background:var(--accent,#2563eb);color:#fff;font:inherit;cursor:pointer;white-space:nowrap';
 button.addEventListener('click',()=>location.reload());
 bar.append(text,button);
 document.body.append(bar);
}
