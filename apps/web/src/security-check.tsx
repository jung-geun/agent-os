import {useState} from 'react';
import {queryOptions,useQuery,useQueryClient} from '@tanstack/react-query';
import {exposureLabel,isOpenFinding,securityCostLabels,securityKindLabels,securitySeverities,securitySeverityLabels,securityStateLabels,securityTestLabel,securityUnverified,
 type SecurityDetail,type SecurityFinding,type SecurityFix,type SecurityReviewEstimate,type SecurityScan,type SecuritySeverity,type SecurityTarget,type SecurityTargetList} from '@agent-os/contracts/security-check';
import {api} from './api.ts';
import {errorText,whenShort} from './format.ts';
import {useAction} from './git-sources-action.ts';
import './security-check.css';

/*
 * 설정 › 보안 점검 (apps/control/src/security-*.ts, docs/security-check.md): the folders the owner picked, what the last check of each found
 * and what it could NOT look at, and for a finding its evidence, its fix and what can be done with it. Text of the checked repository is
 * shown as text only.
 */
const base='/api/security-check',key=['security-check'];
export const securityQuery=queryOptions({queryKey:key,queryFn:()=>api<SecurityTargetList>(base),retry:false,refetchOnWindowFocus:false,
 refetchInterval:query=>query.state.data?.items.some(item=>item.lastScan?.state==='running'||item.lastReview?.state==='running')?1500:false});
export const securityDetailQuery=(id:string)=>queryOptions({queryKey:[...key,id],queryFn:()=>api<SecurityDetail>(base+'/targets/'+id),retry:false,refetchOnWindowFocus:false,
 refetchInterval:query=>{const target=query.state.data?.target;return target?.lastScan?.state==='running'?1500:target?.lastReview?.state==='running'||query.state.data?.fixes?.some(item=>item.state==='preparing'||item.state==='publishing')?5000:false;}});
const useRefresh=()=>{const cache=useQueryClient();return ()=>cache.invalidateQueries({queryKey:key});};

export function Severity({value,count}:{value:SecuritySeverity;count?:number}){return <span className={'sec-chip '+value}>{securitySeverityLabels[value]}{typeof count==='number'?' '+count:''}</span>;}
export function Counts({target}:{target:SecurityTarget}){
 if(!target.lastScan?.finishedAt&&!target.openTotal)return <span className="sec-chip">점검 전</span>;
 return target.openTotal?<>{securitySeverities.filter(item=>target.counts[item]).map(item=><Severity key={item} value={item} count={target.counts[item]}/>)}</>:<span className="sec-chip ok">발견 없음</span>;
}
/** The last check in one line. What was not checked is always part of it. */
const scanText=(scan:SecurityScan|null)=>!scan?'아직 점검하지 않았습니다':scan.state==='running'?'점검 중…':scan.state==='failed'?'점검 실패: '+(scan.error??'알 수 없는 오류')
 :whenShort(scan.finishedAt)+' 점검'+(scan.notCheckedTotal?' · 확인하지 못한 것 '+scan.notCheckedTotal+'개':'');

function AddTarget({data,onAdded}:{data:SecurityTargetList;onAdded:(id:string)=>void}){
 const action=useAction(),refresh=useRefresh(),[project,setProject]=useState(data.projects[0]?.id??''),[path,setPath]=useState(''),[osv,setOsv]=useState(true),[github,setGithub]=useState(true);
 return <form className="sec-card sec-form" onSubmit={event=>{event.preventDefault();void action.run(async()=>{
  const made=await api<SecurityTarget>(base+'/targets',{...project?{projectId:project}:{path:path.trim()},osv,github});await refresh();onAdded(made.id);
 });}}>
  <h3>점검할 프로젝트나 폴더</h3>
  <div className="sec-fields">
   <label className="sec-field"><span>대상</span><select value={project} onChange={event=>setProject(event.target.value)}>{data.projects.map(item=><option key={item.id} value={item.id}>{item.name}</option>)}<option value="">폴더 직접 입력</option></select></label>
   {!project&&<label className="sec-field"><span>폴더 경로</span><input value={path} required spellCheck={false} placeholder="/home/me/my-app" onChange={event=>setPath(event.target.value)}/></label>}
  </div>
  <label className="sec-check"><input type="checkbox" checked={osv} onChange={event=>setOsv(event.target.checked)}/><span>{data.notice}</span></label>
  <label className="sec-check"><input type="checkbox" checked={github} onChange={event=>setGithub(event.target.checked)}/><span>GitHub 저장소면 등록한 Git 소스로 GitHub의 보안 경고도 읽습니다.</span></label>
  <div className="sec-row"><button type="submit" disabled={action.busy}>{action.busy?'추가하는 중…':'추가'}</button></div>
  {action.error&&<p className="error" role="alert">{action.error}</p>}
 </form>;
}
function TargetCard({target,onOpen,focus}:{target:SecurityTarget;onOpen:()=>void;/** Came back from it: the keyboard goes on where it was. */focus:boolean}){
 const action=useAction(),refresh=useRefresh(),running=target.lastScan?.state==='running';
 return <li className="sec-card">
  <h3 title={target.name}>{target.name}</h3><span className="sec-path">{target.root}</span>
  <div className="sec-row"><Counts target={target}/></div><p className="muted">{scanText(target.lastScan)}</p>
  <div className="sec-row"><button type="button" className="secondary" autoFocus={focus} onClick={onOpen} aria-label={target.name+' 결과 보기'}>결과 보기</button>
   <button type="button" className="secondary" disabled={action.busy||running} aria-label={target.name+' 지금 점검'} onClick={()=>void action.run(async()=>{await api(base+'/targets/'+target.id+'/scan',{});await refresh();})}>{running?'점검 중…':'지금 점검'}</button></div>
  {action.error&&<p className="error" role="alert">{action.error}</p>}
 </li>;
}

/** 위험 수용: why, and until when. It opens again by itself after that day. */
function Accept({finding,onDone}:{finding:SecurityFinding;onDone:()=>void}){
 const action=useAction(),[reason,setReason]=useState(''),[days,setDays]=useState('90');
 return <form className="sec-form" onSubmit={event=>{event.preventDefault();void action.run(async()=>{await api(base+'/findings/'+finding.id+'/accept',{reason:reason.trim(),days:Number(days)});onDone();});}}>
  <div className="sec-fields"><label className="sec-field"><span>고치지 않는 이유</span><input value={reason} required minLength={3} maxLength={500} autoFocus onChange={event=>setReason(event.target.value)}/></label>
   <label className="sec-field"><span>기간</span><select value={days} onChange={event=>setDays(event.target.value)}><option value="30">30일</option><option value="90">90일</option><option value="180">180일</option><option value="365">1년</option></select></label></div>
  <div className="sec-row"><button type="submit" disabled={action.busy}>위험 수용</button><small className="muted">기간이 지나면 다시 열립니다.</small></div>
  {action.error&&<p className="error" role="alert">{action.error}</p>}
 </form>;
}
/** 고치기: an agent changes a branch of its own; the user looks at the change and only then opens the PR. */
function Fix({finding,fix,onChanged}:{finding:SecurityFinding;fix:SecurityFix|null;onChanged:()=>void}){
 const action=useAction(),[asking,setAsking]=useState(false),[diff,setDiff]=useState<{diff:string;truncated:boolean}|null>(null),[advisory,setAdvisory]=useState<string|null>(null);
 const live=fix&&fix.state!=='discarded'?fix:null,again=!live||live.state==='failed'||live.state==='published',call=(work:()=>Promise<unknown>)=>void action.run(async()=>{await work();onChanged();});
 return <div className="sec-form">
  {live?.state==='preparing'&&<p role="status">고치는 중… 에이전트가 별도 브랜치에서 바꾸고 테스트합니다.</p>}
  {live?.state==='publishing'&&<p role="status">PR을 만드는 중…</p>}
  {live?.state==='failed'&&<p role="status">고치지 못했습니다: {live.error??'알 수 없는 오류'}</p>}
  {live?.state==='published'&&live.url&&<p role="status">PR을 만들었습니다. <a href={live.url} target="_blank" rel="noreferrer noopener">PR 보기</a> 병합은 직접 하세요.</p>}
  {live?.state==='ready'&&<div className="sec-note" role="status"><p>고친 변경이 준비되었습니다. 파일 {live.files.length}개 (+{live.insertions} −{live.deletions})</p>
   <ul><li>{securityTestLabel(live.tests)}{live.tests?.command&&<> · <span className="sec-path">{live.tests.command}</span></>}</li>{live.resolved!==null&&<li>{live.resolved?'잠금 파일에서 취약한 버전이 없어졌습니다':'잠금 파일에 취약한 버전이 아직 남아 있습니다'}</li>}
    <li>브랜치 <span className="sec-path">{live.branch}</span></li>{!live.canPublish&&<li>{finding.kind==='code'?'코드 약점은 공개 저장소의 PR에 적지 않습니다. 비공개 저장소에서만 PR을 만듭니다.':'PR을 만들려면 이 저장소의 토큰 방식 Git 소스가 필요합니다.'}</li>}{live.error&&<li>{live.error}</li>}</ul></div>}
  {diff&&<><pre className="sec-code" tabIndex={0} aria-label="변경 내용">{diff.diff}</pre>{diff.truncated&&<p className="muted">변경이 커서 앞부분만 보입니다.</p>}</>}
  {advisory!==null&&<label className="sec-field"><span>비공개 권고 글</span><textarea className="sec-text" readOnly rows={10} value={advisory} onFocus={event=>event.target.select()}/><small className="muted">저장소의 비공개 보안 신고란에 붙여 넣으세요. AgentOS가 올리지 않습니다.</small></label>}
  {asking&&<div className="sec-note"><p>AI 에이전트가 별도 브랜치에서 코드를 바꾸고 이 프로젝트의 테스트를 실행합니다. AI 사용량이 듭니다. 병합하지 않습니다.</p><div className="sec-row"><button type="button" autoFocus disabled={action.busy} onClick={()=>{setAsking(false);setDiff(null);call(()=>api(base+'/findings/'+finding.id+'/fix',{}));}}>고치기 시작</button><button type="button" className="secondary" onClick={()=>setAsking(false)}>취소</button></div></div>}
  <div className="sec-row">
   {again&&!asking&&isOpenFinding(finding)&&finding.kind!=='secret'&&<button type="button" className="secondary" disabled={action.busy} onClick={()=>setAsking(true)}>{live?'다시 고치기…':'고치기…'}</button>}
   {live&&(live.state==='ready'||live.state==='published')&&<button type="button" className="secondary" aria-expanded={!!diff} disabled={action.busy} onClick={()=>diff?setDiff(null):void action.run(async()=>setDiff(await api(base+'/fixes/'+live.id+'/diff')))}>{diff?'변경 닫기':'변경 보기'}</button>}
   {live?.state==='ready'&&live.canPublish&&<button type="button" disabled={action.busy} onClick={()=>call(()=>api(base+'/fixes/'+live.id+'/publish',{}))}>PR 만들기</button>}
   {live&&(live.state==='ready'||live.state==='preparing')&&<button type="button" className="secondary" disabled={action.busy} onClick={()=>{setDiff(null);call(()=>api(base+'/fixes/'+live.id,{},'DELETE'));}}>{live.state==='ready'?'변경 버리기':'중단'}</button>}
   {finding.kind==='code'&&<button type="button" className="secondary" aria-expanded={advisory!==null} disabled={action.busy} onClick={()=>advisory!==null?setAdvisory(null):void action.run(async()=>setAdvisory((await api<{text:string}>(base+'/findings/'+finding.id+'/advisory')).text))}>비공개 권고 글</button>}
  </div>
  {action.error&&<p className="error" role="alert">{action.error}</p>}
 </div>;
}
const confidence={high:'높음',medium:'보통',low:'낮음'} as const;
function Finding({finding,fix,onChanged}:{finding:SecurityFinding;fix:SecurityFix|null;onChanged:()=>void}){
 const action=useAction(),[accepting,setAccepting]=useState(false),exposure=exposureLabel(finding.locations);
 return <li><details className="sec-item">
  <summary><span className="sec-row"><Severity value={finding.severity}/><span className="sec-chip">{securityKindLabels[finding.kind]}</span><span className="sec-chip">{securityStateLabels[finding.state]}</span>
   {!finding.verified&&<span className="sec-chip" title="이 코드에서 실제로 공격할 수 있는지는 확인하지 않았습니다">{securityUnverified}</span>}{exposure&&<small className="muted">{exposure}</small>}</span>
   <span className="sec-item-title">{finding.title}</span></summary>
  <div className="sec-body">
   <dl className="sec-facts">
    <div><dt>무엇이 문제인가</dt><dd>{finding.explanation}</dd></div>
    <div><dt>고치는 방법</dt><dd>{finding.fix}</dd></div>
    <div><dt>위치</dt><dd><ul className="sec-places">{finding.locations.slice(0,20).map((place,index)=><li key={index} className="sec-path">{place.path}{place.line?':'+place.line:''}{place.version?' · '+place.version:''}</li>)}{finding.locations.length>20&&<li>외 {finding.locations.length-20}곳</li>}</ul></dd></div>
    {finding.evidence&&<div><dt>근거</dt><dd><pre className="sec-code" tabIndex={0}>{finding.evidence}</pre></dd></div>}
    {finding.confidence&&<div><dt>확신</dt><dd>{confidence[finding.confidence]}{!finding.verified&&' · 실제로 공격할 수 있는지는 확인하지 않았습니다'}</dd></div>}
    {finding.links.length>0&&<div><dt>자료</dt><dd className="sec-row">{finding.links.map(link=><a key={link.url} href={link.url} target="_blank" rel="noreferrer noopener">{link.label}</a>)}</dd></div>}
    {finding.accepted&&<div><dt>위험 수용</dt><dd>{finding.accepted.reason} · {whenShort(finding.accepted.until)}까지</dd></div>}
    <div><dt>처음 본 날 · 마지막으로 본 날</dt><dd>{whenShort(finding.firstSeenAt)} · {whenShort(finding.lastSeenAt)}</dd></div>
   </dl>
   <Fix finding={finding} fix={fix} onChanged={onChanged}/>
   <div className="sec-row">
    {isOpenFinding(finding)&&<button type="button" className="secondary" aria-expanded={accepting} onClick={()=>setAccepting(!accepting)}>{accepting?'취소':'위험 수용…'}</button>}
    {finding.state==='accepted'&&<button type="button" className="secondary" disabled={action.busy} onClick={()=>void action.run(async()=>{await api(base+'/findings/'+finding.id+'/reopen',{});onChanged();})}>다시 열기</button>}
   </div>
   {accepting&&<Accept finding={finding} onDone={()=>{setAccepting(false);onChanged();}}/>}
   {action.error&&<p className="error" role="alert">{action.error}</p>}
  </div>
 </details></li>;
}
function NotChecked({scan}:{scan:SecurityScan}){
 if(!scan.notCheckedTotal)return null;
 return <details className="sec-note"><summary>확인하지 못한 것 {scan.notCheckedTotal}개 · 안전하다는 뜻이 아닙니다</summary>
  <ul>{scan.notChecked.map((item,index)=><li key={index}><span className="sec-path">{item.path}</span> · {item.reason}</li>)}{scan.notCheckedTotal>scan.notChecked.length&&<li>외 {scan.notCheckedTotal-scan.notChecked.length}개</li>}</ul></details>;
}
/** 코드 검토: how big it would be first, then the owner starts it. */
function Review({target,onChanged}:{target:SecurityTarget;onChanged:()=>void}){
 const action=useAction(),[plan,setPlan]=useState<SecurityReviewEstimate|null>(null),review=target.lastReview??null,url=base+'/targets/'+target.id+'/review',running=review?.state==='running';
 return <section className="sec-card" aria-label="코드 검토"><h3>코드 검토</h3>
  <p>AI가 로그인, 권한, 외부 입력, 파일·명령, 외부 요청 부분을 읽고 약점을 찾습니다. 코드를 고치거나 실행하지 않습니다. 읽은 코드는 연결된 AI 모델로 전송됩니다.</p>
  {review&&<p role="status">{running?'검토 중… '+whenShort(review.startedAt)+' 시작':review.state==='failed'?'검토 실패: '+(review.error??'알 수 없는 오류'):whenShort(review.finishedAt)+' 검토 · 읽은 파일 '+review.covered.length+'개'}</p>}
  {review&&!running&&<NotChecked scan={review}/>}
  {plan&&!running&&(plan.files?<p>파일 {plan.files}개를 읽습니다. 예상 사용량 <strong>{securityCostLabels[plan.cost]}</strong> (약 {Math.round(plan.tokens/1000)}천 토큰).{plan.filesLeft>0&&' 다른 코드 파일 '+plan.filesLeft+'개는 읽지 않습니다.'}{plan.codeAlerts>0&&' GitHub이 이미 찾은 '+plan.codeAlerts+'건은 다시 적지 않습니다.'}</p>:<p>검토할 코드 파일을 찾지 못했습니다.</p>)}
  <div className="sec-row">{running?<button type="button" className="secondary" disabled={action.busy} onClick={()=>void action.run(async()=>{await api(url,{},'DELETE');onChanged();})}>검토 중단</button>
   :plan?.files?<><button type="button" disabled={action.busy} onClick={()=>void action.run(async()=>{await api(url,{});setPlan(null);onChanged();})}>검토 시작</button><button type="button" className="secondary" onClick={()=>setPlan(null)}>취소</button></>
   :<button type="button" className="secondary" disabled={action.busy} onClick={()=>void action.run(async()=>setPlan(await api<SecurityReviewEstimate>(url)))}>{action.busy?'계산하는 중…':'예상 사용량 보기'}</button>}</div>
  {action.error&&<p className="error" role="alert">{action.error}</p>}
 </section>;
}
const views={open:'열림',accepted:'위험 수용',fixed:'고쳐짐'} as const;
function Options({target,onChanged,onRemoved}:{target:SecurityTarget;onChanged:()=>void;onRemoved:()=>void}){
 const action=useAction(),[removing,setRemoving]=useState(false);
 const save=(change:{osv?:boolean;github?:boolean})=>void action.run(async()=>{await api(base+'/targets/'+target.id,change,'PATCH');onChanged();});
 const plan=(value:{enabled:boolean;autoFix:boolean})=>void action.run(async()=>{await api(base+'/targets/'+target.id+'/schedule',value,'PUT');onChanged();});
 return <details className="sec-card"><summary>설정</summary><div className="sec-form">
  <label className="sec-check"><input type="checkbox" checked={target.options.osv} disabled={action.busy} onChange={event=>save({osv:event.target.checked})}/><span>패키지 이름과 버전을 osv.dev로 보내 취약점 확인</span></label>
  <label className="sec-check"><input type="checkbox" checked={target.options.github} disabled={action.busy} onChange={event=>save({github:event.target.checked})}/><span>GitHub 보안 경고 읽기</span></label>
  {target.schedule&&<label className="sec-check"><input type="checkbox" checked={target.schedule.enabled} disabled={action.busy} onChange={event=>plan({enabled:event.target.checked,autoFix:false})}/><span>매주 자동으로 점검. 심각하거나 높은 항목이 새로 나올 때만 알립니다. 시각은 자동화에서 바꿉니다(처음에는 월요일 09:00).</span></label>}
  {target.schedule?.enabled&&<label className="sec-check"><input type="checkbox" checked={target.schedule.autoFix} disabled={action.busy} onChange={event=>plan({enabled:true,autoFix:event.target.checked})}/><span>주간 점검에서 새로 찾은 심각·높음 패키지 취약점을 AI가 고치고 PR까지 만듭니다. 한 번에 3건까지이고, 병합은 하지 않습니다.</span></label>}
  <div className="sec-row">{removing?<><span>점검 기록을 지울까요? 폴더는 그대로 둡니다.</span><button type="button" className="danger" disabled={action.busy} onClick={()=>void action.run(async()=>{await api(base+'/targets/'+target.id,{},'DELETE');onRemoved();})}>지우기</button><button type="button" className="secondary" onClick={()=>setRemoving(false)}>취소</button></>
   :<button type="button" className="secondary" onClick={()=>setRemoving(true)}>대상에서 빼기…</button>}</div>
  {action.error&&<p className="error" role="alert">{action.error}</p>}
 </div></details>;
}
function Target({id,onBack}:{id:string;onBack:()=>void}){
 const query=useQuery(securityDetailQuery(id)),refresh=useRefresh(),action=useAction(),[view,setView]=useState<keyof typeof views>('open');
 const back=<div className="sec-row"><button type="button" className="secondary" onClick={onBack} autoFocus>← 목록</button></div>;
 if(query.isPending)return <div className="sec">{back}<p className="muted" role="status">불러오는 중…</p></div>;
 if(query.error)return <div className="sec">{back}<p className="error" role="alert">결과를 불러오지 못했습니다: {errorText(query.error)}</p></div>;
 const {target,findings,fixes=[]}=query.data,scan=target.lastScan,running=scan?.state==='running',changed=()=>void refresh();
 const inView=(name:keyof typeof views)=>findings.filter(item=>name==='open'?isOpenFinding(item):item.state===name),shown=inView(view);
 return <div className="sec">{back}
  <h2 title={target.name}>{target.name}</h2><span className="sec-path">{target.root}{target.repo?' · '+target.repo.host+'/'+target.repo.path+(target.repo.public===null?'':target.repo.public?' (공개)':' (비공개)'):''}</span>
  <div className="sec-row"><Counts target={target}/><button type="button" disabled={running||action.busy} onClick={()=>void action.run(async()=>{await api(base+'/targets/'+id+'/scan',{});await refresh();})}>{running?'점검 중…':'지금 점검'}</button></div>
  {action.error&&<p className="error" role="alert">{action.error}</p>}
  <p role="status">{scanText(scan)}{scan?.changes&&' · 새로 발견 '+scan.changes.new.length+' · 다시 나타남 '+scan.changes.reopened.length+' · 고쳐짐 '+scan.changes.fixed.length}</p>
  {scan&&<NotChecked scan={scan}/>}
  <div className="sec-row" role="group" aria-label="발견 항목 보기">{(Object.keys(views) as (keyof typeof views)[]).map(name=><button key={name} type="button" className="secondary" aria-pressed={view===name} onClick={()=>setView(name)}>{views[name]} {inView(name).length}</button>)}</div>
  {shown.length?<ul className="sec-list">{shown.map(item=><Finding key={item.id} finding={item} fix={fixes.find(one=>one.findingId===item.id)??null} onChanged={changed}/>)}</ul>
   :<p className="muted">{view!=='open'?'해당하는 항목이 없습니다.':!scan?'먼저 점검하세요.':'확인한 파일 '+scan.covered.length+'개에서 알려진 문제를 찾지 못했습니다.'}</p>}
  <Review target={target} onChanged={changed}/>
  <Options target={target} onChanged={changed} onRemoved={()=>{changed();onBack();}}/>
 </div>;
}
export function SecurityCheckSettings(){
 const query=useQuery(securityQuery),[open,setOpen]=useState<string|null>(null),[last,setLast]=useState(''),[adding,setAdding]=useState(false);
 if(open)return <Target key={open} id={open} onBack={()=>{setLast(open);setOpen(null);}}/>;
 if(query.isPending)return <p className="muted" role="status">불러오는 중…</p>;
 if(query.error)return <div role="alert"><p className="error">보안 점검을 불러오지 못했습니다: {errorText(query.error)}</p><button type="button" className="secondary" onClick={()=>void query.refetch()}>다시 조회</button></div>;
 const data=query.data;
 return <div className="sec">
  <p>고른 프로젝트의 패키지 취약점과 GitHub Actions 설정을 점검합니다. 파일을 읽기만 하고, 그 안의 코드는 실행하지 않습니다.</p>
  <div className="sec-row"><button type="button" aria-expanded={adding} onClick={()=>setAdding(!adding)}>{adding?'추가 닫기':'대상 추가'}</button></div>
  {adding&&<AddTarget data={data} onAdded={id=>{setAdding(false);setOpen(id);}}/>}
  {data.items.length?<ul className="sec-list">{data.items.map(item=><TargetCard key={item.id} target={item} focus={last===item.id} onOpen={()=>setOpen(item.id)}/>)}</ul>:<p className="muted">고른 대상이 없습니다. 대상을 추가하기 전에는 아무것도 점검하지 않습니다.</p>}
 </div>;
}
