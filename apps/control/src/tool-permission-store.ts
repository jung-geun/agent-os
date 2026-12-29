import {isDeepStrictEqual} from 'node:util';
import {z} from 'zod';
import {randomBytes} from 'node:crypto';
import {isAbsolute} from 'node:path';
import {AppError} from '@agent-os/contracts';
import {parseToolRuleText,ruleTool,ToolRule,ToolRuleInput,ToolRuleUpdate,toolRuleText,type ToolRuleEffect,type ToolRuleScope} from '@agent-os/contracts/tool-permissions';
import {inScope,judgeCall,neverAllowedByRule,type RuleCall,type RuleScopeIds,type RuleVerdict} from './tool-permissions.ts';

/*
 * The owner's tool permission rules (packages/contracts/src/tool-permissions.ts) in the private store (file
 * tool-permission-rules.json, never in the workspace the agent can write): read once and kept in memory, written after each change.
 * Use counts and last use are written a moment later in one go, so a busy run does not write the file at every call.
 */

interface Store {get(name:string):Promise<string|undefined>;set(name:string,value:string):Promise<void>}
export const toolRulesFile='tool-permission-rules.json';
export const toolRuleLimits={rules:500} as const;
const invalid=(message:string)=>new AppError('invalid_input',message,422);

/** A rule's tool and pattern as the store keeps them (aliases resolved, exec words single-spaced, folders absolute). */
export function normalizeRule(input:{tool:string;pattern:string;exact?:boolean|undefined}):{tool:string;pattern:string;exact?:true}{
 const tool=ruleTool(input.tool.trim());
 let pattern=input.pattern.trim();
 if(tool==='exec'){
  pattern=pattern.replace(/\s*:\s*\*$/,'').replace(/\s+/g,' ').trim();
  if(!pattern||pattern==='*')throw invalid('명령 규칙에는 접두사가 필요합니다 (예: git log). 모든 명령을 허용하는 규칙은 만들 수 없습니다.');
  if(/[;&|`$<>()\n]/.test(pattern))throw invalid('명령 접두사에는 ; & | ` $ < > ( ) 를 쓸 수 없습니다. 복합 명령은 부분마다 규칙을 만드세요.');
 }else if(tool==='edit'){
  pattern=pattern.replace(/\/\*\*$/,'').replace(/\/+$/,'')||'/';
  if(!isAbsolute(pattern)&&!pattern.startsWith('~/'))throw invalid('파일 규칙의 경로는 절대 경로(또는 ~/…)여야 합니다.');
  if(pattern==='/'||pattern==='~')throw invalid('파일 시스템 전체를 허용하는 규칙은 만들 수 없습니다. 폴더를 지정하세요.');
 }else if(tool==='web_fetch'||tool==='browser'){
  pattern=pattern.replace(/^domain:/,'').replace(/^https?:\/\//,'').replace(/\/.*$/,'').toLowerCase();
  if(!/^(\*\.)?[a-z0-9.-]+$/.test(pattern)||!pattern.includes('.')&&pattern!=='localhost')throw invalid('도메인 형식이 아닙니다 (예: example.com).');
 }
 return {tool,pattern,...tool==='exec'&&input.exact?{exact:true as const}:{}};
}

/** Tools whose allow rules `classifyAllShell` sets aside. */
export const shellTools:ReadonlySet<string>=new Set(['exec','code_execution']);

export class ToolRules {
 #rules:ToolRule[]=[];
 #loading:Promise<void>|undefined;
 #writing:Promise<unknown>=Promise.resolve();
 #touchTimer:NodeJS.Timeout|undefined;
 constructor(private readonly store:Store){}
 ready():Promise<void>{return this.#loading??=this.#load();}
 async #load(){
  let raw:unknown=[];
  try{raw=JSON.parse(await this.store.get(toolRulesFile)??'[]') as unknown;}catch{raw=[];}
  const list=Array.isArray(raw)?raw:raw&&typeof raw==='object'&&Array.isArray((raw as {rules?:unknown}).rules)?(raw as {rules:unknown[]}).rules:[];
  // A rule that no longer reads is dropped, never widened.
  this.#rules=list.flatMap(item=>{const parsed=ToolRule.safeParse(item);return parsed.success?[parsed.data]:[];});
 }
 async #save(){
  const text=JSON.stringify({version:1,rules:this.#rules},null,1);
  const write=this.#writing.then(()=>this.store.set(toolRulesFile,text));
  this.#writing=write.catch(()=>undefined);
  await write;
 }
 async list():Promise<ToolRule[]>{await this.ready();return this.#rules.map(rule=>({...rule}));}
 async get(id:string):Promise<ToolRule>{
  await this.ready();
  const rule=this.#rules.find(item=>item.id===id);
  if(!rule)throw new AppError('not_found','허용 규칙을 찾지 못했습니다.',404);
  return {...rule};
 }
 /** Canonical editable rule values; generated IDs and use counters are not approval inputs. */
 async values(){
  return (await this.list()).map(({tool,pattern,exact,effect,scope,scopeId,note})=>({tool,pattern,...exact?{exact}:{},effect,scope,scopeId,...note?{note}:{}}));
 }
 static parseValues(input:unknown){
  const values=z.array(ToolRuleInput).max(toolRuleLimits.rules).parse(input).map(value=>{
   const written=value.rule?parseToolRuleText(value.rule):{tool:value.tool!,pattern:value.pattern!,exact:value.exact};
   if(!written)throw invalid('규칙을 읽지 못했습니다.');
   const rule=normalizeRule(written);
   if(value.effect==='allow'&&neverAllowedByRule(rule.tool==='edit'?'write_file':rule.tool))throw invalid(rule.tool+'은(는) 항상 허용할 수 없는 도구입니다.');
   return {...rule,effect:value.effect,scope:value.scope,scopeId:value.scope==='global'?null:value.scopeId??null,...value.note?{note:value.note}:{}};
  });
  if(new Set(values.map(({tool,pattern,exact,effect,scope,scopeId})=>JSON.stringify([tool,pattern,exact,effect,scope,scopeId]))).size!==values.length)throw invalid('같은 규칙이 두 번 들어 있습니다.');
  return values;
 }
 async replaceValues(input:unknown,expected:unknown){
  await this.ready();
  const next=ToolRules.parseValues(input),prior=await this.values();
  if(!isDeepStrictEqual(prior,expected))throw new AppError('conflict','규칙이 바뀌었습니다. 다시 요청하세요.',409);
  const now=new Date().toISOString();
  this.#rules=next.map(value=>{
   const previous=this.#rules.find((_rule,index)=>isDeepStrictEqual(prior[index],value));
   return previous??ToolRule.parse({...value,id:'tr-'+randomBytes(5).toString('hex'),createdAt:now,createdBy:'소유자 (설정 승인)',lastUsedAt:null,uses:0});
  });
  await this.#save();
 }
 /** Adds a rule (or returns the same one when it is already there with this effect and scope). */
 async add(input:unknown,createdBy:string,scopeLabel?:string):Promise<ToolRule>{
  await this.ready();
  const value=ToolRuleInput.parse(input);
  const written=value.rule?parseToolRuleText(value.rule):{tool:value.tool!,pattern:value.pattern!,exact:value.exact};
  if(!written)throw invalid('규칙을 읽지 못했습니다. 예: exec(git log:*), edit(/Users/me/project/**), web_fetch(domain:example.com), mcp__server__tool');
  const {tool,pattern,exact}=normalizeRule(written);
  if(value.effect==='allow'&&neverAllowedByRule(tool==='edit'?'write_file':tool))throw invalid(tool+'은(는) 항상 허용할 수 없는 도구입니다 (설정·업그레이드·원격·터미널은 매번 확인).');
  const scopeId=value.scope==='global'?null:value.scopeId??null;
  const same=this.#rules.find(rule=>rule.tool===tool&&rule.pattern===pattern&&!!rule.exact===!!exact&&rule.effect===value.effect&&rule.scope===value.scope&&rule.scopeId===scopeId);
  if(same)return {...same};
  if(this.#rules.length>=toolRuleLimits.rules)throw invalid('규칙은 '+toolRuleLimits.rules+'개까지 둘 수 있습니다. 쓰지 않는 규칙을 지우세요.');
  const rule=ToolRule.parse({id:'tr-'+randomBytes(5).toString('hex'),tool,pattern,...exact?{exact}:{},effect:value.effect,scope:value.scope,scopeId,...scopeLabel?{scopeLabel:scopeLabel.slice(0,120)}:{},createdAt:new Date().toISOString(),createdBy:createdBy.slice(0,120)||'소유자',lastUsedAt:null,uses:0,...value.note?{note:value.note}:{}});
  this.#rules.push(rule);
  await this.#save();
  return {...rule};
 }
 async update(id:string,input:unknown):Promise<ToolRule>{
  await this.ready();
  const value=ToolRuleUpdate.parse(input);
  const index=this.#rules.findIndex(item=>item.id===id);
  if(index<0)throw new AppError('not_found','허용 규칙을 찾지 못했습니다.',404);
  const current=this.#rules[index]!;
  const written=value.rule?parseToolRuleText(value.rule):{tool:value.tool??current.tool,pattern:value.pattern??current.pattern,exact:value.exact??current.exact};
  if(!written)throw invalid('규칙을 읽지 못했습니다.');
  const {tool,pattern,exact}=normalizeRule(written);
  const effect:ToolRuleEffect=value.effect??current.effect,scope:ToolRuleScope=value.scope??current.scope;
  if(effect==='allow'&&neverAllowedByRule(tool==='edit'?'write_file':tool))throw invalid(tool+'은(는) 항상 허용할 수 없는 도구입니다.');
  const scopeId=scope==='global'?null:value.scopeId!==undefined?value.scopeId:current.scopeId;
  if(scope!=='global'&&!scopeId)throw invalid('이 대화·프로젝트 범위에는 scopeId가 필요합니다.');
  const next=ToolRule.parse({...current,tool,pattern,effect,scope,scopeId,...value.note!==undefined?{note:value.note}:{}});
  if(exact)next.exact=true;else delete next.exact;
  if(scope==='global')delete next.scopeLabel;
  this.#rules[index]=next;
  await this.#save();
  return {...next};
 }
 async remove(id:string):Promise<ToolRule>{
  await this.ready();
  const index=this.#rules.findIndex(item=>item.id===id);
  if(index<0)throw new AppError('not_found','허용 규칙을 찾지 못했습니다.',404);
  const [removed]=this.#rules.splice(index,1);
  await this.#save();
  return removed!;
 }
 /** Rules that apply where a run works (its conversation, its project, everywhere). */
 async applicable(ids:RuleScopeIds):Promise<ToolRule[]>{
  await this.ready();
  return this.#rules.filter(rule=>inScope(rule,ids));
 }
 /**
  * A call against the rules. `trusted` (an owner or manager run): allow rules count; otherwise only deny rules do, so a guest,
  * member or automation run is never let through by a rule but is still stopped by one.
  */
 async judge(call:RuleCall,ids:RuleScopeIds,options:{trusted:boolean;readOnly:boolean;exfil:boolean;/** autoMode.classifyAllShell: allow rules for shell commands do not count (auto-mode.ts). */pauseShell?:boolean}):Promise<RuleVerdict>{
  const rules=(await this.applicable(ids)).filter(rule=>rule.effect==='deny'||options.trusted&&!(options.pauseShell&&shellTools.has(ruleTool(rule.tool))));
  const verdict=judgeCall(rules,call,{readOnly:options.trusted&&options.readOnly,exfil:options.exfil});
  if(verdict.effect!=='none'&&verdict.rules.length)this.touch(verdict.rules.map(rule=>rule.id));
  return verdict;
 }
 /** Counts a use of the rules (written within a few seconds). */
 touch(ids:readonly string[]){
  const now=new Date().toISOString();
  for(const rule of this.#rules)if(ids.includes(rule.id)){rule.uses++;rule.lastUsedAt=now;}
  if(this.#touchTimer)return;
  this.#touchTimer=setTimeout(()=>{this.#touchTimer=undefined;void this.#save().catch(()=>undefined);},3000);
  this.#touchTimer.unref?.();
 }
 /** Writes pending use counts now (shutdown). */
 async flush(){if(this.#touchTimer){clearTimeout(this.#touchTimer);this.#touchTimer=undefined;await this.#save().catch(()=>undefined);}}
}

/** The answer of `/permissions` (list, or `rm <id>`). */
export function rulesListText(rules:readonly ToolRule[],ids:RuleScopeIds):string{
 if(!rules.length)return '도구 허용 규칙이 없습니다. 확인 카드에서 **항상 허용**을 고르면 여기에 쌓입니다. 웹 설정의 "도구 허용 규칙"에서 편집합니다.';
 const scope=(rule:ToolRule)=>rule.scope==='global'?'전역':rule.scope==='project'?'프로젝트'+(rule.scopeId===ids.projectId?'(여기)':''):'대화'+(rule.scopeId===ids.sessionId?'(여기)':'');
 const lines=rules.slice(0,40).map(rule=>'- `'+rule.id+'` '+(rule.effect==='deny'?'⛔ 거부 ':'✅ 허용 ')+'`'+toolRuleText(rule)+'` · '+scope(rule)+' · '+rule.uses+'회');
 return '**도구 허용 규칙** ('+rules.length+'개)\n'+lines.join('\n')+(rules.length>40?'\n… 외 '+(rules.length-40)+'개':'')+'\n\n`/permissions rm <id>`로 지웁니다. 추가·편집은 웹 설정 "도구 허용 규칙" 또는 `agentos permissions add`.';
}
