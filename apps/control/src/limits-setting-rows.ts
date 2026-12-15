import {rowInt,type SettingRow} from './settings-rows-common.ts';

/*
 * 서브 실행 한도 (settings.ts SchedulerLimits, 웹 `PUT /api/settings/limits`) as catalogue rows `limits.*`, so the TUI/CLI and the agent
 * can change them too. Raising a limit lets runs use more of the machine (CPU, memory, parallel sandboxes), which is a cost/resource
 * decision: confirm:true. Lowering never needs one. The source is the same service the web route calls; the control wiring supplies it.
 */
export interface Limits{maxRuns:number;maxSandboxes:number;cpu:number;memoryMiB:number;maxDepth:number;maxChildren:number}
export interface LimitsSource{get():Promise<Limits>;update(limits:Limits):Promise<unknown>}
const fields:{field:keyof Limits;min:number;max:number;text:string;grow:string}[]=[
 {field:'maxRuns',min:1,max:32,text:'동시에 도는 메인 작업(run) 수',grow:'동시 작업이 늘어 CPU·메모리·모델 비용이 함께 늘어납니다.'},
 {field:'maxSandboxes',min:1,max:32,text:'동시에 도는 샌드박스 수',grow:'동시 샌드박스가 늘어 CPU·메모리를 더 씁니다.'},
 {field:'cpu',min:1,max:32,text:'작업 하나가 쓰는 CPU 코어 수',grow:'작업마다 CPU를 더 차지해 이 기기의 다른 일이 느려질 수 있습니다.'},
 {field:'memoryMiB',min:512,max:65536,text:'작업 하나의 메모리(MiB)',grow:'작업마다 메모리를 더 차지해 기기가 느려지거나 멈출 수 있습니다.'},
 {field:'maxDepth',min:1,max:10,text:'하위 에이전트 중첩 깊이',grow:'하위 에이전트가 더 깊이 이어져 비용과 추적 어려움이 늘어납니다.'},
 {field:'maxChildren',min:1,max:100,text:'한 작업이 만들 수 있는 하위 에이전트 수',grow:'하위 에이전트가 더 많이 만들어져 비용이 늘어납니다.'},
];
export function limitsSettingRows(source:LimitsSource):SettingRow[]{
 return fields.map(item=>({
  key:'limits.'+item.field,group:'실행 한도',
  description:item.text+'. 새 작업부터 적용됩니다(웹 제어판 "실행 한도"와 같은 값).',
  values:item.min+' ~ '+item.max+' (정수)',who:'manager' as const,
  read:async()=>(await source.get())[item.field],
  parse:(input:unknown)=>rowInt(input,item.min,item.max),
  risk:(value:unknown,_actor:unknown,current:unknown)=>typeof value==='number'&&typeof current==='number'&&value>current?item.text+'을(를) '+current+' → '+value+'(으)로 늘립니다. '+item.grow:null,
  write:async(value:unknown)=>{await source.update({...await source.get(),[item.field]:value as number});},
 }));
}
