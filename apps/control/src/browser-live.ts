import type {LiveBrowserEngine} from '@agent-os/contracts/browser';
import type {BrowserViewer} from './browser-stream.ts';

export interface BrowserLiveSource {
 joinViewer(viewer:BrowserViewer):Promise<()=>void>;
 viewerInput(viewer:BrowserViewer,raw:unknown):void;
}
export interface ChromeLiveSource extends BrowserLiveSource {
 liveEngine():Promise<LiveBrowserEngine>;
 onLiveEngine(listener:(engine:LiveBrowserEngine)=>void):()=>void;
}

/** A single authorized socket can follow the effective engine, including a fallback to the sandbox. */
export class BrowserLiveConnection {
 private current?:{engine:LiveBrowserEngine;viewer:BrowserViewer;leave?:()=>void};
 private unsubscribe?:()=>void;
 private closed=false;
 constructor(private readonly viewer:BrowserViewer,private readonly sandbox:BrowserLiveSource,private readonly chrome?:ChromeLiveSource){}
 async start(){
  if(this.closed)return;
  this.unsubscribe=this.chrome?.onLiveEngine(engine=>{void this.select(engine).catch(()=>this.viewer.close(1011,'Browser stream unavailable'));});
  const initial=await this.chrome?.liveEngine()??'sandbox';
  if(!this.current)await this.select(initial);
 }
 private source(engine:LiveBrowserEngine){return engine==='chrome'?this.chrome!:this.sandbox;}
 private async select(engine:LiveBrowserEngine){
  if(this.closed||this.current?.engine===engine)return;
  const previous=this.current;
  const selected:{engine:LiveBrowserEngine;viewer:BrowserViewer;leave?:()=>void}={engine,viewer:{
   sendEvent:event=>{if(this.current===selected)this.viewer.sendEvent(event.type==='hello'?{...event,engine}:event);},
   sendFrame:frame=>{if(this.current===selected)this.viewer.sendFrame(frame);},
   buffered:()=>this.viewer.buffered(),
   close:(code,reason)=>{if(this.current===selected)this.viewer.close(code,reason);},
  }};
  this.current=selected;previous?.leave?.();
  if(previous)this.viewer.sendEvent({type:'ended',reason:'stopped'});
  const leave=await this.source(engine).joinViewer(selected.viewer);
  if(this.current!==selected)leave();else this.current.leave=leave;
 }
 input(raw:unknown){const current=this.current;if(current)this.source(current.engine).viewerInput(current.viewer,raw);}
 close(){this.closed=true;this.unsubscribe?.();const previous=this.current;this.current=undefined;previous?.leave?.();}
}
