import {isAlias,isMap,isScalar,isSeq,LineCounter,parseDocument,type Node,type Pair,type YAMLMap} from 'yaml';

/*
 * Static rules of the 보안 점검 for GitHub Actions workflows and composite actions. The files are read as text; nothing is fetched or run.
 * Runs in the worker thread with the lockfile parsers (security-parse-worker.ts), so this file imports nothing of Control. What a hit
 * means and how to fix it is in security-workflow-findings.ts.
 */
export type WorkflowRule='write-all'|'no-permissions'|'unpinned-action'|'target-checkout'|'script-injection'|'fork-secrets'|'self-hosted';
export type RuleSeverity='critical'|'high'|'medium'|'low';
export interface WorkflowHit {rule:WorkflowRule;severity:RuleSeverity;path:string;line:number|null;/** Job, action or expression: what makes two hits of one rule different, never a line number. */what:string}
export interface WorkflowInput {path:string;text:string}
export interface WorkflowContext {/** Owner of the repository on its host: its own actions are not third-party. */owner:string|null;public:boolean|null}
export interface WorkflowOutcome {hits:WorkflowHit[];checked:string[];failed:{path:string;reason:string}[]}

const text=(node:unknown):string=>isScalar(node)?node.value===null?'':String(node.value):'';
const field=(node:unknown,name:string):Pair<Node,Node|null>|null=>isMap(node)?(node as YAMLMap<Node,Node|null>).items.find(item=>text(item.key).toLowerCase()===name.toLowerCase())??null:null;
const value=(node:unknown,...path:string[]):Node|null=>{let at=node;for(const name of path)at=field(at,name)?.value??null;return (at??null) as Node|null;};
const pairs=(node:unknown):[string,Node|null,Node][]=>isMap(node)?(node as YAMLMap<Node,Node|null>).items.map(item=>[text(item.key),item.value,item.key]):[];
const list=(node:unknown):Node[]=>isSeq(node)?node.items as Node[]:[];
/** Every scalar below a node, in order. Anchors make a small file huge (or endless): past the limit the file is not checked. */
function scalars(node:unknown,out:{text:string;node:Node}[]=[],budget={left:50_000}):{text:string;node:Node}[]{
 if(!budget.left--)throw new Error('너무 큽니다');
 if(isScalar(node))out.push({text:text(node),node:node as Node});
 else if(isSeq(node))for(const item of node.items)scalars(item,out,budget);
 else if(isMap(node))for(const item of node.items)scalars(item.value,out,budget);
 return out;
}
/** Actions knows anchors: every alias is put in the place of what it names, each node visited once. */
function resolveAliases(top:unknown){
 const anchors=new Map<string,unknown>(),seen=new Set<unknown>();
 const target=(node:unknown)=>{if(!isAlias(node))return node;if(!anchors.has(node.source))throw new Error('YAML 별칭을 찾을 수 없습니다');return anchors.get(node.source);};
 const walk=(node:unknown,depth:number)=>{
  if(depth>200)throw new Error('너무 깊습니다');
  if(!node||typeof node!=='object'||seen.has(node))return;
  seen.add(node);
  if((isScalar(node)||isSeq(node)||isMap(node))&&node.anchor)anchors.set(node.anchor,node);
  if(isSeq(node))node.items.forEach((item,index)=>{node.items[index]=target(item);walk(node.items[index],depth+1);});
  else if(isMap(node))for(const item of node.items){item.value=target(item.value);walk(item.value,depth+1);}
 };
 walk(top,0);
}
const expressions=(source:string)=>[...source.matchAll(/\$\{\{([\s\S]*?)\}\}/g)].map(match=>({text:match[1]!.trim(),at:match.index}));
/** `github.event['issue']["title"]` and `github.event.issue.title` are the same thing to Actions. */
const plain=(expression:string)=>expression.replace(/\[\s*(['"])([A-Za-z0-9_-]+)\1\s*\]/g,'.$2').replace(/\[\s*(?:\d+|\*)\s*\]/g,'.*').replace(/\s+/g,' ');
/** Text a stranger writes (GitHub's own list, https://docs.github.com/actions/security-guides/security-hardening-for-github-actions). */
const strangers=/\bgithub\.(?:head_ref\b|event\.(?:issue|pull_request|comment|review|review_comment|discussion|discussion_comment|commits|head_commit|pages|workflow_run|milestone|label)\b(?:\.[A-Za-z0-9_*-]+)*\.(?:title|body|message|name|email|ref|label|default_branch|page_name|head_branch|display_title|description|homepage)\b)/gi;
export const untrustedParts=(expression:string):string[]=>[...new Set([...plain(expression).matchAll(strangers)].map(match=>match[0].toLowerCase()))];
/** The checked-out ref is the pull request's own code. */
const pullCode=/github\.event\.(?:pull_request\.(?:head\b|merge_commit_sha)|workflow_run\.(?:head_|pull_requests)|number\b)|github\.head_ref|refs\/pull\//i;
/** Events that run with the repository's secrets and token although a stranger can cause them. */
const privileged=new Set(['pull_request_target','workflow_run','issue_comment','issues','discussion','discussion_comment','pull_request_review','pull_request_review_comment','fork','watch']);
const guard=/head\.repo|author_association|github\.actor|labels|event\.label|repository_owner|triggering_actor/i;
const sha=/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i;
const usesSecret=(source:string)=>[...expressions(source).flatMap(item=>[...plain(item.text).matchAll(/\bsecrets\.([A-Za-z0-9_]+)/gi)])].some(match=>match[1]!.toUpperCase()!=='GITHUB_TOKEN');

export function checkWorkflow(input:WorkflowInput,context:WorkflowContext):WorkflowHit[]{
 const lines=new LineCounter(),document=parseDocument(input.text,{lineCounter:lines,schema:'failsafe',logLevel:'silent',uniqueKeys:true}),hits:WorkflowHit[]=[];
 if(document.errors.length)throw new Error('YAML: '+document.errors[0]!.message.split('\n')[0]!.slice(0,160));
 resolveAliases(document.contents);
 const top=document.contents;
 if(!isMap(top))throw new Error('워크플로 형식이 아닙니다');
 const composite=/(?:^|\/)action\.ya?ml$/i.test(input.path)&&!/^\.github\/workflows\//i.test(input.path);
 const line=(node:Node|null|undefined,offset=0)=>node?.range?lines.linePos(node.range[0]+offset).line:null;
 const hit=(rule:WorkflowRule,severity:RuleSeverity,node:Node|null|undefined,what:string,at=line(node))=>{if(!hits.some(item=>item.rule===rule&&item.what===what&&item.line===at))hits.push({rule,severity,path:input.path,line:at,what:what.slice(0,200)});};
 /** The line of an expression inside a (block) scalar: found in the source, since a folded value has other offsets. */
 const exprLine=(node:Node,expression:string)=>{const start=node.range?.[0]??0,found=input.text.indexOf(expression,start);return found>=0&&found<=(node.range?.[2]??0)?lines.linePos(found).line:line(node);};

 const action=(node:Node|null)=>{
  const uses=text(node).trim();
  if(!uses||uses.startsWith('./')||uses.startsWith('../'))return;
  if(uses.startsWith('docker://')){if(!/@sha256:[0-9a-f]{64}$/i.test(uses))hit('unpinned-action','medium',node,uses.replace(/:[^/:]*$/,''));return;}
  const cut=uses.lastIndexOf('@'),name=cut<0?uses:uses.slice(0,cut),ref=cut<0?'':uses.slice(cut+1),owner=name.split('/')[0]!.toLowerCase();
  if(owner==='actions'||owner==='github'||owner===context.owner?.toLowerCase()||sha.test(ref))return;
  hit('unpinned-action','medium',node,name.toLowerCase());
 };
 const events=new Set(isMap(value(top,'on'))?pairs(value(top,'on')).map(([name])=>name):scalars(value(top,'on')).map(item=>item.text)),risky=[...events].some(name=>privileged.has(name)),fromPulls=[...events].some(name=>name.startsWith('pull_request')||name==='workflow_run');
 const steps=(node:Node|null,job:string)=>{for(const step of list(node)){
  action(value(step,'uses'));
  const script=/^actions\/github-script@/i.test(text(value(step,'uses')).trim())?value(step,'with','script'):null;
  for(const body of [value(step,'run'),script])if(body)for(const found of expressions(text(body)))for(const part of untrustedParts(found.text))hit('script-injection',risky||composite?'high':'medium',body,job+': '+part,exprLine(body,found.text));
 }};
 if(composite){steps(value(top,'runs','steps'),'action');return hits;}
 const jobs=pairs(value(top,'jobs'));
 if(!jobs.length)throw new Error('jobs가 없습니다');

 // ---- permissions ----
 const topPermissions=field(top,'permissions');
 if(text(topPermissions?.value).trim()==='write-all')hit('write-all','high',topPermissions!.value,'workflow');
 for(const [name,job] of jobs){const own=value(job,'permissions');if(text(own).trim()==='write-all')hit('write-all','high',own,'job '+name);}
 const open=topPermissions?[]:jobs.filter(([,job])=>!field(job,'permissions'));
 if(open.length)hit('no-permissions','medium',open[0]![2],'workflow');

 for(const [name,job] of jobs){
  // A called workflow is an action too.
  action(value(job,'uses'));
  steps(value(job,'steps'),name);
  const condition=text(value(job,'if')),checkouts=list(value(job,'steps')).filter(step=>/^actions\/checkout(?:@|$)/i.test(text(value(step,'uses')).trim()));
  const target=events.has('pull_request_target')||events.has('workflow_run')||events.has('issue_comment');
  const foreign=target?checkouts.find(step=>[text(value(step,'with','ref')),text(value(step,'with','repository'))].some(source=>pullCode.test(plain(source))))??null:null;
  const guarded=(step:Node|null)=>guard.test(plain(condition))||guard.test(plain(text(value(step,'if'))));
  if(foreign)hit('target-checkout',guarded(foreign)?'medium':'critical',value(foreign,'uses'),name);
  // Plain pull_request gives a fork no secrets; these events do.
  if(target){
   const secret=scalars(job).find(item=>usesSecret(item.text)),inherit=text(value(job,'secrets')).trim()==='inherit'?value(job,'secrets'):null,step=secret?list(value(job,'steps')).find(item=>scalars(item).includes(secret)||scalars(item).some(part=>part.node===secret.node))??null:null;
   if((secret||inherit)&&!guarded(step))hit('fork-secrets',foreign?'high':'medium',inherit??secret!.node,name,inherit?line(inherit):exprLine(secret!.node,'secrets.'));
  }
  if(context.public!==false){
   const runs=scalars(value(job,'runs-on')).find(item=>/^self-hosted$/i.test(item.text.trim()));
   if(runs)hit('self-hosted',context.public===null?'low':fromPulls?'high':'medium',runs.node,name);
  }
 }
 return hits;
}
export function checkWorkflows(files:readonly WorkflowInput[],context:WorkflowContext):WorkflowOutcome{
 const out:WorkflowOutcome={hits:[],checked:[],failed:[]};
 for(const file of files)try{out.hits.push(...checkWorkflow(file,context));out.checked.push(file.path);}
 catch(error){out.failed.push({path:file.path,reason:'읽을 수 없는 워크플로: '+(error instanceof Error?error.message:String(error)).replace(/\s+/g,' ').slice(0,200)});}
 return out;
}
