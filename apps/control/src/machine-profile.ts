import {totalmem} from 'node:os';
/** Node reports zero for no operating-system constraint. Use the smaller budget, never total host RAM through a cgroup. */
export function effectiveMemoryBytes(physical=totalmem(),constraint=process.constrainedMemory()){
 return constraint>0?Math.min(physical,constraint):physical;
}
/**
 * Host defaults only; callers apply explicit options/stored owner settings first. The number of sub-agents is the same on a small
 * computer (owner, 2026-12-26: waiting for slots cost more than it saved); its heavy commands are limited by their own slots.
 */
export function machineProfile(bytes=effectiveMemoryBytes()){
 const small=bytes<=8*1024**3;
 return {small,suggestionSessions:small?64:256,documentCacheEntries:small?1:4,childrenPerRun:small?12:64,activeAgents:64,concurrentMainRuns:small?4:8,perAccount:12,backgroundJobs:small?2:6,browserIdleMs:small?120000:600000,outputWorkerIdleMs:small?1000:5000};
}
export const hostProfile=machineProfile();
