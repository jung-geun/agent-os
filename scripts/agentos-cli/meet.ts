import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {parseArgs} from 'node:util';
import {z} from 'zod';
import {meetLink,MeetDraft} from '@agent-os/contracts/meet-calendar';
import {ControlClient} from './client.ts';

const usage='agentos meet list | new --title <제목> --start <ISO 시간> --end <ISO 시간> | open <번호 또는 Meet 링크>';
const View=z.object({connection:z.object({account:z.string().nullable(),issue:z.string().nullable(),command:z.string().optional(),accounts:z.array(z.string()).optional()}),items:z.array(z.object({id:z.string(),title:z.string(),start:z.string(),end:z.string(),link:z.string()})),more:z.boolean()});
const issues:Record<string,string>={no_gog:'gog가 없습니다.',signed_out:'gog에 로그인하세요.',no_calendar:'Google 캘린더 권한이 없습니다.',choose_account:'도구·스킬에서 캘린더를 사용할 Google 계정 하나를 연결하세요.',read_only:'읽기 전용입니다. 도구·스킬에서 Google Workspace (gog) 쓰기를 허용하세요.',unavailable:'Google 연결을 확인하세요.'};
const openUrl=async(url:string)=>{await promisify(execFile)(process.platform==='darwin'?'/usr/bin/open':'xdg-open',[url]);};
export async function meetCommand(argv:readonly string[],{home,io,connect=ControlClient.forHome,open=openUrl}:{home:string;io:{out:(text:string)=>unknown;err:(text:string)=>unknown};connect?:typeof ControlClient.forHome;open?:(url:string)=>Promise<void>}):Promise<number>{
 const {positionals,values}=parseArgs({args:[...argv],allowPositionals:true,options:{home:{type:'string'},title:{type:'string'},start:{type:'string'},end:{type:'string'},help:{type:'boolean',short:'h'}}});
 const [action='list',target,...extra]=positionals;
 if(values.help||action==='help'){io.out(usage);return 0;}
 if(extra.length||action!=='open'&&target||!['list','new','open'].includes(action)){io.err(usage);return 2;}
 if(action==='open'&&target){const direct=meetLink(target);if(direct){await open(direct);return 0;}if(!/^\d+$/.test(target)){io.err('올바른 Meet 링크나 일정 번호를 입력하세요.');return 2;}}
 const api='/api/cli/meet/calendar',{client}=await connect(home);
 const list=()=>client.call('GET',api,View);
 if(action==='list'){
  const {items,connection,more}=await list();
  io.out(['계정: '+(connection.account??'연결 안 됨'),...connection.issue?[issues[connection.issue]??'연결을 확인하세요.']:[],...connection.accounts??[],...connection.command?[connection.command]:[],...items.map((item,index)=>`${index+1}. ${item.start} – ${item.end}  ${item.title.replace(/[\x00-\x1f\x7f]/g,' ')}  ${meetLink(item.link)??''}`),...!items.length?['표시할 Meet 일정이 없습니다.']:[],...more?['일부 일정만 표시했습니다.']:[]].join('\n'));return 0;
 }
 if(action==='new'){
  const result=MeetDraft.safeParse({title:values.title,start:values.start,end:values.end});
  if(!result.success){io.err(usage);return 2;}
  const view=await list();
  if(view.connection.issue){io.err([view.connection.account,issues[view.connection.issue],view.connection.command].filter(Boolean).join(' · '));return 1;}
  const pending=await client.call('POST',api,z.object({id:z.uuid()}),result.data);
  io.out('일정 생성 승인 요청: '+pending.id+'\n웹 콘솔 알림에서 소유자가 승인하면 일정을 만듭니다.');return 0;
 }
 const view=await list(),link=meetLink(view.items[Number(target)-1]?.link);
 if(!link){io.err('열 수 있는 Meet 일정이 없습니다. agentos meet list로 번호를 확인하세요.');return 1;}
 await open(link);return 0;
}
