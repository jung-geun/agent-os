import {z} from 'zod';

const bytes=z.number().int().nonnegative().safe();
export const HostMemoryPressure=z.object({level:z.union([z.literal(1),z.literal(2),z.literal(4)]),availableBytes:bytes.nullable()}).strict();
export const HostProcessMetrics=z.object({
 pid:z.number().int().positive(),name:z.string().min(1).max(256),
 cpuPercent:z.number().finite().nonnegative().nullable(),rssBytes:bytes,
 // Cumulative user + system CPU seconds; percent remains one logical core = 100%.
 cpuTimeSeconds:z.number().finite().nonnegative().nullable().default(null),
 // macOS uses a bounded effective UID label ("UID 501"), without account lookups.
 threadCount:bytes.nullable().default(null),user:z.string().min(1).max(256).nullable().default(null),
 disk:z.object({readBytesPerSecond:z.number().finite().nonnegative(),writtenBytesPerSecond:z.number().finite().nonnegative()}).strict().nullable(),
 network:z.object({receivedBytesPerSecond:z.number().finite().nonnegative(),sentBytesPerSecond:z.number().finite().nonnegative()}).strict().nullable(),
 // Independent cumulative counters may exist before interval rates. Null is
 // unavailable (including uint64 totals above the exact JS integer range).
 diskTotals:z.object({readBytes:bytes.nullable(),writtenBytes:bytes.nullable()}).strict().nullable().default(null),
 networkTotals:z.object({receivedBytes:bytes.nullable(),sentBytes:bytes.nullable(),receivedPackets:bytes.nullable(),sentPackets:bytes.nullable()}).strict().nullable().default(null),
}).strict();
export const SystemMetrics=z.object({
 sampledAt:bytes,
 reportedAt:bytes,
 host:z.object({
  platform:z.string(),architecture:z.string(),uptimeSeconds:z.number().nonnegative(),
  publicIp:z.union([z.ipv4(),z.ipv6()]).nullable().default(null),
  cpu:z.object({logicalCores:z.number().int().positive(),usagePercent:z.number().min(0).max(100).nullable(),userPercent:z.number().min(0).max(100).nullable(),systemPercent:z.number().min(0).max(100).nullable(),loadAverage:z.array(z.number().nonnegative()).length(3)}).strict(),
  // Darwin VM: used = anonymous - purgeable + wired + physical compressor.
  // Available = genuinely free + file-backed/purgeable cache (reclaimable
  // estimate, not kernel MemAvailable). Cached overlaps available; wired and
  // compressed overlap used. Legacy freeBytes remains unchanged outside breakdown.
  memory:z.object({totalBytes:bytes,freeBytes:bytes,breakdown:z.object({usedBytes:bytes,availableBytes:bytes,cachedBytes:bytes,freeBytes:bytes,wiredBytes:bytes,compressedBytes:bytes}).strict().refine(value=>value.availableBytes===value.freeBytes+value.cachedBytes&&value.usedBytes>=value.wiredBytes+value.compressedBytes).nullable()}).strict(),
  memoryPressure:z.union([z.literal('normal'),z.literal('warning'),z.literal('critical')]).nullable().default(null),
  processes:z.object({rows:z.array(HostProcessMetrics).max(4096),omittedCount:z.number().int().nonnegative()}).strict().nullable().default(null),
  disk:z.object({totalBytes:bytes,availableBytes:bytes,availableImportantBytes:bytes.nullable().default(null)}).strict().nullable(),
  gpu:z.object({usagePercent:z.number().finite().min(0).max(100)}).strict().nullable(),
  network:z.object({receivedBytesPerSecond:z.number().finite().nonnegative(),sentBytesPerSecond:z.number().finite().nonnegative(),interfaceCount:z.number().int().positive()}).strict().nullable(),
  power:z.object({totalWatts:z.number().finite().positive(),scope:z.literal('system')}).strict().nullable(),
 }).strict(),
 control:z.object({rssBytes:bytes,uptimeSeconds:z.number().nonnegative()}).strict(),
 compute:z.object({
  metric:z.object({sampledAt:bytes,dockerMemTotal:bytes,unmanagedRss:bytes,capacityBytes:bytes,hostPressure:z.boolean(),hostMemory:HostMemoryPressure.nullable()}).strict().nullable(),
  fresh:z.boolean(),reservedBytes:bytes,
 }).strict().nullable(),
 issues:z.array(z.enum(['host_disk_unavailable','host_disk_capacity_unavailable','compute_unavailable','host_gpu_unavailable','host_network_unavailable','host_power_unavailable','host_memory_breakdown_unavailable'])),
}).strict();
export type SystemMetrics=z.infer<typeof SystemMetrics>;
