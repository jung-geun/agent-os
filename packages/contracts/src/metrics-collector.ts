/*
 * The background metrics collector (apps/control/src/prometheus-service.ts): a Prometheus server and node_exporter that AgentOS installs
 * under <home>/runtime/prometheus and runs on loopback ports, shown in the 작업 관리자 (모니터 / 기록). Plain view types shared by Control
 * and the web console.
 */
export type CollectorKind='prometheus'|'node_exporter';
export type CollectorPhase='disabled'|'unsupported'|'installing'|'starting'|'running'|'error'|'standby';

export interface CollectorProcessView {
 kind:CollectorKind;version:string;installed:boolean;running:boolean;pid:number|null;port:number;
 /** Resident memory of the process (ps / procfs), null when unknown. */
 rssBytes:number|null;
 /** The value is the Go runtime's total (go_memstats_sys_bytes), not the resident size (ps could not run, Prometheus on macOS). */
 rssApproximate?:boolean;
 startedAt:number|null;
}
export interface CollectorTargetView {job:string;health:'up'|'down'|'unknown';lastScrapeAt:number|null;lastScrapeSeconds:number|null;lastError:string|null}
export interface CollectorStatus {
 enabled:boolean;phase:CollectorPhase;
 /** Whether Prometheus answers queries now (the 작업 관리자 uses it, otherwise the built-in metrics history). */
 queryable:boolean;
 message:string|null;lastError:string|null;
 /** While binaries download: received / total bytes. */
 progress:{kind:CollectorKind;receivedBytes:number;totalBytes:number|null}|null;
 settings:{scrapeIntervalSec:number;retentionDays:number;maxMB:number;memoryLimitMB:number;prometheusPort:number;exporterPort:number};
 processes:CollectorProcessView[];
 targets:CollectorTargetView[];
 storage:{path:string;bytes:number|null;headSeries:number|null;oldestAt:number|null};
 /** Whether this Control process runs the collectors (the leader) or only reads them. */
 leader:boolean;
 platform:string|null;
}
export interface PromSeries {labels:Record<string,string>;points:[number,number][]}
export interface PromQueryResult {resultType:'matrix'|'vector'|'scalar'|'string';series:PromSeries[];truncated:boolean;warnings:string[]}
