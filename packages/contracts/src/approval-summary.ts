import type {NativeQuestionCall} from './native-agent.ts';

/*
 * What an approval card shows first: the command, its settings and what the server found about its effect. The report of
 * apps/control/src/delete-impact.ts names eight categories; the ones it could not check are one remark here, never silence, and the
 * whole report stays behind the card's details. Display only: the card approves the real call.
 */
const unknown='확인하지 못함';
const size=(bytes:number)=>bytes<1024?bytes+' B':bytes<1024**2?(bytes/1024).toFixed(1)+' KB':bytes<1024**3?(bytes/1024**2).toFixed(1)+' MB':(bytes/1024**3).toFixed(1)+' GB';
export interface ImpactSummary {/** The part of the command that matched. */why:string|null;/** What was found: paths, counts, uncommitted files, uses elsewhere. */facts:string[];/** Something could not be checked. */partial:boolean}
export function impactSummary(impact:string|undefined):ImpactSummary|null{
 if(!impact)return null;
 const out:ImpactSummary={why:null,facts:[],partial:impact.includes(unknown)||impact.includes('나머지')};
 for(const row of impact.split('\n')){
  const at=row.indexOf(': '),name=row.slice(0,at),value=row.slice(at+2).trim();
  if(at<0||value.startsWith(unknown))continue;
  if(name==='걸린 부분')out.why=value;
  else if(name==='대상 경로')out.facts.push(value.replace(/ · 그 외 확인하지 못함$/,''));
  else if(name==='파일 수·크기'){const found=/^(\d+)개 · (\d+) B/.exec(value);out.facts.push(found?'파일 '+found[1]+'개 '+size(Number(found[2])):value);}
  else if(name==='Git 추적·미커밋'){const changed=/미커밋 (\d+)개/.exec(value)?.[1];if(changed===undefined)out.facts.push('Git '+value);else if(changed!=='0')out.facts.push('미커밋 '+changed+'개');}
  // 0 references are not worth a line; an unfinished count says so through `partial`.
  else if(!value.startsWith('0개'))out.facts.push(name+' '+value.replace(/ · 나머지 확인하지 못함/,''));
 }
 return out;
}
/** The summary as one line; always says when the effect, or a part of it, was not checked. */
export function impactLine(impact:string|undefined):string|null{
 const found=impactSummary(impact);
 if(!found)return null;
 return [...found.facts,found.facts.length?found.partial?'일부만 확인':'':'영향 확인 못 함'].filter(Boolean).join(' · ');
}

export interface CallSummary {/** The input without the settings below it. */command:string;/** Settings in words: 백그라운드, 제한 10분, 폴더 …. */settings:string[]}
const wait=(ms:number)=>ms>=60_000?Math.round(ms/6000)/10+'분':Math.round(ms/100)/10+'초';
/** Splits the settings callDetail appends to a command ("# timeoutMs: 600000"); a line that is none of them stays part of the command. */
export function callSummary(call:NativeQuestionCall):CallSummary{
 const settings:string[]=[];let command=call.input;
 if(call.tool==='exec'||call.tool==='terminal'){
  const tail=/\n\n((?:# [A-Za-z]+: [^\n]*(?:\n|$))+)$/.exec(command);
  if(tail){
   const rest:string[]=[];
   for(const row of tail[1]!.split('\n').filter(Boolean)){
    const [,key,value='']=/^# ([A-Za-z]+): (.*)$/.exec(row)!;
    if(key==='background')settings.push(value==='true'?'백그라운드':'background: '+value);
    else if(key==='timeoutMs'&&/^\d+$/.test(value))settings.push('제한 '+wait(Number(value)));
    else if(key==='cwd')settings.push('폴더 '+value);
    else rest.push(row);
   }
   command=command.slice(0,tail.index)+(rest.length?'\n\n'+rest.join('\n'):'');
  }
 }
 if(call.redacted)settings.push('비밀값 가림');
 if(call.truncated)settings.push('가운데 생략');
 return {command,settings};
}

/** The effect with the part of the command that made the card ask, for a surface without the full report beside it. */
export function impactText(report:string|undefined):string|null{
 const line=impactLine(report),why=impactSummary(report)?.why;
 return line&&why?why+' → '+line:line;
}
