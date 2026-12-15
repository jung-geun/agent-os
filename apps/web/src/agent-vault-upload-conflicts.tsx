import type {AgentVaultConflictChoice,AgentVaultUploadPlan} from '@agent-os/contracts/agent-vault';

const choiceLabels:Record<AgentVaultConflictChoice,string>={replace:'덮어쓰기','keep-both':'둘 다 보관',skip:'건너뛰기'};
const choiceNotes:Record<AgentVaultConflictChoice,string>={replace:'기존 문서는 백업한 뒤 바꿉니다',"keep-both":'가져온 문서를 새 이름으로 둡니다',skip:'기존 문서를 그대로 둡니다'};

/** The choice that applies to one conflict: its own, else the one for all; skip when that is not possible for it. */
export function effectiveChoice(conflict:{path:string;choices:AgentVaultConflictChoice[]},all:AgentVaultConflictChoice,own:ReadonlyMap<string,AgentVaultConflictChoice>):AgentVaultConflictChoice{
 const wanted=own.get(conflict.path)??all;
 return conflict.choices.includes(wanted)?wanted:'skip';
}

/** Only when notes conflict: one choice for all of them, and (folded) a choice per note. */
export function ConflictStep({plan,all,setAll,own,setOwn,counts}:{plan:AgentVaultUploadPlan;all:AgentVaultConflictChoice;setAll:(value:AgentVaultConflictChoice)=>void;own:ReadonlyMap<string,AgentVaultConflictChoice>;setOwn:(value:ReadonlyMap<string,AgentVaultConflictChoice>)=>void;counts:Record<AgentVaultConflictChoice,number>}){
 const shown=plan.conflicts.slice(0,200);
 const pick=(path:string,value:string)=>{const next=new Map(own);if(value==='')next.delete(path);else next.set(path,value as AgentVaultConflictChoice);setOwn(next);};
 // The per-note table sits beside the fieldset, not inside it, so it keeps the full width of a narrow window.
 return <div className="vault-conflicts"><fieldset className="vault-conflict-box">
  <legend>충돌 {plan.conflictsTotal.toLocaleString()}개: 같은 경로에 내용이 다른 문서</legend>
  <div className="vault-conflict-all" role="radiogroup" aria-label="모든 충돌에">
   {(['keep-both','replace','skip'] as const).map(choice=><label key={choice} className="vault-check"><input type="radio" name="vault-conflict-all" value={choice} checked={all===choice} onChange={()=>setAll(choice)}/><span><strong>{choiceLabels[choice]}</strong> <small className="muted">{choiceNotes[choice]}</small></span></label>)}
  </div>
  <p className="muted vault-conflict-counts">덮어쓰기 {counts.replace.toLocaleString()} · 둘 다 보관 {counts['keep-both'].toLocaleString()} · 건너뛰기 {counts.skip.toLocaleString()}</p>
 </fieldset>
  <details className="vault-upload-skipped"><summary>하나씩 정하기{plan.conflictsTotal>shown.length?' (앞의 '+shown.length+'개)':''}</summary>
   <div className="table-scroll"><table className="table-stack table-stack-early vault-upload-table vault-conflict-table"><caption>충돌 ({plan.conflictsTotal.toLocaleString()}개)</caption>
    <thead><tr><th>문서</th><th>날짜 (vault / 가져온 것)</th><th>어떻게</th></tr></thead>
    <tbody>{shown.map(conflict=>{
     const current=effectiveChoice(conflict,all,own);
     return <tr key={conflict.path}>
      <td className="cell-wide"><span className="cell-title">{conflict.title??conflict.target}</span><small>{conflict.target}</small></td>
      <td data-label="날짜" className="nowrap">{conflict.existingUpdated??'—'} / {conflict.uploadedUpdated??'—'}</td>
      <td data-label="어떻게"><select aria-label={(conflict.title??conflict.target)+' 처리'} value={own.get(conflict.path)??''} onChange={event=>pick(conflict.path,event.target.value)}>
       <option value="">모두와 같게 ({choiceLabels[current]})</option>
       {conflict.choices.map(choice=><option key={choice} value={choice}>{choiceLabels[choice]}{choice==='replace'&&conflict.append?' (끝에 덧붙임)':''}</option>)}
      </select>{conflict.choices.length===1&&<small className="muted"> 바꿀 수 없는 문서라 건너뜁니다</small>}</td>
     </tr>;
    })}</tbody></table></div>
  </details>
 </div>;
}
