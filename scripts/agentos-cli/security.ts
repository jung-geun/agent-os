import {resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {exposureLabel,isOpenFinding,SecurityDetail,SecurityScan,securitySeverities,securitySeverityLabels,securityKindLabels,securityStateLabels,SecurityTarget,SecurityTargetList,securityUnverified} from '@agent-os/contracts/security-check';
import type {CliIo} from '../agentos.ts';
import {ControlClient} from './client.ts';

/*
 * `agentos security`: 보안 점검 from the terminal (apps/control/src/security-*.ts, docs/security-check.md), through the CLI routes. Naming a folder is
 * picking it: `scan PATH` adds the folder to the targets when it is not one yet. Exit code 0: checked, 1: could not check, 3: checked
 * and an open high or critical finding exists (for scripts).
 */
const usage=[
 '사용법: agentos security scan [폴더] [--no-osv] [--no-github] [--json]   폴더 점검 (기본: 지금 폴더)',
 '       agentos security findings [폴더] [--all] [--json]                 발견 항목',
 '       agentos security list [--json]                                    점검 대상',
 '       agentos security rm 폴더                                         대상과 점검 기록 지우기 (폴더는 그대로 둠)',
 '패키지 이름과 버전을 osv.dev로 보냅니다. 보내지 않으려면 --no-osv를 쓰세요(패키지는 확인하지 않은 것으로 남습니다).',
].join('\n');
const base='/api/cli/security-check';
export function detailLines(detail:SecurityDetail,all=false):string[]{
 const {target,findings}=detail,scan=target.lastScan,list=findings.filter(item=>all||isOpenFinding(item)),lines=[target.name+'  '+target.root];
 if(!scan)return [...lines,'아직 점검하지 않았습니다. agentos security scan '+target.root];
 lines.push('열린 항목 '+target.openTotal+'건'+(target.openTotal?' ('+securitySeverities.filter(key=>target.counts[key]).map(key=>securitySeverityLabels[key]+' '+target.counts[key]).join(', ')+')':''));
 if(scan.changes)lines.push('지난번보다: 새로 발견 '+scan.changes.new.length+' · 다시 나타남 '+scan.changes.reopened.length+' · 고쳐짐 '+scan.changes.fixed.length);
 for(const item of list){
  lines.push('','['+securitySeverityLabels[item.severity]+'] '+item.title+'  ('+[securityKindLabels[item.kind],securityStateLabels[item.state],exposureLabel(item.locations),item.verified?'':securityUnverified].filter(Boolean).join(' · ')+')');
  if(item.ids.length)lines.push('  번호: '+item.ids.slice(0,4).join(', '));
  lines.push('  위치: '+item.locations.slice(0,5).map(place=>place.path+(place.line?':'+place.line:'')).join(', ')+(item.locations.length>5?' 외 '+(item.locations.length-5)+'곳':''),'  수정: '+item.fix);
 }
 lines.push('','확인한 파일 '+scan.covered.length+'개');
 if(scan.notCheckedTotal)lines.push('확인하지 못한 것 '+scan.notCheckedTotal+'개 (안전하다는 뜻이 아닙니다):',...scan.notChecked.map(item=>'  '+item.path+': '+item.reason),...scan.notCheckedTotal>scan.notChecked.length?['  … 외 '+(scan.notCheckedTotal-scan.notChecked.length)+'개']:[]);
 return lines;
}
export async function securityCommand(argv:readonly string[],{home,io,client:given,cwd=process.cwd(),pollMs=500}:{home:string;io:CliIo;client?:Pick<ControlClient,'call'>;cwd?:string;pollMs?:number}):Promise<number>{
 const args=[...argv],homeIndex=args.indexOf('--home');
 if(homeIndex>=0)args.splice(homeIndex,2);
 for(let index=args.length-1;index>=0;index--)if(args[index]!.startsWith('--home='))args.splice(index,1);
 const flag=(name:string)=>{const index=args.indexOf(name);if(index<0)return false;args.splice(index,1);return true;};
 const json=flag('--json'),all=flag('--all'),noOsv=flag('--no-osv'),noGithub=flag('--no-github'),help=flag('--help')||flag('-h'),[action='help',...rest]=args;
 if(help||action==='help'){io.out(usage);return 0;}
 if(!['scan','findings','list','ls','rm','scheduled'].includes(action)||rest.length>1||rest.some(item=>item.startsWith('-'))||(action==='rm'||action==='scheduled')&&!rest.length){io.err(usage);return 2;}
 const client=given??(await ControlClient.forHome(home)).client,targets=()=>client.call('GET',base,SecurityTargetList);
 // The weekly check's automation calls this with a target's id: one line for its history. Control sends the notice.
 if(action==='scheduled'){
  let scan=await client.call('POST',base+'/targets/'+encodeURIComponent(rest[0]!)+'/scheduled',SecurityScan,{});
  while(scan.state==='running'){await delay(pollMs);scan=await client.call('GET',base+'/scans/'+scan.id,SecurityScan);}
  if(scan.state==='failed'){io.err('점검하지 못했습니다: '+(scan.error??'알 수 없는 오류'));return 1;}
  io.out('새로 발견 '+(scan.changes?.new.length??0)+' · 다시 나타남 '+(scan.changes?.reopened.length??0)+' · 고쳐짐 '+(scan.changes?.fixed.length??0)+(scan.notCheckedTotal?' · 확인하지 못한 것 '+scan.notCheckedTotal+'개':''));return 0;
 }
 if(action==='list'||action==='ls'){
  const list=await targets();
  io.out(json?JSON.stringify(list,null,2):list.items.length?list.items.map(item=>[item.name,item.root,'열린 항목 '+item.openTotal,item.lastScan?.finishedAt?'점검 '+item.lastScan.finishedAt.slice(0,16).replace('T',' '):'점검 전'].join('  ')).join('\n'):'점검 대상이 없습니다. agentos security scan 폴더');
  return 0;
 }
 const path=resolve(cwd,rest[0]??'.'),find=async()=>(await targets()).items.find(item=>item.id===rest[0]||item.root===path||item.name===rest[0]);
 const show=async(id:string)=>{
  const detail=await client.call('GET',base+'/targets/'+id,SecurityDetail);
  io.out(json?JSON.stringify(detail,null,2):detailLines(detail,all).join('\n'));
  return detail;
 };
 if(action==='scan'){
  // Adding answers with the target that has this (real) folder already, so a second scan is not a second target.
  let target=await find()??await client.call('POST',base+'/targets',SecurityTarget,{path,...noOsv?{osv:false}:{},...noGithub?{github:false}:{}});
  if(noOsv&&target.options.osv||noGithub&&target.options.github)target=await client.call('PATCH',base+'/targets/'+target.id,SecurityTarget,{...noOsv?{osv:false}:{},...noGithub?{github:false}:{}});
  if(!json){io.out('점검 중: '+target.root);if(target.options.osv)io.out('패키지 이름과 버전을 osv.dev에서 확인합니다.');}
  let scan=await client.call('POST',base+'/targets/'+target.id+'/scan',SecurityScan,{});
  while(scan.state==='running'){await delay(pollMs);scan=await client.call('GET',base+'/scans/'+scan.id,SecurityScan);}
  if(scan.state==='failed'){io.err('점검하지 못했습니다: '+(scan.error??'알 수 없는 오류'));return 1;}
  const {target:done}=await show(target.id);
  return done.counts.critical+done.counts.high?3:0;
 }
 const target=await find();
 if(!target){io.err('점검 대상이 아닙니다: '+path+'\nagentos security scan 으로 먼저 점검하세요.');return 1;}
 if(action==='rm'){await client.call('DELETE',base+'/targets/'+target.id,SecurityTarget.partial().loose());io.out('지웠습니다: '+target.root+' (폴더는 그대로입니다)');return 0;}
 await show(target.id);return 0;
}
