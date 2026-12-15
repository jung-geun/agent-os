import type {AgentEvent,RunInput,AgentProfile} from './index.ts';
export interface SandboxRef{agentId:string;name:string;id:string;workspace:'default';generation:number}
export interface SandboxSpec{agentId:string;generation:number;imageDigest:string;workVolume:string;libraryVolume:string;policy:Record<string,unknown>;providers:string[];cpu:number;memoryMiB:number;command?:string[]}
export type ObservedSandboxState='pending'|'running'|'stopped'|'failed'|'deleted'|'reconciling';
export interface SandboxStatus{ref:SandboxRef;state:ObservedSandboxState;error?:string;policyRevision?:string}
export interface InteractiveEvent{stream:'stdout'|'stderr';data:Buffer}
export type ExecEvent=InteractiveEvent|{type:'exit';exitCode:number};
export interface TerminalTransport{output:AsyncIterable<ExecEvent>;done:Promise<number>;write(bytes:Buffer):void;resize(cols:number,rows:number):void;closeInput():void;cancel():void}
export interface ForwardHandle{localPort:number;close():Promise<void>}
export interface PolicyRevision{id:string;applied:boolean}
export interface SandboxRuntime{
 create(spec:SandboxSpec):Promise<SandboxRef>;
 inspect(ref:SandboxRef):Promise<SandboxStatus>;
 start(ref:SandboxRef):Promise<void>;
 stop(ref:SandboxRef):Promise<void>;
 remove(ref:SandboxRef):Promise<void>;
 openTerminal(ref:SandboxRef,argv:string[]):Promise<TerminalTransport>;
 exec(ref:SandboxRef,argv:string[],signal?:AbortSignal):AsyncIterable<ExecEvent>;
 forwardRunner(ref:SandboxRef):Promise<ForwardHandle>;
 forwardPort(ref:SandboxRef,target:{serviceId:string;port:number}):Promise<ForwardHandle>;
 applyNetworkPolicy(ref:SandboxRef,policy:Record<string,unknown>):Promise<PolicyRevision>;
}
export interface RunnerIdentity{agentId:string;sandboxId:string;generation:number;credential:string}
export interface RunnerActiveRun{runId:string;sessionId:string;leaseEpoch:number;state:'running'|'cancelling'|'succeeded'|'failed'|'cancelled'|'interrupted';nativeSessionId?:string;lastSourceSeq:number;ackSourceSeq:number;quiescent:boolean}
export interface RunnerRunStart{input:RunInput;profile:AgentProfile;leaseEpoch:number}
export interface RunnerEventRecord{sandboxId:string;generation:number;runId:string;sourceSeq:number;event:AgentEvent}
export interface RunnerConnection{
 inspect():Promise<RunnerActiveRun|null>;
 start(command:RunnerRunStart):Promise<void>;
 adopt(runId:string,expectedEpoch:number,newEpoch:number,credential:string):Promise<RunnerActiveRun>;
 cancel(runId:string,leaseEpoch:number):Promise<void>;
 ack(runId:string,sourceSeq:number):Promise<void>;
 close():Promise<void>;
}
