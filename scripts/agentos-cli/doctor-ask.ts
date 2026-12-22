import type {DoctorCheck,DoctorReport} from './doctor.ts';
import {applyFix,FixRefused,requiredWord,type FixDeps,type FixResult} from './doctor-fix.ts';

/*
 * `agentos doctor` in a terminal, after the report is printed: the owner picks a fix by its number and each one is explained and confirmed
 * before it runs (the word shown for what interrupts work), as the TUI's former 점검 screen did. Enter alone ends it, changing nothing.
 */

export interface AskIo {out:(text:string)=>void;ask:(question:string)=>Promise<string>}
/** The fixes a report offers, one per thing to fix (opening a log is not a fix). */
export function offeredFixes(report:DoctorReport):DoctorCheck[]{
 const seen=new Set<string>();
 return report.checks.filter(check=>{
  if(!check.fix||check.fix.kind==='open-log')return false;
  const key=check.fix.kind+':'+(check.fix.target??'');
  if(seen.has(key))return false;
  seen.add(key);return true;
 });
}
/** Asks until Enter; returns the last report (checked again after each fix). */
export async function askFixes(first:DoctorReport,io:AskIo,deps:FixDeps&{check:()=>Promise<DoctorReport>;apply?:((...args:Parameters<typeof applyFix>)=>Promise<FixResult>)|undefined}):Promise<DoctorReport>{
 let report=first;
 for(;;){
  const offered=offeredFixes(report);
  if(!offered.length)return report;
  io.out('\n고칠 수 있는 항목:\n'+offered.map((check,index)=>'  '+(index+1)+'. '+check.fix!.label+' ('+check.title+')').join('\n'));
  const answer=(await io.ask('고칠 번호 (Enter 그만두기): ')).trim();
  if(!answer)return report;
  const check=/^\d+$/.test(answer)?offered[Number(answer)-1]:undefined;
  if(!check){io.out('1~'+offered.length+' 사이 번호를 입력하세요.');continue;}
  const fix=check.fix!,word=requiredWord(fix.kind);
  io.out(check.title+': '+check.detail+'\n'+fix.explain);
  const said=(await io.ask(word?'실행하려면 "'+word+'"를 입력하세요: ':'실행할까요? [y/N] ')).trim();
  if(word?said!==word:!/^(y|yes|ㅛ|예|네)$/i.test(said)){io.out('고치지 않았습니다.');continue;}
  try{const result=await (deps.apply??applyFix)(fix,deps,word?{word}:{});io.out((result.applied?'✅ ':'')+result.message);}
  catch(error){io.out((error instanceof FixRefused?'⛔ ':'❌ ')+(error instanceof Error?error.message:String(error)));continue;}
  report=await deps.check();
 }
}
