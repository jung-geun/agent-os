import type {PluginMethod,PluginRoutePolicy} from '@agent-os/contracts/plugin';

/*
 * The second route policy table (docs/plugins.md §5.1 step 3, work unit W2): rows made by pluginRoutePolicyRows() from the manifests the
 * plugin host discovered. Kept in its own module without other imports so agent-route-policy.ts can read it without an import cycle.
 *
 * Integration (I1, agent-route-policy.ts — not done here):
 *   import {pluginRoutePolicy} from './plugin-policy.ts';
 *   return agentRoutePolicies.findLast(([m,p])=>m===normalized&&p===path)?.[2] ?? pluginRoutePolicy(normalized,path);
 * The host fills the table in PluginHost.load(), which must run before the routes are registered (the onRoute check in
 * agent-principal.ts asks agentRoutePolicy() for every route as it is added).
 */
export interface PluginRoutePolicyRow {pluginId:string;method:PluginMethod;path:string;policy:PluginRoutePolicy;legacy:boolean;bodyLimit?:number}

let rows:readonly PluginRoutePolicyRow[]=[];

/** Replaces the plugin rows (the host calls this once per load). */
export function setPluginRoutePolicies(next:readonly PluginRoutePolicyRow[]):void{rows=Object.freeze(next.map(row=>Object.freeze({...row})));}
export function pluginRoutePolicies():readonly PluginRoutePolicyRow[]{return rows;}
/** Policy of a registered plugin route (exact method and Fastify path pattern; HEAD counts as GET), or undefined when no plugin declared it. */
export function pluginRoutePolicy(method:string,path:string):PluginRoutePolicy|undefined{
 const normalized=method==='HEAD'?'GET':method;
 return rows.findLast(row=>row.method===normalized&&row.path===path)?.policy;
}
