import {projectTodoStateLabels,type ProjectTodoActor,type ProjectTodoEvent,type ProjectTodoList} from '@agent-os/contracts/project-todos';

/* Pure helpers of the project TODO views (project-todos.tsx): who, what happened, which items a view shows. */

/** "오케스트레이터", "소유자", "작업자 · 로그 정리" — who proposed, holds or changed an item; "없음" for nobody. */
export function actorLabel(actor:ProjectTodoActor|null):string{
 if(!actor)return '없음';
 if(actor.kind==='orchestrator')return '오케스트레이터';
 if(actor.kind==='owner')return actor.label||'소유자';
 return '작업자 · '+(actor.label.length>60?actor.label.slice(0,59)+'…':actor.label);
}
const actionWords:Record<ProjectTodoEvent['action'],string>={added:'발의',claimed:'맡음',released:'담당 해제',assigned:'담당 지정',updated:'내용 변경',state:'상태 변경',done:'완료',cancelled:'취소',reopened:'다시 엶',comment:'의견'};
/** One history line: who, what, the new state, the note. */
export function historyLine(entry:ProjectTodoEvent):string{
 const moved=entry.toState&&entry.toState!==entry.fromState&&entry.action!=='done'&&entry.action!=='cancelled'?' → '+projectTodoStateLabels[entry.toState]:'';
 return actorLabel(entry.actor)+' · '+actionWords[entry.action]+moved+(entry.note?': '+entry.note:'');
}
type Counts=ProjectTodoList['counts'];
export type TodoView='open'|'blocked'|'closed'|'all';
/** The views of the board, each with how many items it holds. */
export const todoFilters:readonly {value:TodoView;label:string;count?:(counts:Counts)=>number}[]=[
 {value:'open',label:'열린 일',count:counts=>counts.open+counts.claimed+counts.in_progress+counts.blocked},
 {value:'blocked',label:'막힘',count:counts=>counts.blocked},
 {value:'closed',label:'끝난 일',count:counts=>counts.done+counts.cancelled},
 {value:'all',label:'전체'},
];
/** "열림 3 · 맡음 1 · 진행 중 2 · 막힘 1 · 완료 9" (zero counts left out; "항목 없음" when empty). */
export function todoCountsLabel(counts:Counts):string{
 const parts=(Object.keys(projectTodoStateLabels) as (keyof Counts)[]).filter(state=>counts[state]>0).map(state=>projectTodoStateLabels[state]+' '+counts[state]);
 return parts.length?parts.join(' · '):'항목 없음';
}
