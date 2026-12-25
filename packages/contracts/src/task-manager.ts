import {z} from 'zod';

/**
 * Task manager (작업 관리자, apps/control/src/task-manager*.ts): owner-only process, resource and network views of the host, signals
 * and process launch. Every route is denied to agent credentials (agent-route-policy.ts). Command lines are masked with
 * secret-patterns before they leave Control; environments are never read.
 */
export const taskSignalNames=['SIGTERM','SIGINT','SIGHUP','SIGKILL','SIGSTOP','SIGCONT','SIGQUIT','SIGUSR1','SIGUSR2','SIGTSTP'] as const;
export type TaskSignalName=typeof taskSignalNames[number];
export const TaskSignalRequest=z.object({
 signal:z.union([z.enum(taskSignalNames),z.number().int().min(1).max(64)]),
 /** The process identity the owner saw (start time), so a recycled PID is never signalled. */
 startIdentity:z.string().min(1).max(64),
 /** Required for processes the server only warns about (AgentOS children, system daemons, stop/kill of the owner's session). */
 acknowledgeRisk:z.boolean().optional(),
}).strict();
export type TaskSignalRequest=z.infer<typeof TaskSignalRequest>;
export const TaskLaunchRequest=z.object({
 command:z.string().trim().min(1).max(4096),
 args:z.array(z.string().max(4096)).max(256).default([]),
 cwd:z.string().max(4096).optional(),
 /** false (default): argv without a shell. true: `/bin/sh -c command` (args become $1…). */
 shell:z.boolean().default(false),
}).strict();
export type TaskLaunchRequest=z.infer<typeof TaskLaunchRequest>;
export const TaskReverseDnsRequest=z.object({address:z.union([z.ipv4(),z.ipv6()])}).strict();

export type TaskProtectionLevel='ok'|'warn'|'deny';
export interface TaskProtection {level:TaskProtectionLevel;reasons:string[]}
export interface TaskProcess {
 pid:number;ppid:number;uid:number|null;user:string|null;name:string;
 /** Kernel state letter(s): R running, S sleeping, I idle, T stopped, Z zombie, U/D uninterruptible. */
 state:string;
 startedAt:number|null;startIdentity:string;
 cpuPercent:number|null;cpuTimeSeconds:number|null;rssBytes:number|null;threads:number|null;
 /** Masked command line, at most 512 characters in the list. */
 command:string;
 kernel:boolean;agentos:boolean;mine:boolean;
 protection:TaskProtection;
 disk:{readBytesPerSecond:number;writtenBytesPerSecond:number}|null;
 network:{receivedBytesPerSecond:number;sentBytesPerSecond:number}|null;
}
export interface TaskCommandView {limit:number;commands:{sessionId:string;runId:string;jobId:string|null;command:string;state:string;cpuPercent:number|null;rssBytes:number|null}[]}
export interface TaskProcessList {localCommands?:TaskCommandView;sampledAt:number;platform:string;selfUid:number|null;controlPid:number;rows:TaskProcess[];omitted:number;source:string;error:string|null}
export interface TaskConnection {
 pid:number|null;process:string|null;uid:number|null;
 protocol:'tcp'|'udp';family:'ipv4'|'ipv6';
 localAddress:string;localPort:number|null;remoteAddress:string|null;remotePort:number|null;
 state:string|null;listening:boolean;
}
export interface TaskProcessDetail extends TaskProcess {commandFull:string;openFiles:number|null;sockets:TaskConnection[];parentName:string|null;children:number}
export type TaskAddressScope='loopback'|'private'|'link-local'|'multicast'|'unspecified'|'shared'|'public';
export interface TaskRemoteHost {address:string;scope:TaskAddressScope;firstSeen:number;lastSeen:number;connections:number;peakConnections:number;samples:number;ports:number[];processes:string[];hostname:string|null}
export interface TaskNetwork {sampledAt:number;source:string;connections:TaskConnection[];truncated:boolean;error:string|null;remotes:TaskRemoteHost[];retentionHours:number}
export interface TaskInterface {name:string;up:boolean;addresses:string[];receivedBytes:number|null;sentBytes:number|null;receivedBytesPerSecond:number|null;sentBytesPerSecond:number|null}
export interface TaskVolume {device:string;mount:string;totalBytes:number;usedBytes:number;availableBytes:number}
export interface TaskGpu {name:string;usagePercent:number|null;memoryUsedBytes:number|null;memoryTotalBytes:number|null;source:string}
export interface TaskResources {
 sampledAt:number;platform:string;
 cpu:{model:string|null;cores:{userPercent:number|null;systemPercent:number|null}[]};
 memory:{totalBytes:number;swap:{totalBytes:number;usedBytes:number}|null;details:{label:string;bytes:number}[]};
 gpus:TaskGpu[];gpuNote:string|null;
 volumes:TaskVolume[];
 diskIo:{readBytesPerSecond:number|null;writtenBytesPerSecond:number|null;readOpsPerSecond:number|null;writeOpsPerSecond:number|null;devices:{name:string;readBytesPerSecond:number|null;writtenBytesPerSecond:number|null}[]}|null;
 interfaces:TaskInterface[];
}
export interface TaskLaunch {id:string;pid:number|null;label:string;shell:boolean;cwd:string;startedAt:number;exitedAt:number|null;exitCode:number|null;signal:string|null;running:boolean;output:string;truncated:boolean;error:string|null}
export interface TaskEvent {at:number;kind:'signal'|'launch';summary:string;outcome:'ok'|'denied'|'error'}
