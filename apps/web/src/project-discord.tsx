import {useId,useState} from 'react';
import {useQuery,useQueryClient} from '@tanstack/react-query';
import {ProjectDiscordView,type ProjectDiscordChoice,type ProjectSummary} from '@agent-os/contracts/projects';
import {api} from './api.ts';
import {errorText} from './format.ts';

/*
 * Which Discord channel is the project's main conversation (docs/orchestrators.md §14): the owner picks one existing channel, sees what
 * changes before connecting, and may open a task conversation of the web as a thread of it. Channels are never created here.
 */
const place=(item:ProjectDiscordChoice)=>(item.guildName??item.guildId)+(item.category?' / '+item.category:'');
const label=(item:ProjectDiscordChoice)=>'#'+item.name+(item.projectName?' — 프로젝트 "'+item.projectName+'"에서 사용 중':!item.usable?' — Discord 설정에서 허용 필요':item.requireMention?' — 멘션 필요':'');

export function ProjectDiscordPanel({item,onNotice,onError}:{item:ProjectSummary;onNotice:(text:string)=>void;onError:(text:string)=>void}){
 const cache=useQueryClient(),id=useId(),[open,setOpen]=useState(false),[busy,setBusy]=useState(false),[channel,setChannel]=useState(''),[thread,setThread]=useState('');
 const path='/api/projects/'+item.id+'/discord',key=['projects',item.id,'discord'];
 const view=useQuery({queryKey:key,enabled:open,retry:false,queryFn:async()=>ProjectDiscordView.parse(await api(path))});
 const run=async(work:()=>Promise<string>)=>{
  setBusy(true);
  try{onNotice(await work());setChannel('');setThread('');await Promise.all([cache.invalidateQueries({queryKey:['projects'],exact:true}),cache.invalidateQueries({queryKey:key})]);}
  catch(error){onError(errorText(error));}finally{setBusy(false);}
 };
 const connect=(value:string)=>run(async()=>(await api<{message:string}>(path,{channel:value})).message);
 const groups=new Map<string,ProjectDiscordChoice[]>();
 for(const choice of view.data?.channels??[])groups.set(place(choice),[...groups.get(place(choice))??[],choice]);
 const link=item.discord,waiting=view.data?.conversations.filter(entry=>!entry.threadId)??[];
 return <details className="projects-discord" onToggle={event=>setOpen(event.currentTarget.open)}>
  <summary>Discord 본 대화 채널 {link?.mainChannel?'바꾸기':'고르기'}</summary>
  <p className="muted">고른 채널 하나가 이 프로젝트의 본 대화가 됩니다. 그 채널의 메시지는 오케스트레이터에게 가고 답·진행·질문·작업 완료 보고가 그 채널로 옵니다. 채널의 스레드는 작업 대화가 됩니다. 채널을 볼 수 있는 사람은 본 대화의 답도 봅니다. 누가 말할 수 있는지는 기존 Discord 허용 설정과 프로젝트 접근 범위를 그대로 따르며, 채널을 만들거나 지우지 않습니다.</p>
  {link?.categoryId&&<p role="note">이전 카테고리 연결을 쓰고 있습니다. 채널을 고르기 전까지는 지금처럼 메시지만 받고 본 대화의 보고는 올리지 않습니다. 채널을 고르면 카테고리 연결이 끝나고 다른 채널은 각자의 대화로 돌아가며, 기록은 모두 남습니다.</p>}
  {link?.legacyChannelId&&<p role="note">이전 방식으로 연결한 채널입니다. 지금처럼 계속 쓸 수 있고, 새 방식으로 바꾸려면 연결을 해제한 뒤 다시 고르세요.</p>}
  {view.error?<p role="alert" className="error">{errorText(view.error)}</p>:!view.data?<p role="status">채널을 불러오는 중…</p>:<>
   {view.data.problem&&<p role="alert" className="error">{view.data.problem}</p>}
   <div className="projects-actions">
    <label htmlFor={id}>본 대화 채널<select id={id} value={channel} disabled={busy||!view.data.channels.length} onChange={event=>setChannel(event.target.value)}>
     <option value="">{view.data.channels.length?'채널 선택':'고를 수 있는 채널 없음'}</option>
     {[...groups].map(([name,items])=><optgroup key={name} label={name}>{items.map(choice=><option key={choice.id} value={choice.id} disabled={!choice.usable||!!choice.projectName||choice.id===link?.mainChannel?.id}>{label(choice)}</option>)}</optgroup>)}
    </select></label>
    <button type="button" disabled={busy||!channel} onClick={()=>void connect(channel)}>본 대화로 연결</button>
    {link&&<button type="button" className="danger" disabled={busy} onClick={()=>void connect('none')}>연결 해제</button>}
   </div>
   {link?.mainChannel&&waiting.length>0&&<div className="projects-actions">
    <label htmlFor={id+'thread'}>작업 대화<select id={id+'thread'} value={thread} disabled={busy} onChange={event=>setThread(event.target.value)}>
     <option value="">대화 선택</option>{waiting.map(entry=><option key={entry.id} value={entry.id}>{entry.title}</option>)}
    </select></label>
    <button type="button" disabled={busy||!thread} onClick={()=>void run(async()=>{await api(path+'/thread',{sessionId:thread});return '작업 대화를 본 대화 채널의 스레드로 열었습니다. 이후 메시지와 답이 양쪽에 보입니다.';})}>Discord 스레드로 열기</button>
   </div>}
  </>}
 </details>;
}
