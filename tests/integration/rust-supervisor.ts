import {spawn,type ChildProcessWithoutNullStreams} from 'node:child_process';
import {existsSync} from 'node:fs';
import {createInterface} from 'node:readline';
import {fileURLToPath} from 'node:url';
import {ControlRouter,type RouterStats,type RouterTarget} from '../../scripts/control-router.ts';
import {GenerationSwitcher,type DrainResult,type GenerationDeps,type GenerationProcess,type GenerationsFile,type SwitchResult,type generationDefaults} from '../../scripts/control-generations.ts';

/*
 * The Rust router and switcher (infra/host-tools/supervisor, binary supervisor_diff, cargo feature `diff`) behind the interface of the
 * TypeScript ones, so one test body checks both. Build: cargo build --release -p supervisor --features supervisor/diff in
 * infra/host-tools, or AGENTOS_SUPERVISOR_DIFF=<path of supervisor_diff>. Without it only the TypeScript side runs.
 */
export const supervisorDiff=process.env.AGENTOS_SUPERVISOR_DIFF??fileURLToPath(new URL('../../infra/host-tools/target/release/supervisor_diff',import.meta.url));
export type Implementation='TypeScript'|'Rust';
export const implementations:Implementation[]=existsSync(supervisorDiff)?['TypeScript','Rust']:['TypeScript'];

export class RustRouter {
 readonly child:ChildProcessWithoutNullStreams;target:RouterTarget|null=null;
 readonly #replies:((value:Record<string,unknown>)=>void)[]=[];#ended=false;
 constructor(options:{port:number}){
  this.child=spawn(supervisorDiff,['router',String(options.port)]);this.child.once('exit',()=>{this.#ended=true;for(const reply of this.#replies.splice(0))reply({});});
  this.child.stdin.on('error',()=>undefined);
  createInterface({input:this.child.stdout}).on('line',line=>this.#replies.shift()?.(JSON.parse(line)));
 }
 #ask(command?:Record<string,unknown>){return new Promise<Record<string,unknown>>(resolve=>{if(this.#ended){resolve({});return;}this.#replies.push(resolve);if(command)this.child.stdin.write(JSON.stringify(command)+'\n');});}
 async listen(){return Number((await this.#ask()).port);}
 async setTarget(target:RouterTarget|null){this.target=target;await this.#ask({op:'target',...target??{}});}
 async stats(){return await this.#ask({op:'stats'}) as unknown as RouterStats;}
 async openConnections(id:string){return (await this.stats()).open[id]??0;}
 async close(force=false){if(!this.#ended)await this.#ask({op:'close',force});this.child.kill();}
}

type Limits=Partial<typeof generationDefaults>;
export class RustSwitcher {
 readonly child:ChildProcessWithoutNullStreams;readonly #pending=new Map<number,{resolve(value:unknown):void;reject(error:Error):void}>();#next=0;
 constructor(private readonly deps:GenerationDeps,public state:GenerationsFile){
  this.child=spawn(supervisorDiff,['switcher']);this.child.stderr.pipe(process.stderr);this.child.stdin.on('error',()=>undefined);this.child.unref();
  this.child.once('exit',()=>{for(const waiting of this.#pending.values())waiting.reject(new Error('supervisor_diff ended'));});
  createInterface({input:this.child.stdout}).on('line',line=>{void this.#line(JSON.parse(line) as Record<string,unknown>);});
  this.#write({op:'init',state});
 }
 #write(value:unknown){this.child.stdin.write(JSON.stringify(value)+'\n');}
 async #line(line:Record<string,unknown>){
  if(line.done!=null){
   const waiting=this.#pending.get(Number(line.done));this.#pending.delete(Number(line.done));
   if(typeof line.error==='string')waiting?.reject(new Error(line.error));else waiting?.resolve(line.value);
   return;
  }
  try{this.#write({answer:line.ask,value:await this.#dependency(String(line.method),line.args as never[])??null});}
  catch(error){this.#write({answer:line.ask,error:error instanceof Error?error.message:String(error)});}
 }
 async #dependency(method:string,args:never[]):Promise<unknown>{
  switch(method){
   case 'setTarget':return this.deps.router.setTarget(args[0]!);
   case 'save':this.state=args[0]!;return this.deps.save(args[0]!);
   case 'log':return this.deps.log?.(args[0]!);
   case 'now':return (this.deps.now??Date.now)();
   case 'sleep':return this.deps.sleep?this.deps.sleep(args[0]!):new Promise(resolve=>setTimeout(resolve,args[0]!));
   case 'call':{const [port,path,body,timeout]=args as unknown as [number,string,unknown,number];return this.deps.call(port,path,body??undefined,timeout);}
   default:return (this.deps as unknown as Record<string,(...args:unknown[])=>unknown>)[method]!(...args);
  }
 }
 #run<T>(command:Record<string,unknown>){return new Promise<T>((resolve,reject)=>{const request=this.#next++;this.#pending.set(request,{resolve:resolve as (value:unknown)=>void,reject});this.#write({...command,request});});}
 switchTo(input:{version:string;root:string},options:Limits={}){return this.#run<SwitchResult>({op:'switch',...input,options});}
 watchDrain(process:GenerationProcess,options:Limits&{upgradeId?:string}={}){return this.#run<DrainResult>({op:'drain',process,options});}
}
export const newRouter=(implementation:Implementation,options:{port:number}):ControlRouter|RustRouter=>implementation==='Rust'?new RustRouter(options):new ControlRouter(options);
export const newSwitcher=(implementation:Implementation,deps:GenerationDeps,state:GenerationsFile):GenerationSwitcher|RustSwitcher=>implementation==='Rust'?new RustSwitcher(deps,state):new GenerationSwitcher(deps,state);
