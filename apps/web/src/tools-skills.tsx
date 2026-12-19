import {useId,useMemo,useState,type ChangeEvent,type FormEvent} from 'react';
import {useSearchParams} from 'react-router';
import {useQuery,useQueryClient} from '@tanstack/react-query';
import {z} from 'zod';
import {AgentToolCatalog,agentToolSourceLabels,type AgentToolInfo,type AgentToolSource} from '@agent-os/contracts/agent-tools';
import {mcpToolPolicyLabels} from '@agent-os/contracts/mcp-servers';
import type {NativeRole} from '@agent-os/contracts/native-agent';
import {SkillImportResult,SkillScanResult,SkillWorkshopView,skillLimits,skillSourceLabels,type SkillDraftView} from '@agent-os/contracts/skill-workshop';
import {api} from './api.ts';
import {MacSourceList,MacWindow} from './mac-app/index.ts';
import {McpServersSettings} from './mcp-servers.tsx';
import {SkillWorkshopPanel} from './skill-workshop.tsx';
import './tools-skills.css';
import {errorText,when} from './format.ts';

/*
 * 도구·스킬: one window for what the native agent can use.
 *  - MCP 서버: the control panel's MCP server screen (mcp-servers.tsx: add/edit with SecretRef values, test, on/off, per-tool policy, approvals).
 *  - 스킬: every skill the agent may read with skill_read (approved workshop drafts and skills the owner wrote, uploaded or imported
 *    from a folder on this Mac; apps/control/src/skill-import.ts), with on/off, view, edit and delete; the workshop's drafts below.
 *  - 도구: every tool a new run gets (GET /api/tools, apps/control/src/agent-tools.ts), built-in tools switchable per tool.
 */
type Tab='mcp'|'skills'|'tools';
const tabs:{key:Tab;label:string}[]=[{key:'mcp',label:'MCP 서버'},{key:'skills',label:'스킬'},{key:'tools',label:'도구'}];
const tabOf=(value:string|null):Tab=>value==='skills'||value==='tools'?value:'mcp';
const roleLabels:Record<NativeRole,string>={main:'메인',task:'작업 서브',coding:'코딩 서브'};
const skillsKey=['skill-workshop'] as const;
const toolsKey=['agent-tools'] as const;
const profileKey=['agent-tools-profile'] as const;
/** GET /api/tools/profile (apps/control/src/native-tools-openclaw/policy.ts); an older Control without it answers 404 and the panel is left out. */
const ToolProfileView=z.object({profile:z.string(),allow:z.array(z.string()),deny:z.array(z.string()),profiles:z.array(z.string()),tools:z.array(z.object({name:z.string(),hidden:z.string().nullable(),openclaw:z.array(z.string())}))});
type ToolProfileView=z.infer<typeof ToolProfileView>;
const profileLabels:Record<string,string>={agentos:'AgentOS 기본',minimal:'minimal (최소)',coding:'coding (코딩)',messaging:'messaging (메시지)',full:'full (전부, OpenClaw 호환 도구 포함)'};
const listText=(items:readonly string[])=>items.join(', ');
const textList=(value:string)=>[...new Set(value.split(/[\n,]+/).map(item=>item.trim()).filter(Boolean))];

export function ToolsSkillsPage(){
 const [params,setParams]=useSearchParams(),base=useId(),tab=tabOf(params.get('tab'));
 const change=(next:Tab)=>setParams(current=>{const query=new URLSearchParams(current);if(next==='mcp')query.delete('tab');else query.set('tab',next);return query;},{replace:true});
 const sidebar=<MacSourceList label="도구·스킬 구분" selected={tab} onSelect={value=>change(value as Tab)} tabs={{id:key=>base+key,panel:()=>base+'panel'}}
  groups={[{id:'tabs',items:tabs.map(item=>({id:item.key,label:item.label}))}]}/>;
 return <MacWindow title="도구·스킬" subtitle={tabs.find(item=>item.key===tab)?.label} sidebar={sidebar} sidebarLabel="도구·스킬 사이드바"><div className="tools-skills">
  <p className="tools-skills-intro">AgentOS 에이전트가 쓰는 MCP 서버, 스킬, 도구를 한곳에서 관리합니다. 바꾼 내용은 새로 시작하는 실행부터 적용되며, 이미 진행 중인 작업은 시작할 때의 도구를 그대로 씁니다.</p>
  <div role="tabpanel" id={base+'panel'} aria-labelledby={base+tab}>
   {tab==='mcp'?<McpServersSettings/>:tab==='skills'?<SkillsPanel/>:<ToolsPanel/>}
  </div>
 </div></MacWindow>;
}

// ---- 스킬 ---------------------------------------------------------------------------------------------------------------------
function SkillsPanel(){
 const cache=useQueryClient();
 const view=useQuery({queryKey:skillsKey,queryFn:async()=>SkillWorkshopView.parse(await api('/api/skill-workshop'))});
 const [error,setError]=useState(''),[notice,setNotice]=useState(''),[busy,setBusy]=useState('');
 const refresh=async()=>{await cache.invalidateQueries({queryKey:skillsKey});await cache.invalidateQueries({queryKey:['library-resources']});await cache.invalidateQueries({queryKey:toolsKey});};
 async function run(key:string,work:()=>Promise<string>){
  setBusy(key);setError('');setNotice('');
  try{setNotice(await work());await refresh();return true;}catch(reason){setError(errorText(reason));return false;}finally{setBusy('');}
 }
 const skills=view.data?.items.filter(item=>item.state==='approved')??[];
 return <div className="tools-skills-skills">
  <section aria-labelledby="skills-heading">
   <h2 id="skills-heading">에이전트가 쓰는 스킬</h2>
   <p className="muted">켜진 스킬은 모든 새 실행(메인·서브 에이전트)에 이름과 설명이 안내되고, 에이전트가 <code>skill_read</code>로 SKILL.md를 읽어 절차를 따릅니다. 끈 스킬은 남아 있지만 에이전트에게 보이지 않습니다.</p>
   {error&&<p role="alert" className="error">{error}</p>}{notice&&<p role="status" className="tools-skills-notice">{notice}</p>}
   {view.isPending?<p role="status">스킬 불러오는 중…</p>:view.error?<p role="alert" className="error">{view.error.message}</p>:skills.length?<ul className="skill-list">{skills.map(item=><SkillCard key={item.id} skill={item} busy={busy} run={run}/>)}</ul>:<p className="muted">아직 쓸 수 있는 스킬이 없습니다. 아래에서 추가하거나 폴더에서 가져오세요.</p>}
  </section>
  <AddSkill run={run} busy={busy}/>
  <section aria-labelledby="workshop-heading" className="skill-workshop-section">
   <h2 id="workshop-heading">스킬 워크숍 (자동 초안)</h2>
   <SkillWorkshopPanel onError={setError} onNotice={setNotice}/>
  </section>
 </div>;
}

function SkillCard({skill,busy,run}:{skill:SkillDraftView;busy:string;run:(key:string,work:()=>Promise<string>)=>Promise<boolean>}){
 const [open,setOpen]=useState(false),[editing,setEditing]=useState(false),id=useId();
 const body=skill.content.replace(/^---\n[\s\S]*?\n---\n*/,'');
 const [description,setDescription]=useState(skill.description),[text,setText]=useState(body);
 // The switch follows the click while the change is saved, then the server's answer.
 const [switched,setSwitched]=useState<boolean|null>(null),enabled=switched??skill.enabled;
 const toggle=(next:boolean)=>{setSwitched(next);void run(skill.id+'toggle',async()=>{await api('/api/skills/'+skill.id,{enabled:next},'PATCH');return skill.name+(next?' 스킬을 켰습니다.':' 스킬을 껐습니다. 새 실행부터 에이전트에게 보이지 않습니다.');}).finally(()=>setSwitched(null));};
 const remove=()=>{
  if(!window.confirm('"'+skill.name+'" 스킬을 삭제합니다. 라이브러리에 발행된 버전은 불변이라 남습니다. 계속할까요?'))return;
  void run(skill.id+'delete',async()=>{await api('/api/skill-workshop/'+skill.id,undefined,'DELETE');return skill.name+' 스킬을 삭제했습니다.';});
 };
 const save=async(event:FormEvent)=>{event.preventDefault();if(await run(skill.id+'edit',async()=>{await api('/api/skills/'+skill.id,{description,body:text},'PUT');return skill.name+' 스킬을 저장했습니다.'+(skill.library?' 라이브러리에 새 버전으로 발행했습니다.':'');}))setEditing(false);};
 const disabled=busy!=='';
 return <li className="skill-card" data-enabled={enabled}>
  <div className="skill-head">
   <h3>{skill.name}</h3>
   <span className={'badge skill-source skill-source-'+skill.source}>{skillSourceLabels[skill.source]}</span>
   <label className="tools-switch"><input type="checkbox" role="switch" checked={enabled} disabled={disabled} aria-label={skill.name+' 사용'} onChange={event=>toggle(event.target.checked)}/><span aria-hidden="true">{enabled?'켜짐':'꺼짐'}</span></label>
  </div>
  <p className="skill-description">{skill.description}</p>
  <small className="muted">추가 {when(skill.decidedAt??skill.createdAt,{keepRaw:false})} · 사용 {skill.uses}회 · 마지막 사용 {when(skill.lastUsedAt,{keepRaw:false})}{skill.library&&<> · 라이브러리 <code>{skill.library.name}</code> V{skill.library.version}</>}{skill.origin&&<> · 출처 <code>{skill.origin}</code></>}</small>
  <div className="cell-actions">
   <button type="button" className="secondary" aria-expanded={open} onClick={()=>setOpen(!open)}>{open?'접기':'SKILL.md 보기'}</button>
   <button type="button" className="secondary" disabled={disabled} aria-expanded={editing} onClick={()=>{setDescription(skill.description);setText(body);setEditing(!editing);}}>{editing?'편집 취소':'편집'}</button>
   <button type="button" className="danger" disabled={disabled} onClick={remove}>삭제</button>
  </div>
  {open&&!editing&&<pre className="skill-content">{skill.content}</pre>}
  {editing&&<form className="skill-form" onSubmit={event=>void save(event)}>
   <label htmlFor={id+'-description'}>설명</label><input id={id+'-description'} value={description} required maxLength={skillLimits.maxDescriptionChars} disabled={disabled} onChange={event=>setDescription(event.target.value)}/>
   <label htmlFor={id+'-body'}>SKILL.md 본문 (머리말 아래)</label><textarea id={id+'-body'} rows={14} value={text} required maxLength={skillLimits.maxContentChars} disabled={disabled} spellCheck={false} onChange={event=>setText(event.target.value)}/>
   <div className="cell-actions"><button type="submit" disabled={disabled}>{busy===skill.id+'edit'?'저장 중…':'저장'}</button></div>
  </form>}
 </li>;
}

type AddMode='write'|'upload'|'folder';
const folderSuggestions=['~/.claude/skills','~/.codex/skills','~/.openclaw/skills','~/.openclaw/agents/main/agent/workshop-skills'];
const slug=(text:string)=>text.normalize('NFKD').toLowerCase().replace(/[^a-z0-9]+/g,'-').replace(/^-+|-+$/g,'').slice(0,skillLimits.maxNameLength).replace(/-+$/,'');
const hasFrontName=(text:string)=>{const front=/^\uFEFF?---\r?\n([\s\S]*?)\r?\n---/.exec(text);return !!front&&/^name:\s*\S/m.test(front[1]!);};

function AddSkill({run,busy}:{run:(key:string,work:()=>Promise<string>)=>Promise<boolean>;busy:string}){
 const [mode,setMode]=useState<AddMode>('write'),id=useId();
 return <section aria-labelledby={id+'-heading'} className="skill-add">
  <h2 id={id+'-heading'}>스킬 추가</h2>
  <div className="skill-modes" role="radiogroup" aria-label="추가 방법">
   {([['write','직접 작성'],['upload','SKILL.md 업로드'],['folder','로컬 폴더에서 가져오기']] as const).map(([value,label])=><label key={value} className="skill-mode"><input type="radio" name={id+'-mode'} checked={mode===value} onChange={()=>setMode(value)}/>{label}</label>)}
  </div>
  {mode==='write'?<WriteSkill run={run} busy={busy}/>:mode==='upload'?<UploadSkill run={run} busy={busy}/>:<ImportSkills run={run} busy={busy}/>}
 </section>;
}

function WriteSkill({run,busy}:{run:(key:string,work:()=>Promise<string>)=>Promise<boolean>;busy:string}){
 const id=useId();
 const [name,setName]=useState(''),[description,setDescription]=useState(''),[body,setBody]=useState(''),[replace,setReplace]=useState(false);
 const submit=async(event:FormEvent)=>{
  event.preventDefault();
  const done=await run('write',async()=>{const result=await api<{skill:{name:string};replaced:boolean}>('/api/skills',{name:name.trim(),description:description.trim(),body,replace});return result.skill.name+(result.replaced?' 스킬을 새 내용으로 바꿨습니다.':' 스킬을 추가했습니다. 새 실행부터 에이전트가 skill_read로 씁니다.');});
  if(done){setName('');setDescription('');setBody('');setReplace(false);}
 };
 const disabled=busy!=='';
 return <form className="skill-form" onSubmit={event=>void submit(event)}>
  <label htmlFor={id+'-name'}>이름</label><input id={id+'-name'} value={name} required maxLength={skillLimits.maxNameLength} pattern="[a-z0-9]+(-[a-z0-9]+)*" autoComplete="off" spellCheck={false} placeholder="release-check" disabled={disabled} aria-describedby={id+'-name-hint'} onChange={event=>setName(event.target.value)}/>
  <small id={id+'-name-hint'} className="muted">영문 소문자·숫자·하이픈, 최대 {skillLimits.maxNameLength}자. 에이전트가 이 이름으로 읽습니다.</small>
  <label htmlFor={id+'-description'}>설명 (무엇을 하고 언제 쓰는지 한 문장)</label><input id={id+'-description'} value={description} required maxLength={skillLimits.maxDescriptionChars} disabled={disabled} placeholder="릴리스 전에 저장소 상태와 테스트를 점검하는 절차" onChange={event=>setDescription(event.target.value)}/>
  <label htmlFor={id+'-body'}>SKILL.md 본문</label><textarea id={id+'-body'} rows={12} value={body} required maxLength={skillLimits.maxContentChars} disabled={disabled} spellCheck={false} placeholder={'# 릴리스 점검\n\n## 언제 쓰나\n릴리스 직전에.\n\n## 단계\n1. git status로 작업 트리를 확인한다.\n2. 테스트를 실행한다.'} onChange={event=>setBody(event.target.value)}/>
  <label className="skill-check"><input type="checkbox" checked={replace} disabled={disabled} onChange={event=>setReplace(event.target.checked)}/>같은 이름의 스킬이 있으면 덮어쓰기 (직접 추가했거나 가져온 스킬만)</label>
  <div className="cell-actions"><button type="submit" disabled={disabled}>{busy==='write'?'추가 중…':'스킬 추가'}</button></div>
 </form>;
}

interface Picked {file:string;name:string|null;content:string;problem:string|null}
function UploadSkill({run,busy}:{run:(key:string,work:()=>Promise<string>)=>Promise<boolean>;busy:string}){
 const id=useId();
 const [picked,setPicked]=useState<Picked[]>([]),[replace,setReplace]=useState(false),[results,setResults]=useState<string[]>([]);
 const pick=async(event:ChangeEvent<HTMLInputElement>,folder:boolean)=>{
  const files=[...event.target.files??[]].filter(file=>folder?/^skill\.md$/i.test(file.name):/\.(md|markdown)$/i.test(file.name));
  event.target.value='';setResults([]);
  const read=await Promise.all(files.slice(0,skillLimits.maxScanResults).map(async(file):Promise<Picked>=>{
   const path=(file as File&{webkitRelativePath?:string}).webkitRelativePath||file.name,parts=path.split('/');
   if(file.size>skillLimits.maxFileBytes)return {file:path,name:null,content:'',problem:'파일이 너무 큽니다 (최대 '+Math.round(skillLimits.maxFileBytes/1024)+'KB).'};
   const content=await file.text();
   // Without a name in its frontmatter, a SKILL.md in a folder is named after the folder.
   return {file:path,name:hasFrontName(content)?null:slug(parts.length>1?parts.at(-2)!:file.name.replace(/\.(md|markdown)$/i,''))||null,content,problem:null};
  }));
  setPicked(read);
 };
 const upload=()=>void run('upload',async()=>{
  const lines:string[]=[];let added=0;
  for(const item of picked){
   if(item.problem){lines.push(item.file+': '+item.problem);continue;}
   try{const result=await api<{skill:{name:string};replaced:boolean}>('/api/skills',{content:item.content,...item.name?{name:item.name}:{},replace});added++;lines.push(item.file+': '+result.skill.name+(result.replaced?' (덮어씀)':' 추가'));}
   catch(reason){lines.push(item.file+': '+errorText(reason));}
  }
  setResults(lines);setPicked([]);
  return 'SKILL.md '+picked.length+'개 중 '+added+'개를 추가했습니다.';
 });
 const disabled=busy!=='';
 return <div className="skill-form">
  <p className="muted">머리말(YAML)에 <code>name</code>과 <code>description</code>이 있는 SKILL.md를 올리세요. 폴더를 고르면 그 안의 SKILL.md를 모두 찾고, 머리말에 이름이 없으면 폴더 이름을 씁니다. SKILL.md 외의 파일(스크립트 등)은 올라가지 않으며 zip은 지원하지 않습니다. 이 Mac에 있는 폴더라면 ‘로컬 폴더에서 가져오기’가 더 간단합니다.</p>
  <div className="cell-actions">
   <label className="skill-file" htmlFor={id+'-file'}>SKILL.md 파일 고르기<input id={id+'-file'} type="file" accept=".md,.markdown,text/markdown" multiple disabled={disabled} onChange={event=>void pick(event,false)}/></label>
   <label className="skill-file" htmlFor={id+'-folder'}>폴더 고르기<input id={id+'-folder'} type="file" multiple disabled={disabled} {...{webkitdirectory:''}} onChange={event=>void pick(event,true)}/></label>
  </div>
  {picked.length>0&&<><ul className="skill-picked">{picked.map(item=><li key={item.file}><code>{item.file}</code>{item.name&&<> → <code>{item.name}</code></>}{item.problem&&<span className="error"> {item.problem}</span>}</li>)}</ul>
   <label className="skill-check"><input type="checkbox" checked={replace} disabled={disabled} onChange={event=>setReplace(event.target.checked)}/>같은 이름의 스킬이 있으면 덮어쓰기 (직접 추가했거나 가져온 스킬만)</label>
   <div className="cell-actions"><button type="button" disabled={disabled} onClick={upload}>{busy==='upload'?'올리는 중…':picked.length+'개 올리기'}</button><button type="button" className="secondary" disabled={disabled} onClick={()=>setPicked([])}>취소</button></div></>}
  {results.length>0&&<ul className="skill-results" aria-label="올린 결과">{results.map(line=><li key={line}>{line}</li>)}</ul>}
 </div>;
}

function ImportSkills({run,busy}:{run:(key:string,work:()=>Promise<string>)=>Promise<boolean>;busy:string}){
 const id=useId();
 const [path,setPath]=useState(''),[scan,setScan]=useState<SkillScanResult|null>(null),[chosen,setChosen]=useState<Set<string>>(new Set()),[overwrite,setOverwrite]=useState(false),[result,setResult]=useState<SkillImportResult|null>(null);
 const check=(target:string)=>void run('scan',async()=>{
  setResult(null);
  const found=SkillScanResult.parse(await api('/api/skills/scan',{path:target.trim()}));
  setScan(found);setChosen(new Set(found.items.filter(item=>!item.problem&&!item.exists).map(item=>item.path)));
  return found.items.length?found.root+'에서 SKILL.md '+found.items.length+'개를 찾았습니다'+(found.truncated?' (상한에 걸려 일부만 봤습니다)':'')+'.':found.root+'에서 SKILL.md를 찾지 못했습니다.';
 });
 const submit=(event:FormEvent)=>{event.preventDefault();if(path.trim())check(path);};
 const importChosen=()=>{if(!scan)return;void run('import',async()=>{
  const done=SkillImportResult.parse(await api('/api/skills/import',{path:scan.root,items:[...chosen],overwrite}));
  setResult(done);setScan(null);setChosen(new Set());
  return '스킬 '+done.imported.length+'개를 가져왔습니다'+(done.skipped.length?', '+done.skipped.length+'개는 건너뛰었습니다':'')+'.';
 });};
 const toggle=(item:string,on:boolean)=>setChosen(current=>{const next=new Set(current);if(on)next.add(item);else next.delete(item);return next;});
 const disabled=busy!=='';
 return <div className="skill-form">
  <p className="muted">이 Mac의 폴더에서 <code>SKILL.md</code>를 찾습니다 (폴더 자체, 하위 폴더, 그 아래 폴더까지). 심볼릭 링크는 따라가지 않고, 숨김 폴더와 AgentOS 비공개 상태는 건너뜁니다. 가져온 스킬은 SKILL.md 내용만 저장하며 원본 폴더는 바꾸지 않습니다.</p>
  <form className="skill-scan" onSubmit={submit}>
   <label htmlFor={id+'-path'}>폴더 경로</label>
   <div className="skill-scan-row"><input id={id+'-path'} value={path} required autoComplete="off" spellCheck={false} placeholder="~/.claude/skills" disabled={disabled} onChange={event=>setPath(event.target.value)}/><button type="submit" disabled={disabled||!path.trim()}>{busy==='scan'?'찾는 중…':'폴더 검사'}</button></div>
   <div className="skill-suggestions" aria-label="자주 쓰는 폴더">{folderSuggestions.map(item=><button key={item} type="button" className="secondary" disabled={disabled} onClick={()=>{setPath(item);check(item);}}>{item}</button>)}</div>
  </form>
  {scan&&scan.items.length>0&&<fieldset className="skill-checklist" disabled={disabled}><legend>가져올 스킬 ({chosen.size}/{scan.items.length})</legend>
   <div className="cell-actions"><button type="button" className="secondary" onClick={()=>setChosen(new Set(scan.items.filter(item=>!item.problem&&(overwrite||!item.exists)).map(item=>item.path)))}>모두 선택</button><button type="button" className="secondary" onClick={()=>setChosen(new Set())}>선택 해제</button></div>
   <ul>{scan.items.map(item=><li key={item.path} className={item.problem?'is-problem':undefined}>
    <label className="skill-check"><input type="checkbox" checked={chosen.has(item.path)} disabled={!!item.problem} onChange={event=>toggle(item.path,event.target.checked)}/>
     <span><strong>{item.name||'(이름 없음)'}</strong>{item.exists&&<span className="badge skill-exists">이미 있음</span>} <code>{item.path}</code><br/><span className="muted">{item.problem??item.description}</span></span>
    </label></li>)}</ul>
   <label className="skill-check"><input type="checkbox" checked={overwrite} onChange={event=>setOverwrite(event.target.checked)}/>이미 있는 이름은 덮어쓰기 (직접 추가했거나 가져온 스킬만, 워크숍 스킬은 건너뜀)</label>
   <div className="cell-actions"><button type="button" disabled={!chosen.size} onClick={importChosen}>{busy==='import'?'가져오는 중…':'선택한 '+chosen.size+'개 가져오기'}</button></div>
  </fieldset>}
  {result&&(result.imported.length>0||result.skipped.length>0)&&<ul className="skill-results" aria-label="가져온 결과">
   {result.imported.map(item=><li key={'i'+item.path}><code>{item.path}</code> → {item.name}{item.replaced?' (덮어씀)':''}</li>)}
   {result.skipped.map(item=><li key={'s'+item.path} className="error"><code>{item.path}</code>: {item.reason}</li>)}
  </ul>}
 </div>;
}

// ---- 도구 ---------------------------------------------------------------------------------------------------------------------
function ToolsPanel(){
 const cache=useQueryClient();
 const catalog=useQuery({queryKey:toolsKey,queryFn:async()=>AgentToolCatalog.parse(await api('/api/tools'))});
 const profile=useQuery({queryKey:profileKey,queryFn:async()=>{try{return ToolProfileView.parse(await api('/api/tools/profile'));}catch{return null;}}});
 const rules=new Map((profile.data?.tools??[]).map(item=>[item.name,item]));
 const [allowText,setAllowText]=useState<string|null>(null),[denyText,setDenyText]=useState<string|null>(null);
 const saveProfile=async(patch:{profile?:string;allow?:string[];deny?:string[]},said:string)=>{
  setBusy(true);setError('');setNotice('');
  try{cache.setQueryData(profileKey,ToolProfileView.parse(await api('/api/tools/profile',patch,'PUT')));setAllowText(null);setDenyText(null);setNotice(said+' 새로 시작하는 실행부터 적용됩니다.');}
  catch(reason){setError(errorText(reason));}finally{setBusy(false);}
 };
 const [filter,setFilter]=useState<AgentToolSource|''>(''),[query,setQuery]=useState(''),[busy,setBusy]=useState(false),[error,setError]=useState(''),[notice,setNotice]=useState('');
 // The tool being switched and where to: its switch follows the click while the change is saved.
 const [switching,setSwitching]=useState<{name:string;on:boolean}|null>(null);
 const items=useMemo(()=>(catalog.data?.items??[]).filter(item=>(!filter||item.source===filter)&&(!query.trim()||(item.name+' '+item.description).toLowerCase().includes(query.trim().toLowerCase()))),[catalog.data,filter,query]);
 const toggle=async(tool:AgentToolInfo,on:boolean)=>{
  if(!catalog.data)return;
  setBusy(true);setError('');setNotice('');setSwitching({name:tool.name,on});
  try{
   // A tool the profile or a rule leaves out is turned on with agent.toolsAllow (and an exact agent.toolsDeny entry goes); turning a
   // tool off drops its exact allow entry and switches it off here as before.
   const view=profile.data,rule=rules.get(tool.name);
   if(view&&(on?rule?.hidden:view.allow.includes(tool.name)))cache.setQueryData(profileKey,ToolProfileView.parse(await api('/api/tools/profile',on?{allow:[...view.allow.filter(item=>item!==tool.name),tool.name],deny:view.deny.filter(item=>item!==tool.name)}:{allow:view.allow.filter(item=>item!==tool.name)},'PUT')));
   if(on?tool.disabled:!tool.disabled)cache.setQueryData(toolsKey,AgentToolCatalog.parse(await api('/api/tools/disabled',{disabled:on?catalog.data.disabled.filter(name=>name!==tool.name):[...catalog.data.disabled,tool.name]},'PUT')));
   await cache.invalidateQueries({queryKey:profileKey});
   setNotice(tool.name+(on?'을(를) 켰습니다.':'을(를) 껐습니다.')+' 새로 시작하는 실행(메인·서브 에이전트)부터 적용됩니다.');
  }
  catch(reason){setError(errorText(reason));}finally{setBusy(false);setSwitching(null);}
 };
 const counts=useMemo(()=>{const all=catalog.data?.items??[];return {builtin:all.filter(item=>item.source==='builtin').length,skill:all.filter(item=>item.source==='skill').length,mcp:all.filter(item=>item.source==='mcp').length};},[catalog.data]);
 return <section aria-labelledby="tools-heading" className="tools-panel">
  <h2 id="tools-heading">에이전트 도구</h2>
  <p className="muted">새 실행이 받는 도구 목록입니다 (실제 도구 조립 코드에서 읽음). 기본 도구는 하나씩 끌 수 있고, 끈 도구는 메인 에이전트와 서브 에이전트 모두의 새 실행에서 빠집니다. <code>ask_user</code>(소유자에게 묻기)와 <code>todo_write</code>(실행의 할 일 목록)는 실행 흐름이 의존해 끌 수 없습니다. MCP 도구는 MCP 서버 탭의 도구별 정책(허용·승인 필요·차단)으로 관리합니다.</p>
  {error&&<p role="alert" className="error">{error}</p>}{notice&&<p role="status" className="tools-skills-notice">{notice}</p>}
  <div className="tools-toolbar">
   <label>검색<input type="search" value={query} maxLength={100} placeholder="이름·설명" onChange={event=>setQuery(event.target.value)}/></label>
   <label>출처<select value={filter} onChange={event=>setFilter(event.target.value as AgentToolSource|'')}><option value="">전체</option>{(Object.keys(agentToolSourceLabels) as AgentToolSource[]).map(key=><option key={key} value={key}>{agentToolSourceLabels[key]} ({counts[key]})</option>)}</select></label>
  </div>
  {profile.data&&<details className="tools-profile">
   <summary>도구 프로필 (OpenClaw 호환): <strong>{profileLabels[profile.data.profile]??profile.data.profile}</strong>{profile.data.allow.length?' · 켜기 '+profile.data.allow.length:''}{profile.data.deny.length?' · 끄기 '+profile.data.deny.length:''}</summary>
   <p className="muted">OpenClaw의 <code>tools.profile</code>·<code>alsoAllow</code>·<code>deny</code>와 같은 규칙입니다. 이름은 AgentOS 이름이나 OpenClaw 이름(<code>read</code>, <code>bash</code>, <code>process</code>, <code>cron</code>…), 그룹(<code>group:fs</code>, <code>group:runtime</code>, <code>group:media</code>…), <code>bundle-mcp</code>, <code>*</code> 패턴을 씁니다. 끄기가 이깁니다. OpenClaw 호환으로 새로 만든 도구(apply_patch, view_image, code_execution, message, sessions_*, progress_card, theme, secrets, tts, image_generate)는 기본 꺼져 있고, 켜면 에이전트가 필요할 때 tool_search로 찾아 불러 씁니다. 설정 키: <code>agent.toolProfile</code>, <code>agent.toolsAllow</code>, <code>agent.toolsDeny</code>.</p>
   <div className="tools-toolbar">
    <label>프로필<select value={profile.data.profile} disabled={busy} onChange={event=>void saveProfile({profile:event.target.value},'도구 프로필을 '+(profileLabels[event.target.value]??event.target.value)+'(으)로 바꿨습니다.')}>{profile.data.profiles.map(item=><option key={item} value={item}>{profileLabels[item]??item}</option>)}</select></label>
   </div>
   <form className="tools-profile-lists" onSubmit={event=>{event.preventDefault();void saveProfile({allow:textList(allowText??listText(profile.data!.allow)),deny:textList(denyText??listText(profile.data!.deny))},'켜기·끄기 목록을 저장했습니다.');}}>
    <label>더 켜기 (agent.toolsAllow)<input value={allowText??listText(profile.data.allow)} maxLength={4000} placeholder="apply_patch, group:media" disabled={busy} onChange={event=>setAllowText(event.target.value)}/></label>
    <label>끄기 (agent.toolsDeny)<input value={denyText??listText(profile.data.deny)} maxLength={4000} placeholder="group:runtime, browser" disabled={busy} onChange={event=>setDenyText(event.target.value)}/></label>
    <div className="cell-actions"><button type="submit" className="secondary" disabled={busy||allowText===null&&denyText===null}>목록 저장</button></div>
   </form>
  </details>}
  {catalog.data&&catalog.data.unlistedMcpServers.length>0&&<p className="muted">도구 목록을 아직 모르는 MCP 서버: {catalog.data.unlistedMcpServers.join(', ')} — MCP 서버 탭에서 연결 테스트를 하면 여기에 나타납니다.</p>}
  {catalog.isPending?<p role="status">도구 목록을 읽는 중…</p>:catalog.error?<p role="alert" className="error">{catalog.error.message}</p>:items.length?<div className="table-scroll"><table className="tools-table">
   <thead><tr><th scope="col">이름</th><th scope="col">설명</th><th scope="col">출처</th><th scope="col">받는 실행</th><th scope="col">상태</th></tr></thead>
   <tbody>{items.map(tool=>{const rule=tool.mcp?undefined:rules.get(tool.name),off=tool.disabled||!!rule?.hidden;return <tr key={tool.source+tool.name} data-disabled={off}>
    <th scope="row" data-label="이름"><code>{tool.name}</code>{rule&&rule.openclaw.length>0&&<small className="muted tool-openclaw"> OpenClaw: {rule.openclaw.join(', ')}</small>}</th>
    <td data-label="설명">{tool.description||<span className="muted">설명 없음</span>}</td>
    <td data-label="출처" className="nowrap"><span className={'badge tool-source-'+tool.source}>{agentToolSourceLabels[tool.source]}</span>{tool.mcp&&<small className="muted"> {tool.mcp.server}</small>}</td>
    <td data-label="받는 실행" className="nowrap">{tool.roles.map(role=>roleLabels[role]).join(' · ')}</td>
    <td data-label="상태" className="nowrap">{tool.mcp?<span>{!tool.mcp.serverEnabled?'서버 꺼짐':tool.disabled?(tool.mcp.policy==='block'?'차단':'범위에서 제외'):mcpToolPolicyLabels[tool.mcp.policy]}</span>
     :tool.protected?<span className="muted">항상 켜짐</span>
     :<><label className="tools-switch"><input type="checkbox" role="switch" checked={switching?.name===tool.name?switching.on:!off} disabled={busy} aria-label={tool.name+' 사용'} onChange={event=>void toggle(tool,event.target.checked)}/><span aria-hidden="true">{(switching?.name===tool.name?switching.on:!off)?'켜짐':'꺼짐'}</span></label>{!tool.disabled&&rule?.hidden&&<small className="muted tool-hidden-reason">{rule.hidden}</small>}</>}</td>
   </tr>;})}</tbody>
  </table></div>:<p className="muted">조건에 맞는 도구가 없습니다.</p>}
  {catalog.data&&catalog.data.disabled.some(name=>!catalog.data.items.some(item=>item.name===name))&&<p className="muted">지금 설치되지 않았지만 꺼 둔 도구: {catalog.data.disabled.filter(name=>!catalog.data.items.some(item=>item.name===name)).join(', ')} <button type="button" className="secondary" disabled={busy} onClick={()=>{const known=catalog.data.disabled.filter(name=>catalog.data.items.some(item=>item.name===name));setBusy(true);void api('/api/tools/disabled',{disabled:known},'PUT').then(value=>cache.setQueryData(toolsKey,AgentToolCatalog.parse(value))).catch(reason=>setError(errorText(reason))).finally(()=>setBusy(false));}}>목록에서 지우기</button></p>}
 </section>;
}
