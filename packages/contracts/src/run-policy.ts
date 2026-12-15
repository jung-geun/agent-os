import {z} from 'zod';
import {PluginRisk,pluginRisks} from './plugin.ts';
type PluginRiskType=PluginRisk;

/*
 * Run Policy (docs/guest-safety.md §3): what a run may do depends on its effective role, decided by code, not by the prompt.
 * Pure data and schemas; the decisions live in apps/control/src/run-policy.ts.
 */

export const runRoles=['owner','manager','member','guest','system'] as const;
export const RunRole=z.enum(runRoles);
export type RunRole=z.infer<typeof RunRole>;

export const RolePolicy=z.object({
 tools:z.object({allow:z.array(PluginRisk).max(6),deny:z.array(z.string().min(1).max(120)).max(200).optional(),extraAllow:z.array(z.string().min(1).max(120)).max(200).optional()}).strict(),
 settings:z.enum(['change','read','none']),
 memory:z.enum(['read-write','read','none']),
 subAgents:z.boolean(),remote:z.boolean(),vm:z.boolean(),upgrade:z.boolean(),
 skills:z.enum(['all','read','none']),
 output:z.object({revealPaths:z.boolean(),revealSystem:z.boolean(),maxChars:z.number().int().positive().max(1_000_000).optional()}).strict(),
}).strict();
export type RolePolicy=z.infer<typeof RolePolicy>;

/** A partial override as stored in `safety.roles.member` / `safety.roles.guest`; nested objects are merged key by key. */
export const RolePolicyOverride=z.object({
 tools:RolePolicy.shape.tools.partial().strict().optional(),
 settings:RolePolicy.shape.settings.optional(),
 memory:RolePolicy.shape.memory.optional(),
 subAgents:z.boolean().optional(),remote:z.boolean().optional(),vm:z.boolean().optional(),upgrade:z.boolean().optional(),
 skills:RolePolicy.shape.skills.optional(),
 output:RolePolicy.shape.output.partial().strict().optional(),
}).strict();
export type RolePolicyOverride=z.infer<typeof RolePolicyOverride>;

const everyRisk:PluginRiskType[]=[...pluginRisks];
const noAdmin:PluginRiskType[]=pluginRisks.filter(risk=>risk!=='admin');

/** The §3.1 table. `exec` for member additionally needs an isolated exec sandbox (allowTool). */
export const defaultRolePolicies:Readonly<Record<RunRole,RolePolicy>>={
 owner:{tools:{allow:everyRisk},settings:'change',memory:'read-write',subAgents:true,remote:true,vm:true,upgrade:true,skills:'all',output:{revealPaths:true,revealSystem:true}},
 manager:{tools:{allow:everyRisk},settings:'change',memory:'read-write',subAgents:true,remote:true,vm:true,upgrade:true,skills:'all',output:{revealPaths:true,revealSystem:true}},
 member:{tools:{allow:['read','write-own','write','exec','network']},settings:'read',memory:'read-write',subAgents:true,remote:false,vm:false,upgrade:false,skills:'read',output:{revealPaths:false,revealSystem:false}},
 guest:{tools:{allow:['read']},settings:'none',memory:'none',subAgents:false,remote:false,vm:false,upgrade:false,skills:'none',output:{revealPaths:false,revealSystem:false}},
 // system reads settings (automations listed them before the run policy); changing stays refused.
 system:{tools:{allow:noAdmin},settings:'read',memory:'read-write',subAgents:true,remote:false,vm:false,upgrade:false,skills:'read',output:{revealPaths:true,revealSystem:true}},
};

/** Overrides are only meaningful for the roles the owner may tune. */
export const SafetyRolesOverrides=z.object({member:RolePolicyOverride.optional(),guest:RolePolicyOverride.optional()}).strict();
export type SafetyRolesOverrides=z.infer<typeof SafetyRolesOverrides>;

export const SafetyGuestChatOnly=z.boolean();
export const SafetyTaintConfirm=z.enum(['always','outside-workspace','off']);
export type SafetyTaintConfirm=z.infer<typeof SafetyTaintConfirm>;
export const SafetyOutputGuard=z.enum(['strict','standard','owner-off']);
export type SafetyOutputGuard=z.infer<typeof SafetyOutputGuard>;
export const safetySettingDefaults={guestChatOnly:true,taintConfirm:'outside-workspace' as SafetyTaintConfirm,outputGuard:'standard' as SafetyOutputGuard};

/** Merges a partial override over a policy: arrays are replaced, nested objects merged; the result is validated. */
export function mergeRolePolicy(base:RolePolicy,override:RolePolicyOverride|undefined):RolePolicy{
 if(!override)return base;
 const parsed=RolePolicyOverride.parse(override);
 const {tools,output,...flat}=parsed;
 const defined=Object.fromEntries(Object.entries(flat).filter(([,value])=>value!==undefined));
 return RolePolicy.parse({
  ...base,...defined,
  tools:{...base.tools,...Object.fromEntries(Object.entries(tools??{}).filter(([,value])=>value!==undefined))},
  output:{...base.output,...Object.fromEntries(Object.entries(output??{}).filter(([,value])=>value!==undefined))},
 });
}

/** All five policies with the owner's safety.roles.member / safety.roles.guest applied (invalid overrides throw ZodError). */
export function resolveRolePolicies(overrides?:SafetyRolesOverrides):Record<RunRole,RolePolicy>{
 const parsed=SafetyRolesOverrides.parse(overrides??{});
 return {...defaultRolePolicies,member:mergeRolePolicy(defaultRolePolicies.member,parsed.member),guest:mergeRolePolicy(defaultRolePolicies.guest,parsed.guest)};
}
