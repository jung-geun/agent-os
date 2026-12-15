import {z} from 'zod';
import {Edition} from './edition.ts';

/*
 * AgentOS plugin contract (docs/plugins.md §4-§7, work unit W1). Pure schemas, types and validation helpers: no I/O, no node imports,
 * so Control (loader, route gate, tool registry), the web shell and the CLI/TUI can all use the same definitions.
 *
 * Naming: a plugin manifest is `plugin.json` with format `agentos-plugin/1`. Paths and keys inside a manifest are relative to the plugin;
 * the host adds `/api/plugins/<id>` to routes (pluginRoutePath), `plugins.<id>.` to setting keys (pluginSettingKey; the on/off row is
 * `plugins.<id>.enabled`, so `enabled` is reserved as a relative key) and `plugin.<id>.` to secret names
 * (pluginSecretName). Only first-party migrated plugins may keep their old names (`legacyRoutes`, `legacy.settingKeys`, `legacy.appIds`).
 */

export const pluginFormat='agentos-plugin/1';
export const pluginStateFormat='agentos-plugins-state/1';
export const firstPartyPublisher='agentos';

/** Draft limits of the design (§4.1). */
export const pluginLimits={
 manifestBytes:64*1024,apps:8,aliasesPerApp:8,controlPanel:16,routes:64,legacyRoutes:64,tools:16,settings:64,secrets:16,skills:8,capabilities:32,
 integrityFiles:500,legacyData:8,guideChars:1024,routeBodyLimit:16*1024*1024,rpcMessageBytes:1024*1024,rpcTimeoutMs:60_000,activateTimeoutMs:10_000,
 pathChars:200,settingStringMax:4000,settingEnumValues:32,idChars:40
} as const;

/* ---------- primitives and naming rules ---------- */

/** `^[a-z][a-z0-9-]{1,39}$`, globally unique. */
export const pluginIdPattern=/^[a-z][a-z0-9-]{1,39}$/;
export const PluginId=z.string().regex(pluginIdPattern,'플러그인 id는 영문 소문자로 시작하는 영문 소문자·숫자·하이픈 2-40자여야 합니다.');

const semverCore='(0|[1-9]\\d*)\\.(0|[1-9]\\d*)\\.(0|[1-9]\\d*)';
const semverTail='(?:-[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*)?(?:\\+[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*)?';
export const semverPattern=new RegExp('^'+semverCore+semverTail+'$');
export const PluginVersion=z.string().max(64).regex(semverPattern,'버전은 semver(예: 1.4.0)여야 합니다.');

type Sv=[number,number,number];
function parseSv(v:string):Sv|null{const m=new RegExp('^v?'+semverCore+semverTail+'$').exec(v.trim());return m?[Number(m[1]),Number(m[2]),Number(m[3])]:null;}
function cmpSv(a:Sv,b:Sv):number{for(let i=0;i<3;i+=1)if(a[i]!==b[i])return a[i]!<b[i]!?-1:1;return 0;}
/** A semver range as the manifests use it: comparators (>=,>,<=,<,=) joined by spaces (AND) and `||` (OR); also `*`, `x`-less partials are not supported. */
const comparator=/^(>=|<=|>|<|=)?\s*v?(\d+(?:\.\d+){0,2})(?:[-+][0-9A-Za-z.+-]+)?$/;
function rangeSets(range:string):string[][]|null{
 const text=range.trim();if(!text||text.length>100)return null;
 const sets=text.split('||').map(part=>part.trim().replace(/(>=|<=|>|<|=)\s+/g,'$1').split(/\s+/).filter(Boolean));
 if(sets.some(set=>!set.length||set.some(c=>c!=='*'&&!comparator.test(c))))return null;
 return sets;
}
export function isSemverRange(range:string):boolean{return rangeSets(range)!==null;}
/** True when `version` (prerelease/build ignored) satisfies `range`; false on an invalid version or range. Partial versions (`<2`, `>=1.2`) are padded with zeros; `=1`/`1` match the whole 1.x line. */
export function satisfiesRange(version:string,range:string):boolean{
 const v=parseSv(version),sets=rangeSets(range);if(!v||!sets)return false;
 return sets.some(set=>set.every(c=>{
  if(c==='*')return true;
  const m=comparator.exec(c)!;const nums=m[2]!.split('.').map(Number);const t:Sv=[nums[0]!,nums[1]??0,nums[2]??0];const r=cmpSv(v,t);
  switch(m[1]){case '>=':return r>=0;case '>':return nums.length===1?v[0]>nums[0]!:nums.length===2?v[0]>nums[0]!||(v[0]===nums[0]&&v[1]>t[1]):r>0;case '<=':return r<=0;case '<':return r<0;
   default:return nums.length===1?v[0]===nums[0]:nums.length===2?v[0]===nums[0]&&v[1]===nums[1]:r===0;}
 }));
}
export const SemverRange=z.string().refine(isSemverRange,'engines.agentos는 semver 범위(예: ">=0.9.0 <2")여야 합니다.');

/** A relative file path inside the plugin folder: optional `./`, segments of [A-Za-z0-9_][A-Za-z0-9._-]*, so no `..`, no hidden files, no backslashes. */
const segment=/^[A-Za-z0-9_][A-Za-z0-9._-]*$/;
export function isPluginFilePath(value:string):boolean{
 if(value.length>pluginLimits.pathChars)return false;
 const rest=value.startsWith('./')?value.slice(2):value;
 if(!rest)return false;
 const parts=rest.split('/');
 return parts.every(p=>segment.test(p)&&p!=='node_modules');
}
export const PluginFilePath=z.string().refine(isPluginFilePath,'플러그인 폴더 안의 상대 경로(숨김 파일·.. ·node_modules 불가)여야 합니다.');
const SvgPath=PluginFilePath.refine(p=>p.toLowerCase().endsWith('.svg'),'아이콘은 .svg 파일이어야 합니다.');
const CodePath=PluginFilePath.refine(p=>/\.(?:ts|tsx|js|jsx|mjs)$/.test(p),'진입점은 .ts/.tsx/.js/.jsx/.mjs 파일이어야 합니다.');
const HtmlPath=PluginFilePath.refine(p=>/\.html?$/.test(p),'ui는 .html 파일이어야 합니다.');

const routeSegment=/^(?::[A-Za-z][A-Za-z0-9_]{0,31}|[A-Za-z0-9._~-]+)$/;
/** A route path inside the plugin: `/` or `/a/:id/b`; no query, no `..`, no empty segments, no wildcard. */
export function isPluginRoutePath(value:string):boolean{
 if(value.length>pluginLimits.pathChars||!value.startsWith('/'))return false;
 if(value==='/')return true;
 const parts=value.slice(1).split('/');
 return parts.every(p=>routeSegment.test(p)&&p!=='.'&&p!=='..');
}
export const PluginRoutePath=z.string().refine(isPluginRoutePath,'라우트 경로는 "/"로 시작하는 상대 경로(쿼리·..·빈 구간·* 불가)여야 합니다.');
/** The exact `/api/...` path of a first-party legacy route (§5.1): never under /api/plugins and never a different shape than a route path. */
export const LegacyRoutePath=z.string().refine(v=>v.startsWith('/api/')&&!/^\/api\/plugins(?:\/|$)/.test(v)&&isPluginRoutePath(v),'legacyRoutes 경로는 /api/ 아래의 기존 경로여야 합니다(/api/plugins 제외).');

export function pluginRoutePrefix(id:string):string{return '/api/plugins/'+id;}
/** Absolute route path of a manifest route (`/` maps to the prefix itself). */
export function pluginRoutePath(id:string,path:string):string{return path==='/'?pluginRoutePrefix(id):pluginRoutePrefix(id)+path;}
/** True when `url`'s path (no query) is the plugin's route space, for the host's gate. */
export function isUnderPluginPrefix(id:string,path:string):boolean{const p=pluginRoutePrefix(id);return path===p||path.startsWith(p+'/');}
/** Plugin setting keys (relative `dream.enabled`): dot-separated lowerCamel words, never already prefixed. */
export const pluginSettingKeyPattern=/^[a-z][a-zA-Z0-9]{0,31}(?:\.[a-z][a-zA-Z0-9]{0,31}){0,3}$/;
/** `enabled` is reserved: `plugins.<id>.enabled` is the plugin's own on/off row (pluginEnabledKey). */
export const reservedPluginSettingKeys:readonly string[]=['enabled'];
export function isPluginSettingKey(key:string):boolean{return key.length<=64&&pluginSettingKeyPattern.test(key)&&!/^plugins?\./.test(key)&&!reservedPluginSettingKeys.includes(key);}
export const PluginSettingKey=z.string().refine(isPluginSettingKey,'설정 키는 매니페스트 안에서는 접두사 없는 상대 키(예: dream.enabled)여야 합니다.');
/** Catalog key of a plugin setting (§5.4): `plugins.<id>.<key>`, the same group as the on/off row. */
export function pluginSettingKeyPrefix(id:string):string{return 'plugins.'+id+'.';}
export function pluginSettingKey(id:string,key:string):string{return pluginSettingKeyPrefix(id)+key;}
/** Catalog key of the on/off row of a plugin (§5.4): `plugins.<id>.enabled`. */
export function pluginEnabledKey(id:string):string{return 'plugins.'+id+'.enabled';}
/** True when `fullKey` is exactly a plugin's own namespaced key (`plugins.<id>.<rel>`, a valid relative key) or its `plugins.<id>.enabled` row. */
export function isOwnPluginSettingKey(id:string,fullKey:string):boolean{
 if(fullKey===pluginEnabledKey(id))return true;
 const prefix=pluginSettingKeyPrefix(id);
 return fullKey.startsWith(prefix)&&isPluginSettingKey(fullKey.slice(prefix.length));
}
export const pluginSecretKeyPattern=/^[a-z][a-zA-Z0-9-]{0,39}$/;
/** PrivateStore name of a plugin secret/store value: `plugin.<id>.<key>` (fits the store's ^[a-z0-9][a-z0-9_.-]{0,100}$ rule after lowercasing check). */
export function pluginSecretName(id:string,key:string):string{return 'plugin.'+id+'.'+key;}
/** PrivateStore names allow only lowercase: the host lowercases plugin store names; this tells whether a name needs no change. */
export function pluginStoreNameValid(name:string):boolean{return /^[a-z0-9][a-z0-9_.-]{0,60}$/.test(name);}
/** Default app id of a new plugin: `plugin.<id>[.<name>]` (§5.2). */
export function pluginAppId(id:string,name?:string):string{return name?'plugin.'+id+'.'+name:'plugin.'+id;}
export const pluginAppIdPattern=/^[a-z][a-z0-9-]{1,39}(?:\.[a-z][a-z0-9-]{0,39}){0,2}$/;
export function pluginEventName(id:string,name:string):string{return 'plugin.'+id+'.'+name;}
export function pluginDataDir(id:string):string{return 'plugin-data/'+id;}

/* ---------- risk and capabilities (§5.3, §6.1) ---------- */

export const pluginRisks=['read','write-own','write','exec','network','admin'] as const;
export const PluginRisk=z.enum(pluginRisks);
export type PluginRisk=z.infer<typeof PluginRisk>;
export const pluginRiskLabels:Record<PluginRisk,string>={read:'읽기 전용','write-own':'자기 데이터만 쓰기',write:'파일·외부 상태 변경',exec:'명령 실행',network:'외부 송신',admin:'설정·권한·업그레이드·결제'};
/** Risks a third-party plugin tool may not declare (§6.1 `agent.tools`). */
export const thirdPartyForbiddenRisks:readonly PluginRisk[]=['admin','exec'];

export const pluginRoles=['main','coding','task'] as const;
export const PluginRole=z.enum(pluginRoles);
export type PluginRole=z.infer<typeof PluginRole>;

export const simpleCapabilities=['routes','agent.tools','agent.memory-provider','settings.own','secrets.own','fs.data','docker','restart','dev','agent.sessions.read','models.light'] as const;
export type SimpleCapability=typeof simpleCapabilities[number];
export const parameterizedCapabilities=['settings.read','fs.read','fs.write','net.outbound','host-bridge','process.spawn','events.publish','events.subscribe'] as const;
export type ParameterizedCapability=typeof parameterizedCapabilities[number];
export type CapabilityName=SimpleCapability|ParameterizedCapability;

const hostPattern=/^(?:\*\.)?(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*(?::\d{1,5})?$/;
const eventPatternRe=/^[a-z][a-z0-9-]*(?:\.(?:[a-z0-9-]+|\*))*$/;
const secretLike=/secret|token|password|passwd|credential|api[-_.]?key|private/i;
/** `fs.read:`/`fs.write:` roots are `home/<path>` or `workspace/<path>`; `<home>/private` is never allowed (§6.1). */
export function isPluginFsRoot(root:string):boolean{
 if(root.length>pluginLimits.pathChars)return false;
 const m=/^(home|workspace)(?:\/(.+))?$/.exec(root);if(!m)return false;
 const rest=m[2];if(rest===undefined)return m[1]==='workspace';// bare `home` would include private/
 const parts=rest.split('/');
 if(!parts.every(p=>segment.test(p)||p==='*'))return false;
 return !(m[1]==='home'&&parts[0]==='private');
}
const argCheck:Record<ParameterizedCapability,(arg:string)=>boolean>={
 'settings.read':a=>/^[A-Za-z0-9._*-]{1,64}$/.test(a)&&!secretLike.test(a),
 'fs.read':isPluginFsRoot,
 'fs.write':isPluginFsRoot,
 'net.outbound':a=>a.length<=253&&hostPattern.test(a),
 'host-bridge':a=>/^[a-z][a-z0-9_.-]{0,63}$/.test(a),
 'process.spawn':a=>/^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/.test(a),
 'events.publish':a=>a.length<=64&&eventPatternRe.test(a),
 'events.subscribe':a=>a.length<=64&&eventPatternRe.test(a)
};
export interface ParsedCapability{name:CapabilityName;arg?:string}
/** Splits and validates one capability string; null when it is unknown, has a missing/extra argument or an invalid one. */
export function parseCapability(value:string):ParsedCapability|null{
 if(value.length>300)return null;
 if((simpleCapabilities as readonly string[]).includes(value))return {name:value as SimpleCapability};
 const i=value.indexOf(':');if(i<1)return null;
 const name=value.slice(0,i),arg=value.slice(i+1);
 if(!(parameterizedCapabilities as readonly string[]).includes(name)||!arg)return null;
 return argCheck[name as ParameterizedCapability](arg)?{name:name as ParameterizedCapability,arg}:null;
}
export const PluginCapability=z.string().refine(v=>parseCapability(v)!==null,'알 수 없거나 형식이 잘못된 권한(capability)입니다.');
export type PluginCapability=string;
/** Capabilities only first-party plugins may hold; each one also names the plugins that may (§6.1). */
export const firstPartyOnlyCapabilities:readonly CapabilityName[]=['agent.memory-provider','restart','dev'];
/** Risk shown on the install/approval card. */
export function capabilityRisk(value:string):'low'|'medium'|'high'{
 const c=parseCapability(value);if(!c)return 'high';
 switch(c.name){
  case 'routes':case 'settings.own':case 'fs.data':case 'agent.tools':case 'events.subscribe':return 'low';
  case 'secrets.own':case 'net.outbound':case 'events.publish':case 'fs.read':case 'settings.read':case 'agent.sessions.read':case 'models.light':return 'medium';
  default:return 'high';
 }
}
/** True when every capability in `requested` is in `approved` (exact string match; the third-party update rule §5.5). */
export function capabilitiesWithin(requested:readonly string[],approved:readonly string[]):boolean{const set=new Set(approved);return requested.every(c=>set.has(c));}

/* ---------- manifest parts ---------- */

export const pluginInstallMethods=['source','npm','container','os'] as const;
export const PluginInstallMethod=z.enum(pluginInstallMethods);
export type PluginInstallMethod=z.infer<typeof PluginInstallMethod>;
export const pluginGroups=['작업','시스템','자료','플러그인'] as const;
export const PluginGroup=z.enum(pluginGroups);
export const pluginTones=['blue','coral','slate','teal','violet'] as const;
export const PluginTone=z.enum(pluginTones);
export const PluginMethod=z.enum(['GET','POST','PUT','PATCH','DELETE']);
export type PluginMethod=z.infer<typeof PluginMethod>;
/** Agent access to a route (agent-route-policy.ts); third-party plugins may only declare `deny`. */
export const PluginRoutePolicy=z.enum(['allow','deny','owner-approval']);
export type PluginRoutePolicy=z.infer<typeof PluginRoutePolicy>;

const Text=(max:number)=>z.string().trim().min(1).max(max);
const NoControl=(max:number)=>z.string().trim().min(1).max(max).refine(v=>!/[\u0000-\u001f\u007f]/.test(v),'제어 문자는 쓸 수 없습니다.');

export const PluginAppPath=z.string().max(pluginLimits.pathChars).refine(v=>v.startsWith('/')&&!v.startsWith('//')&&!/[\\\u0000-\u0020\u007f?#]/.test(v)&&!v.split('/').some(p=>p==='..'||p==='.'),'앱 경로 형식이 올바르지 않습니다.')
 .refine(v=>!/(?:^|\/)(?:auth|oauth|oauth2|sign-in|signin|login|callback|consent)(?:\/|$)/i.test(v),'로그인·OAuth류 경로는 쓸 수 없습니다.');

export const PluginApp=z.strictObject({
 id:z.string().regex(pluginAppIdPattern,'앱 id 형식이 올바르지 않습니다.'),
 title:NoControl(60),
 icon:SvgPath.optional(),
 tone:PluginTone.default('slate'),
 group:PluginGroup.default('플러그인'),
 path:PluginAppPath,
 aliases:z.array(PluginAppPath).max(pluginLimits.aliasesPerApp).default([]),
 width:z.number().int().min(320).max(4000).default(900),
 height:z.number().int().min(240).max(3000).default(640),
 launcher:z.boolean().default(true),
 summary:NoControl(200).optional()
});
export type PluginApp=z.infer<typeof PluginApp>;

export const PluginControlPanelTile=z.strictObject({
 id:z.string().regex(/^[a-z][a-z0-9-]{0,39}$/),
 title:NoControl(60),
 group:NoControl(40),
 path:PluginAppPath
});
export type PluginControlPanelTile=z.infer<typeof PluginControlPanelTile>;

export const PluginRouteDecl=z.strictObject({
 method:PluginMethod,
 path:PluginRoutePath,
 agent:PluginRoutePolicy.default('deny'),
 bodyLimit:z.number().int().min(0).max(pluginLimits.routeBodyLimit).optional()
});
export type PluginRouteDecl=z.infer<typeof PluginRouteDecl>;
export const PluginLegacyRouteDecl=PluginRouteDecl.extend({path:LegacyRoutePath});
export type PluginLegacyRouteDecl=z.infer<typeof PluginLegacyRouteDecl>;

export const PluginToolDecl=z.strictObject({
 name:z.string().regex(/^[a-z][a-z0-9_]{1,63}$/,'도구 이름은 영문 소문자·숫자·밑줄 2-64자여야 합니다.'),
 roles:z.array(PluginRole).min(1).max(3).refine(r=>new Set(r).size===r.length,'역할이 중복되었습니다.'),
 risk:PluginRisk
});
export type PluginToolDecl=z.infer<typeof PluginToolDecl>;

export const PluginSettingWho=z.enum(['manager','owner']);
export const PluginSettingLevel=z.enum(['normal','confirm','approval']);
const settingBase={key:PluginSettingKey,who:PluginSettingWho.default('manager'),level:PluginSettingLevel.default('normal'),description:NoControl(300).optional()};
export const PluginSettingDecl=z.discriminatedUnion('type',[
 z.strictObject({...settingBase,type:z.literal('boolean'),default:z.boolean()}),
 z.strictObject({...settingBase,type:z.literal('integer'),default:z.number().int(),min:z.number().int().optional(),max:z.number().int().optional()}),
 z.strictObject({...settingBase,type:z.literal('number'),default:z.number().finite(),min:z.number().finite().optional(),max:z.number().finite().optional()}),
 z.strictObject({...settingBase,type:z.literal('string'),default:z.string().max(pluginLimits.settingStringMax),maxLength:z.number().int().min(1).max(pluginLimits.settingStringMax).optional()}),
 z.strictObject({...settingBase,type:z.literal('enum'),values:z.array(z.string().min(1).max(64)).min(1).max(pluginLimits.settingEnumValues),default:z.string().min(1).max(64)})
]).superRefine((s,ctx)=>{
 const bad=(message:string)=>ctx.addIssue({code:'custom',message,path:['default']});
 if(s.type==='integer'||s.type==='number'){
  if(s.min!==undefined&&s.max!==undefined&&s.min>s.max)ctx.addIssue({code:'custom',message:'min이 max보다 큽니다.',path:['min']});
  if(s.min!==undefined&&s.default<s.min)bad('기본값이 min보다 작습니다.');
  if(s.max!==undefined&&s.default>s.max)bad('기본값이 max보다 큽니다.');
 }
 if(s.type==='string'&&s.maxLength!==undefined&&s.default.length>s.maxLength)bad('기본값이 maxLength보다 깁니다.');
 if(s.type==='enum'){
  if(new Set(s.values).size!==s.values.length)ctx.addIssue({code:'custom',message:'values가 중복되었습니다.',path:['values']});
  if(!s.values.includes(s.default))bad('기본값이 values에 없습니다.');
 }
});
export type PluginSettingDecl=z.infer<typeof PluginSettingDecl>;

export const PluginSecretDecl=z.strictObject({key:z.string().regex(pluginSecretKeyPattern,'비밀 키 형식이 올바르지 않습니다.'),label:NoControl(80)});
export type PluginSecretDecl=z.infer<typeof PluginSecretDecl>;

const Sha256=z.string().regex(/^sha256-[0-9a-f]{64}$/,'sha256-<hex 64자> 형식이어야 합니다.');
export const PluginIntegrity=z.strictObject({
 files:z.record(PluginFilePath,Sha256).refine(f=>Object.keys(f).length<=pluginLimits.integrityFiles,'무결성 목록이 너무 큽니다.'),
 signature:z.string().min(1).max(512).nullable().default(null)
});
export type PluginIntegrity=z.infer<typeof PluginIntegrity>;

const HomeRelative=z.string().max(pluginLimits.pathChars).refine(v=>{const parts=v.split('/');return parts.length>0&&parts.every(p=>segment.test(p))&&parts[0]!=='private';},'<home> 아래 상대 경로여야 하며 private은 불가입니다.');
export const PluginData=z.strictObject({dir:HomeRelative.optional(),legacy:z.array(HomeRelative).max(pluginLimits.legacyData).default([])});
export const PluginLegacy=z.strictObject({
 appIds:z.array(z.string().regex(/^[a-z][a-z0-9-]{1,39}$/)).max(pluginLimits.apps).default([]),
 settingKeys:z.array(z.string().regex(/^[a-z][a-zA-Z0-9._-]{0,63}$/)).max(pluginLimits.settings).default([])
});

/* ---------- manifest ---------- */

const ManifestObject=z.strictObject({
 format:z.literal(pluginFormat),
 id:PluginId,
 name:NoControl(60),
 version:PluginVersion,
 publisher:z.string().regex(/^[a-z][a-z0-9-]{1,39}$/,'publisher 형식이 올바르지 않습니다.'),
 description:NoControl(300).optional(),
 engines:z.strictObject({agentos:SemverRange}),
 dev:z.boolean().default(false),
 defaultEnabled:z.boolean().default(true),
 installMethods:z.array(PluginInstallMethod).min(1).max(4).optional(),
 editions:z.array(Edition).min(1).max(3).optional(),
 capabilities:z.array(PluginCapability).max(pluginLimits.capabilities).default([]),
 server:z.strictObject({entry:CodePath}).optional(),
 web:z.strictObject({entry:CodePath.optional(),ui:HtmlPath.optional()}).optional(),
 apps:z.array(PluginApp).max(pluginLimits.apps).default([]),
 controlPanel:z.array(PluginControlPanelTile).max(pluginLimits.controlPanel).default([]),
 routes:z.array(PluginRouteDecl).max(pluginLimits.routes).default([]),
 legacyRoutes:z.array(PluginLegacyRouteDecl).max(pluginLimits.legacyRoutes).default([]),
 tools:z.array(PluginToolDecl).max(pluginLimits.tools).default([]),
 settings:z.array(PluginSettingDecl).max(pluginLimits.settings).default([]),
 secrets:z.array(PluginSecretDecl).max(pluginLimits.secrets).default([]),
 skills:z.array(PluginFilePath).max(pluginLimits.skills).default([]),
 data:PluginData.default({legacy:[]}),
 legacy:PluginLegacy.default({appIds:[],settingKeys:[]}),
 integrity:PluginIntegrity.optional()
});

function duplicates(values:string[]):string|undefined{const seen=new Set<string>();for(const v of values){if(seen.has(v))return v;seen.add(v);}return undefined;}

export const PluginManifest=ManifestObject.superRefine((m,ctx)=>{
 const add=(message:string,path:(string|number)[])=>ctx.addIssue({code:'custom',message,path});
 const firstParty=m.publisher===firstPartyPublisher;
 const caps=m.capabilities.map(parseCapability);
 const has=(name:CapabilityName)=>caps.some(c=>c?.name===name);
 const dup=duplicates(m.capabilities);if(dup)add('권한이 중복되었습니다: '+dup,['capabilities']);

 // declared features need their capability (§6.1)
 if((m.routes.length||m.legacyRoutes.length)&&!has('routes'))add('routes를 선언하려면 "routes" 권한이 필요합니다.',['capabilities']);
 if(m.tools.length&&!has('agent.tools'))add('tools를 선언하려면 "agent.tools" 권한이 필요합니다.',['capabilities']);
 if(m.settings.length&&!has('settings.own'))add('settings를 선언하려면 "settings.own" 권한이 필요합니다.',['capabilities']);
 if(m.secrets.length&&!has('secrets.own'))add('secrets를 선언하려면 "secrets.own" 권한이 필요합니다.',['capabilities']);
 if(has('dev')&&!m.dev)add('"dev" 권한은 dev:true 플러그인만 가질 수 있습니다.',['capabilities']);
 if((m.routes.length||m.legacyRoutes.length||m.tools.length)&&!m.server)add('라우트·도구는 server.entry가 필요합니다.',['server']);
 if(m.apps.length&&!m.web)add('앱은 web 진입점(entry 또는 ui)이 필요합니다.',['web']);
 if(m.web&&!m.web.entry&&!m.web.ui)add('web에는 entry(first-party) 또는 ui(third-party)가 필요합니다.',['web']);

 // trust split (§5.1, §6.1)
 if(!firstParty){
  if(m.dev)add('dev 플러그인은 first-party만 가능합니다.',['dev']);
  if(m.legacyRoutes.length)add('legacyRoutes는 first-party 이관 플러그인만 쓸 수 있습니다.',['legacyRoutes']);
  if(m.legacy.appIds.length||m.legacy.settingKeys.length)add('legacy는 first-party 이관 플러그인만 쓸 수 있습니다.',['legacy']);
  if(m.data.legacy.length)add('data.legacy는 first-party만 쓸 수 있습니다.',['data','legacy']);
  caps.forEach((c,i)=>{if(c&&firstPartyOnlyCapabilities.includes(c.name))add('third-party는 이 권한을 가질 수 없습니다: '+m.capabilities[i],['capabilities',i]);});
  m.routes.forEach((r,i)=>{if(r.agent!=='deny')add('third-party 라우트는 agent:"deny"만 가능합니다.',['routes',i,'agent']);});
  m.tools.forEach((t,i)=>{if(thirdPartyForbiddenRisks.includes(t.risk))add('third-party 도구는 admin·exec 위험 등급을 쓸 수 없습니다.',['tools',i,'risk']);});
  const prefix=m.id.replace(/-/g,'_')+'_';
  m.tools.forEach((t,i)=>{if(!t.name.startsWith(prefix))add('third-party 도구 이름은 "'+prefix+'"로 시작해야 합니다.',['tools',i,'name']);});
  if(m.web?.entry)add('third-party 웹은 web.entry 대신 sandbox iframe용 web.ui를 씁니다.',['web','entry']);
  if(m.server&&!m.server.entry.replace(/^\.\//,'').length)add('server.entry가 비었습니다.',['server']);
 }
 if(firstParty&&m.web?.ui)add('first-party 웹은 빌드에 포함되는 web.entry를 씁니다.',['web','ui']);
 if(m.data.dir!==undefined&&m.data.dir!==pluginDataDir(m.id))add('data.dir은 "'+pluginDataDir(m.id)+'"여야 합니다.',['data','dir']);

 // apps: legacy ids keep their name/paths, new apps live under plugin.<id> and /apps/<id>
 const legacyApps=new Set(m.legacy.appIds);
 const appBase='/apps/'+m.id;
 const underApps=(p:string)=>p===appBase||p.startsWith(appBase+'/');
 m.apps.forEach((a,i)=>{
  const legacyApp=legacyApps.has(a.id);
  if(!legacyApp&&a.id!==pluginAppId(m.id)&&!a.id.startsWith('plugin.'+m.id+'.'))add('새 플러그인 앱 id는 "plugin.'+m.id+'[.<name>]"여야 합니다.',['apps',i,'id']);
  if(!legacyApp&&![a.path,...a.aliases].every(underApps))add('새 플러그인 앱 경로는 "'+appBase+'" 아래여야 합니다.',['apps',i,'path']);
 });
 m.legacy.appIds.forEach((id,i)=>{if(!m.apps.some(a=>a.id===id))add('legacy.appIds의 앱이 apps에 없습니다: '+id,['legacy','appIds',i]);});
 m.controlPanel.forEach((t,i)=>{
  const ok=t.path===appBase||t.path.startsWith(appBase+'/')||t.path.startsWith('/agent-settings/plugins/'+m.id+'/')||t.path==='/agent-settings/plugins/'+m.id||(firstParty&&m.legacy.appIds.length>0);
  if(!ok)add('제어판 타일 경로는 "'+appBase+'" 또는 "/agent-settings/plugins/'+m.id+'" 아래여야 합니다.',['controlPanel',i,'path']);
 });

 // uniqueness
 const d1=duplicates(m.apps.map(a=>a.id));if(d1)add('앱 id가 중복되었습니다: '+d1,['apps']);
 const d2=duplicates(m.routes.map(r=>r.method+' '+r.path));if(d2)add('라우트가 중복되었습니다: '+d2,['routes']);
 const d3=duplicates(m.legacyRoutes.map(r=>r.method+' '+r.path));if(d3)add('legacyRoutes가 중복되었습니다: '+d3,['legacyRoutes']);
 const d4=duplicates(m.tools.map(t=>t.name));if(d4)add('도구 이름이 중복되었습니다: '+d4,['tools']);
 const d5=duplicates(m.settings.map(s=>s.key));if(d5)add('설정 키가 중복되었습니다: '+d5,['settings']);
 const d6=duplicates(m.secrets.map(s=>s.key));if(d6)add('비밀 키가 중복되었습니다: '+d6,['secrets']);
 const d7=duplicates(m.controlPanel.map(t=>t.id));if(d7)add('제어판 타일 id가 중복되었습니다: '+d7,['controlPanel']);
 const d8=duplicates(m.skills.map(s=>s.replace(/^\.\//,'')));if(d8)add('스킬 경로가 중복되었습니다: '+d8,['skills']);
 const allPaths=[...m.apps.flatMap(a=>[a.path,...a.aliases])];
 const d9=duplicates(allPaths);if(d9)add('앱 경로가 중복되었습니다: '+d9,['apps']);
 // route shape clashes like /a/:x vs /a/:y with the same method
 const shape=(p:string)=>p.replace(/:[A-Za-z0-9_]+/g,':');
 const d10=duplicates(m.routes.map(r=>r.method+' '+shape(r.path)));if(d10&&!d2)add('같은 모양의 라우트가 중복되었습니다: '+d10,['routes']);
});
export type PluginManifest=z.infer<typeof PluginManifest>;
/** The manifest as a plugin author writes it (defaults not yet applied). */
export type PluginManifestInput=z.input<typeof PluginManifest>;

export function pluginSource(manifest:Pick<PluginManifest,'publisher'>):'first-party'|'third-party'{return manifest.publisher===firstPartyPublisher?'first-party':'third-party';}
export const isFirstPartyPlugin=(manifest:Pick<PluginManifest,'publisher'>):boolean=>manifest.publisher===firstPartyPublisher;
/** dev:true plugins load only in a development environment (§7.1). */
export const isDevOnlyPlugin=(manifest:Pick<PluginManifest,'dev'>):boolean=>manifest.dev===true;

export type PluginManifestResult={ok:true;manifest:PluginManifest}|{ok:false;errors:string[]};
/** Parses manifest JSON text (size-checked in bytes first) or an already parsed value; errors are short Korean `path: message` lines. */
export function parsePluginManifest(input:unknown):PluginManifestResult{
 let value=input;
 if(typeof input==='string'){
  const bytes=new TextEncoder().encode(input).length;
  if(bytes>pluginLimits.manifestBytes)return {ok:false,errors:['매니페스트가 너무 큽니다('+bytes+'바이트, 최대 '+pluginLimits.manifestBytes+').']};
  try{value=JSON.parse(input);}catch{return {ok:false,errors:['매니페스트가 올바른 JSON이 아닙니다.']};}
 }
 const parsed=PluginManifest.safeParse(value);
 if(parsed.success)return {ok:true,manifest:parsed.data};
 return {ok:false,errors:parsed.error.issues.slice(0,20).map(i=>(i.path.length?i.path.join('.')+': ':'')+i.message)};
}

/** Whether the host should load this manifest here (§5.1 step 2 without integrity/conflict checks). `devEnvironment` is the §7.1 result. */
export interface PluginLoadContext{agentosVersion:string;installMethod:PluginInstallMethod;edition?:Edition;devEnvironment:boolean}
export function pluginLoadBlocker(manifest:PluginManifest,context:PluginLoadContext):string|null{
 if(!satisfiesRange(context.agentosVersion,manifest.engines.agentos))return 'engines: AgentOS '+context.agentosVersion+'은(는) '+manifest.engines.agentos+' 범위가 아닙니다.';
 if(manifest.installMethods&&!manifest.installMethods.includes(context.installMethod))return '이 설치 방식('+context.installMethod+')에서는 로드하지 않습니다.';
 if(manifest.editions&&context.edition&&!manifest.editions.includes(context.edition))return '이 에디션('+context.edition+')에서는 로드하지 않습니다.';
 if(manifest.dev&&!context.devEnvironment)return '개발 환경에서만 로드되는 플러그인입니다.';
 return null;
}

/** Host-side policy table rows for a manifest's routes (§5.1 step 3): absolute path, and `deny` for anything undeclared. */
export function pluginRoutePolicyRows(manifest:PluginManifest):{method:PluginMethod;path:string;policy:PluginRoutePolicy;legacy:boolean;bodyLimit?:number}[]{
 const third=!isFirstPartyPlugin(manifest);
 return [
  ...manifest.routes.map(r=>({method:r.method,path:pluginRoutePath(manifest.id,r.path),policy:third?'deny' as const:r.agent,legacy:false,...(r.bodyLimit!==undefined?{bodyLimit:r.bodyLimit}:{})})),
  ...manifest.legacyRoutes.map(r=>({method:r.method,path:r.path,policy:r.agent,legacy:true,...(r.bodyLimit!==undefined?{bodyLimit:r.bodyLimit}:{})}))
 ];
}

/** Rank of a risk (read < write-own < … < admin) for guest/member policies that allow "up to" a level. */
export function riskRank(risk:PluginRisk):number{return pluginRisks.indexOf(risk);}

/* ---------- install state (§4.5) and the owner-facing list (§5.2) ---------- */

export const PluginSource=z.enum(['first-party','third-party']);
export type PluginSource=z.infer<typeof PluginSource>;
export const PluginStateEntry=z.strictObject({
 enabled:z.boolean(),
 source:PluginSource,
 version:z.union([z.literal('builtin'),PluginVersion]),
 changedAt:z.string().max(40).optional(),
 changedBy:z.string().max(120).optional(),
 manifestHash:z.string().regex(/^[0-9a-f]{12,64}$/).optional(),
 approvedAt:z.string().max(40).optional(),
 approvedCapabilities:z.array(PluginCapability).max(pluginLimits.capabilities).optional()
}).superRefine((e,ctx)=>{
 if(e.source==='third-party'){
  if(e.version==='builtin')ctx.addIssue({code:'custom',message:'third-party는 builtin 버전이 아닙니다.',path:['version']});
  if(e.enabled&&(!e.manifestHash||!e.approvedCapabilities))ctx.addIssue({code:'custom',message:'켜진 third-party 플러그인은 승인된 manifestHash와 권한이 필요합니다.',path:['enabled']});
 }
});
export type PluginStateEntry=z.infer<typeof PluginStateEntry>;
export const PluginStateFile=z.strictObject({
 format:z.literal(pluginStateFormat),
 plugins:z.record(PluginId,PluginStateEntry).default({})
});
export type PluginStateFile=z.infer<typeof PluginStateFile>;
export const emptyPluginState=():PluginStateFile=>({format:pluginStateFormat,plugins:{}});

/** Whether a plugin is on given the state file (§4.5): missing first-party entries use defaultEnabled (dev plugins only count on in dev); third-party off. */
export function pluginEnabled(manifest:PluginManifest,entry:PluginStateEntry|undefined,devEnvironment:boolean):boolean{
 if(entry)return entry.enabled;
 if(!isFirstPartyPlugin(manifest))return false;
 if(manifest.dev)return devEnvironment&&manifest.defaultEnabled;
 return manifest.defaultEnabled;
}

/** Runtime state: `inactive` = off or not loaded here, `active` = activate succeeded, `failed` = activate/route error (error set), `blocked` = engines/install method/edition/dev/integrity gate (error set). */
export const PluginRuntimeState=z.enum(['inactive','active','failed','blocked']);
export type PluginRuntimeState=z.infer<typeof PluginRuntimeState>;
export const PluginListItem=z.strictObject({
 id:PluginId,name:z.string().max(60),version:z.string().max(64),source:PluginSource,description:z.string().max(300).optional(),
 enabled:z.boolean(),state:PluginRuntimeState,error:z.string().max(500).nullable().default(null),dev:z.boolean().default(false),
 apps:z.array(PluginApp),controlPanel:z.array(PluginControlPanelTile),settingsKeys:z.array(z.string().max(120)),
 capabilities:z.array(z.string().max(300)).default([]),dataDir:z.string().max(200).optional()
});
export type PluginListItem=z.infer<typeof PluginListItem>;
export const PluginListResponse=z.strictObject({
 items:z.array(PluginListItem),
 devMode:z.strictObject({active:z.boolean(),reasons:z.array(z.string().max(200)).max(10)})
});
export type PluginListResponse=z.infer<typeof PluginListResponse>;
/** Body of the enable/disable request (the settings row `plugins.<id>.enabled` is the primary path). */
export const PluginEnableInput=z.strictObject({enabled:z.boolean()});

/* ---------- JSON-RPC between Control and a third-party worker (§5.6) ----------
 * JSON-RPC 2.0, one JSON message per line on stdin/stdout, at most rpcMessageBytes each. The design names no methods; these are the ones
 * the §5.1/§5.6 text implies (lifecycle, route proxy, tool relay, ctx.* API). Hosts must reject any method outside these lists.
 */
export const RpcId=z.union([z.number().int(),z.string().min(1).max(64)]);
export const RpcRequest=z.strictObject({jsonrpc:z.literal('2.0'),id:RpcId,method:z.string().regex(/^[a-z][A-Za-z.]{1,63}$/),params:z.record(z.string(),z.unknown()).optional()});
export const RpcNotification=z.strictObject({jsonrpc:z.literal('2.0'),method:z.string().regex(/^[a-z][A-Za-z.]{1,63}$/),params:z.record(z.string(),z.unknown()).optional()});
export const RpcError=z.strictObject({code:z.number().int(),message:z.string().max(500),data:z.unknown().optional()});
export const RpcResponse=z.strictObject({jsonrpc:z.literal('2.0'),id:RpcId.nullable(),result:z.unknown().optional(),error:RpcError.optional()})
 .refine(r=>(r.error!==undefined)!==(r.result!==undefined),'result와 error 중 하나만 있어야 합니다.');
export const RpcMessage=z.union([RpcRequest,RpcResponse,RpcNotification]);
export type RpcRequest=z.infer<typeof RpcRequest>;
export type RpcResponse=z.infer<typeof RpcResponse>;
export type RpcNotification=z.infer<typeof RpcNotification>;
export const rpcErrorCodes={parse:-32700,invalidRequest:-32600,methodNotFound:-32601,invalidParams:-32602,internal:-32603,denied:-32001,timeout:-32002,pluginError:-32003} as const;

const Headers=z.record(z.string().max(128),z.string().max(8192));
const Json=z.record(z.string(),z.unknown());
/** Control → worker. */
export const rpcHostMethods={
 'plugin.activate':{params:z.strictObject({id:PluginId,version:PluginVersion,dataDir:z.string().max(400)}),result:z.strictObject({})},
 'plugin.deactivate':{params:z.strictObject({}),result:z.strictObject({})},
 'route.handle':{
  params:z.strictObject({method:PluginMethod,path:z.string().max(2000),params:z.record(z.string(),z.string()).default({}),query:z.record(z.string(),z.union([z.string(),z.array(z.string())])).default({}),headers:Headers.default({}),body:z.unknown().optional()}),
  result:z.strictObject({status:z.number().int().min(100).max(599),headers:Headers.default({}),body:z.unknown().optional()})
 },
 'tool.call':{params:z.strictObject({name:z.string().max(64),role:PluginRole,args:Json.default({})}),result:z.strictObject({content:z.string().max(200_000),isError:z.boolean().default(false)})},
 'event.deliver':{params:z.strictObject({name:z.string().max(120),payload:Json.default({})}),result:z.strictObject({})},
 'settings.changed':{params:z.strictObject({key:PluginSettingKey,value:z.unknown()}),result:z.strictObject({})}
} as const;
/** Worker → Control: the ctx.* API (§5.1). Every call is checked against the approved capabilities and the plugin's own namespaces. */
export const rpcPluginMethods={
 'log':{params:z.strictObject({level:z.enum(['info','warn','error']),message:z.string().max(2000),data:Json.optional()}),result:z.strictObject({})},
 'store.get':{params:z.strictObject({name:z.string().regex(/^[a-z0-9][a-z0-9_.-]{0,60}$/)}),result:z.strictObject({value:z.string().max(100_000).optional()})},
 'store.set':{params:z.strictObject({name:z.string().regex(/^[a-z0-9][a-z0-9_.-]{0,60}$/),value:z.string().max(100_000)}),result:z.strictObject({})},
 'settings.read':{params:z.strictObject({key:PluginSettingKey}),result:z.strictObject({value:z.unknown()})},
 'events.publish':{params:z.strictObject({name:z.string().max(120),payload:Json.default({})}),result:z.strictObject({})},
 'events.subscribe':{params:z.strictObject({name:z.string().max(120)}),result:z.strictObject({})},
 'audit':{params:z.strictObject({type:z.string().regex(/^[a-z][a-z0-9._-]{0,63}$/),payload:Json.default({})}),result:z.strictObject({})},
 'agent.addGuide':{params:z.strictObject({role:PluginRole,text:z.string().max(pluginLimits.guideChars)}),result:z.strictObject({})}
} as const;
export type RpcHostMethod=keyof typeof rpcHostMethods;
export type RpcPluginMethod=keyof typeof rpcPluginMethods;
export const rpcHostMethodNames=Object.keys(rpcHostMethods) as RpcHostMethod[];
export const rpcPluginMethodNames=Object.keys(rpcPluginMethods) as RpcPluginMethod[];
/** Validates the params of a known method on either side; null params error means the method is unknown. */
export function parseRpcParams(direction:'host'|'plugin',method:string,params:unknown):{ok:true;params:unknown}|{ok:false;error:string}{
 const table=(direction==='host'?rpcHostMethods:rpcPluginMethods) as Record<string,{params:z.ZodType}>;
 const spec=Object.prototype.hasOwnProperty.call(table,method)?table[method]:undefined;
 if(!spec)return {ok:false,error:'알 수 없는 RPC 메서드: '+method};
 const r=spec.params.safeParse(params??{});
 return r.success?{ok:true,params:r.data}:{ok:false,error:r.error.issues.slice(0,5).map(i=>i.path.join('.')+': '+i.message).join('; ')};
}
/** Parses one stdio line: size-checked JSON → request/response/notification. */
export function parseRpcLine(line:string):{ok:true;message:z.infer<typeof RpcMessage>}|{ok:false;error:string}{
 if(new TextEncoder().encode(line).length>pluginLimits.rpcMessageBytes)return {ok:false,error:'RPC 메시지가 너무 큽니다.'};
 let value:unknown;try{value=JSON.parse(line);}catch{return {ok:false,error:'RPC 메시지가 올바른 JSON이 아닙니다.'};}
 const r=RpcMessage.safeParse(value);
 return r.success?{ok:true,message:r.data}:{ok:false,error:'RPC 메시지 형식이 올바르지 않습니다.'};
}
