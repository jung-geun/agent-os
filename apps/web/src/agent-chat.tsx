import {ProjectSessionOpened,ProjectSidebar} from '@agent-os/contracts/workspace-projects';
import {MoveProjectDialog,NewProjectDialog,ProjectSection,RemoteProjectDialog,moveChatProject,type ChatProject} from './agent-chat-projects.tsx';
import {refreshCommand,refreshConversation} from './composer-refresh.ts';
import {useCallback,useEffect,useLayoutEffect,useId,useMemo,useRef,useState,type CSSProperties,type Dispatch,type FormEvent,type KeyboardEvent,type ReactNode,type SetStateAction} from 'react';
import {keepPreviousData,useQuery,useQueryClient} from '@tanstack/react-query';
import {Navigate,useLocation} from 'react-router';
import {z} from 'zod';
import {nativeAttachmentLimits,NativeExecutionHosts,NativeSession,NativeSessionSummary,NativeSideAnswer,NativeStatus,nativeCommands,parseNativeCommand,type NativeUsages,type NativeCommandName} from '@agent-os/contracts/native-agent';
import {api,ApiError} from './api.ts';
import {completionItems,typedCommand,type CustomCommandList} from './agent-chat-commands.ts';
import {useWebDesktop,useWebWindow} from './web-desktop-context.tsx';
import {ErrorNotice} from './agent-ui.tsx';
import {messageOf} from './agent-chat-settings.tsx';
import {useNativeSession,type OlderHistory} from './agent-chat-session.ts';
import {AgentMessage,Markdown,OwnerMessage,roleNames,TodoDock,type LiveAnswers} from './agent-chat-message.tsx';
import {collectSources,composerRoute,threadState,isLiveState,originLabel,pendingQuestion,plainText,relativeTime,runStopped,runTodos,sideTag,sourceCount,turnPage,visibleTurns} from './agent-chat-model.ts';
import {OpenQuestionsContext,QuestionsChip,useQuestionCount,useQuestionSessions} from './agent-chat-questions.tsx';
import {useSessionGit} from './agent-chat-changes.tsx';
import type {WorkTarget} from './agent-chat-work.tsx';
import {liveTokens,QuietWakeGroup,WakeNotice} from './agent-chat-work.tsx';
import {useSideWidth} from './agent-chat-side-width.tsx';
import {ChatSidePanel,SettingsLink,sideViews,type SideView} from './agent-chat-panel.tsx';
import {subAgentTitle,subAgentViews,subsessionLive,taskSummary,visibleSubsessions} from './agent-chat-tasks.ts';
import {buildRunTree,contextUsage,foldQuietWakes,isBusy,sessionTitle,type ConsoleEvent,type RunView} from './task-console-model.ts';
import {ComposerControls} from './agent-chat-status.tsx';
import {HarnessPicker,useHarness,type HarnessState} from './agent-chat-harness.tsx';
import {Recommendations,StartHead,withRecommendation} from './agent-chat-start.tsx';
import {StartPicker} from './agent-chat-start-picker.tsx';
import {cliConfirmCode,type ChatHarnessChoice} from '@agent-os/contracts/chat-start';
import {rowBackground,useSessionBackground,type BackgroundView} from './agent-chat-background.tsx';
import {activityEvents,activityKey,NowChip,useSessionActivity,type SessionFacts} from './agent-chat-now.tsx';
import {useRunUsage} from './agent-chat-run-status.tsx';
import {modelLabel} from '@agent-os/contracts/native-run-status';
import {ChatHeader} from './agent-chat-header.tsx';
import {ChatUsages} from './agent-chat-first.tsx';
import {AttachmentTray,useAttachments,useDropZone} from './agent-chat-attachments.tsx';
import {RecordingBar,useRecorder} from './agent-chat-voice.tsx';
import {useMainVoice,useVoiceCall,VoiceCallBar,VoiceCallButton,VoiceCallDetails,type VoiceCall} from './voice-call.tsx';
import {ComposerPlusMenu} from './composer-plus-menu.tsx';
import {NextInputSuggestions} from './next-input-suggestions.tsx';
import {modeEvents,PermissionModeChip} from './permission-mode-chip.tsx';
import {ResumeControl} from './agent-chat-resume.tsx';
import {resumableRunId} from './agent-chat-resume-model.ts';
import {MessageBranchMenu,RewoundFold,useBranchTree,type BranchActions} from './agent-chat-branch.tsx';
import {branchKey,foldRewound} from './agent-chat-branch-model.ts';
import {subscribeChatSessionRequests} from './agent-chat-open.ts';
import {modeLabel,QueueStrip,queueEvents,useQueue} from './agent-chat-queue.tsx';
import {GoalStrip} from './agent-chat-goal.tsx';
import {NeonPlanStrip,requestNeonPlan,useNeon} from './neon-plan.tsx';
import {parseNeonCommand} from '@agent-os/contracts/neon-plan';
import type {NativeQueueMode} from '@agent-os/contracts/native-agent';
import {AgentDashboard} from './agent-dashboard.tsx';
import {ImportDialog,SessionMenu,showSessionPanel} from './agent-chat-session-menu.tsx';
import {FoldChevron,SubAgentsIcon} from './agent-chat-sidebar-icons.tsx';
import {RepoSection} from './agent-chat-repos.tsx';
import {useAgentNotifications} from './notification-agent-hook.ts';
import './agent-screen-monitor.css';
import './agent-chat.css';

const SessionList=z.object({items:z.array(NativeSessionSummary),sidebar:ProjectSidebar.optional()});
const composerMaxHeight=200;
/**
 * The side panel's view in a wide window (one of `sideViews`, or "closed"), remembered per session. With nothing stored it shows 변경 사항. The old
 * "open" of the single-column panel or the retired "settings" view (settings moved to the 설정 app), opens 세션 정보. A narrow window (under `overlayBelow`, the l step of docs/ui-tokens.md) opens it over the conversation, only on request.
 */
const sideKey='agentos.chat.side',overlayBelow=1000;
/** The repository or worktree the side panel's 저장소 view shows (its id in the list), remembered per browser. */
const repoKey='agentos.chat.repo';
const readRepo=():string|null=>{try{const value=localStorage.getItem(repoKey);return value&&/^[0-9a-f]{16}$/.test(value)?value:null;}catch{return null;}};
const readView=(id:string|null,fallback:SideView|null='changes'):SideView|null=>{
 try{const value=localStorage.getItem(id?sideKey+'.'+id:sideKey);if(value===null)return fallback;return value==='closed'?null:sideViews.includes(value as SideView)?value as SideView:'session';}
 catch{return fallback;}
};

export function AgentChatPage(){
 const desktop=useWebDesktop(),frame=useWebWindow(),setTitle=frame?.setTitle,agent=desktop?.agent??false;
 const me=useQuery({queryKey:['me'],queryFn:()=>api<{id:string}>('/api/me'),enabled:!agent});
 useEffect(()=>setTitle?.('에이전트 채팅'),[setTitle]);
 if(!agent&&me.error instanceof ApiError&&me.error.status===401)return <Navigate to="/sign-in" replace/>;
 return <div className="agent-chat-frame">{agent?<p role="status" className="chat-muted chat-notice">에이전트 채팅은 소유자 화면에서만 사용합니다.</p>:<AgentChat/>}</div>;
}

function useNow(intervalMs:number){
 const [now,setNow]=useState(()=>Date.now());
 useEffect(()=>{const timer=setInterval(()=>setNow(Date.now()),intervalMs);return ()=>clearInterval(timer);},[intervalMs]);
 return now;
}
function flatten(views:readonly RunView[]):RunView[]{return views.flatMap(view=>[view,...flatten(view.children)]);}

/**
 * Sends a message to a session, creating the session first for a new conversation. A 4xx answer proves the message was not
 * accepted; anything else may have reached the agent, so sending the same text again reuses its request key.
 */
function useSender(sessionId:string|null,onSent:(sessionId:string)=>void,executionHost?:string){
 const [sending,setSending]=useState(false),[error,setError]=useState(''),[uncertain,setUncertain]=useState(false),[notice,setNotice]=useState('');
 const attempt=useRef<{message:string;key:string;sessionId:string|null;ids:readonly string[];to:string;host?:string}|null>(null);
 // The conversation made for a first message that was then refused (a confirmation, a limit): the next try goes into it, not into another empty one.
 const made=useRef<{id:string;host?:string}|null>(null);
 /** What the permission mode wants confirmed before a CLI agent starts (chat-start.ts). */
 const [confirm,setConfirm]=useState('');
 // A different session is a different request: a retry key never carries over.
 useEffect(()=>{attempt.current=null;made.current=null;setError('');setUncertain(false);setNotice('');setConfirm('');},[sessionId]);
 /** `mode`: how a message sent while a run works is delivered, when not the owner's default (Alt+Enter, the send menu). */
 const send=async(message:string,ids:readonly string[]=[],mode?:NativeQueueMode,/** The CLI agent this message is a task for, instead of the conversation's own agent. */cli?:ChatHarnessChoice&{approved?:boolean}):Promise<boolean>=>{
  const to=cli?cli.harness+' '+(cli.model??''):'';
  const same=attempt.current?.message===message&&attempt.current.to===to&&attempt.current.host===executionHost&&attempt.current.ids.length===ids.length&&attempt.current.ids.every((id,index)=>id===ids[index]);
  const next=same?attempt.current!:{message,key:crypto.randomUUID(),sessionId:sessionId??(made.current?.host===executionHost?made.current?.id??null:null),ids,to,host:executionHost};
  attempt.current=next;setSending(true);setError('');setUncertain(false);setNotice('');setConfirm('');
  try{
   if(!next.sessionId)next.sessionId=NativeSession.parse(await api('/api/native-agent/sessions',{title:sessionTitle(message||'첨부'),...executionHost?{executionHost}:{}})).id;
   if(!sessionId)made.current={id:next.sessionId,host:executionHost};
   if(cli){
    await api('/api/chat-start/sessions/'+encodeURIComponent(next.sessionId)+'/tasks',{message,idempotencyKey:next.key,attachmentIds:next.ids,...cli});
    attempt.current=null;onSent(next.sessionId);
    return true;
   }
   // Pictures and files were uploaded when they were added; the message carries their ids, so a retry sends the same ones.
   const accepted=await api<{merged?:boolean;followUp?:boolean;state?:string}|null>('/api/native-agent/sessions/'+encodeURIComponent(next.sessionId)+'/messages',{message,idempotencyKey:next.key,...next.ids.length?{attachmentIds:next.ids}:{},...mode?{queueMode:mode}:{}});
   if(message.trim())window.dispatchEvent(new CustomEvent('agentos:main-typed',{detail:{id:next.sessionId,text:message,key:next.key}}));
   // The conversation's queue was full: the message was appended to the newest one still waiting (NativeAccepted.merged).
   if(accepted?.merged)setNotice('대기열이 가득 차서 앞서 대기 중인 메시지에 합쳤습니다. 그 메시지와 함께 한 번에 처리합니다.');
   // "끝난 뒤 보내기": it waits above the composer, where it can still be edited or cancelled.
   else if(accepted?.followUp&&accepted.state==='queued')setNotice('지금 작업이 끝나면 보냅니다. 입력창 위 대기 목록에서 고치거나 취소할 수 있습니다.');
   attempt.current=null;onSent(next.sessionId);
   return true;
  }catch(reason){
   if(reason instanceof ApiError&&reason.code===cliConfirmCode){attempt.current=null;setConfirm(reason.message);}
   else if(reason instanceof ApiError&&reason.status>=400&&reason.status<500){attempt.current=null;setError(reason.message);}
   else{setUncertain(true);setError(messageOf(reason));}
   return false;
  }finally{setSending(false);}
 };
 return {send,sending,error,uncertain,notice,confirm,dismissConfirm:()=>setConfirm('')};
}
type Sender=ReturnType<typeof useSender>;

/**
 * The side panel shows one view at a time. In a wide window it is a column beside the conversation showing the view the owner
 * last picked, or closed (remembered per browser); in a narrow one (under `overlayBelow`) it covers the conversation and opens only when asked.
 */
function useSidePanel(id:string|null){
 const root=useRef<HTMLDivElement>(null),opener=useRef<HTMLElement|null>(null);
 const first=useRef(id);first.current??=id;
 const [legacy]=useState(()=>readView(null)),restored=()=>id===null?null:readView(id,id===first.current?legacy:'changes');
 const [selection,setSelection]=useState(()=>({id,value:restored()})),[overlay,setOverlay]=useState<SideView|null>(null),[narrow,setNarrow]=useState(false),[focusRequest,setFocusRequest]=useState(0);
 useLayoutEffect(()=>{
  const el=root.current;
  if(!el)return;
  const measure=()=>setNarrow(el.getBoundingClientRect().width<overlayBelow);
  measure();
  const observer=new ResizeObserver(measure);observer.observe(el);
  return ()=>observer.disconnect();
 },[]);
 const remember=(value:SideView|null,target=id)=>{setSelection({id:target,value});try{if(target)localStorage.setItem(sideKey+'.'+target,value??'closed');localStorage.setItem(sideKey,value??'closed');}catch{/* private mode: kept for this view */}};
 const view=narrow?overlay:selection.id===id?selection.value:restored();
 /** Opens a view. A button press is the owner's choice and is remembered; an automatic opening (`auto`) is not, and never covers a narrow window or replaces an open view. */
 const show=(next:SideView,auto=false,target=id)=>{
  if(auto&&(narrow||view))return;
  if(auto){setSelection({id:target,value:next});return;}
  remember(next,target);
  if(narrow){
   // The overlay takes the keyboard; closing it gives the keyboard back to whatever opened it.
   const active=document.activeElement;
   if(!overlay&&active instanceof HTMLElement&&!active.closest('#chat-side-panel'))opener.current=active;
   setOverlay(next);setFocusRequest(value=>value+1);
  }
 };
 const close=()=>{
  if(narrow){setOverlay(null);opener.current?.focus();opener.current=null;}
  else remember(null);
 };
 return {root,view,narrow,focusRequest,show,close,
  /** A header button: opens its view, or closes the panel when that view is already shown. */
  toggle:(next:SideView)=>{if(view===next)close();else show(next);},
  /** Leaves a narrow window's overlay when the conversation changes; a wide window keeps its column. */
  dismiss:()=>setOverlay(null),
 };
}

function AgentChat(){
 const cache=useQueryClient(),now=useNow(15_000);
 const sessions=useQuery({
  queryKey:['native-agent','sessions'],queryFn:async()=>SessionList.parse(await api('/api/native-agent/sessions?background=1&projects=1')),retry:false,refetchOnWindowFocus:false,
  // Other windows and channels (a Discord message starts a thread here) change the list without this window knowing; working threads change faster.
  refetchInterval:query=>query.state.data?.items.some(item=>isLiveState(item.lastState)||item.background)?3000:8000,
 });
 // The archive (보관함) is its own list, read only while it is shown.
 const [archiveView,setArchiveView]=useState(false),[importing,setImporting]=useState(false);
 const archived=useQuery({
  queryKey:['native-agent','sessions','archive'],queryFn:async()=>SessionList.parse(await api('/api/native-agent/sessions?archived=only&background=1')),enabled:archiveView,retry:false,refetchOnWindowFocus:false,
 });
 // undefined: before the list has loaded, the newest main session is shown; null: a new session that exists once its first message is sent.
 const [notice,setNotice]=useState(''),[picked,setPicked]=useState<string|null|undefined>(undefined),[sourceRun,setSourceRun]=useState<string|null>(null),[listOpen,setListOpen]=useState(false),[draft,setDraft]=useState(''),[actionError,setActionError]=useState(''),[dashboard,setDashboard]=useState(false);
 const sidebar=sessions.data?.sidebar,[startingProject,setStartingProject]=useState<string|null>(null),projectKeys=useRef(new Map<string,string>()),startLock=useRef(false),selectionVersion=useRef(0);
 const [projectStartError,setProjectStartError]=useState<{projectId:string;message:string}|null>(null);
 const [openedProject,setOpenedProject]=useState<{sessionId:string;project:ChatProject}|null>(null),[startGit,setStartGit]=useState(false);
 const mainCall=useMainVoice(),location=useLocation();
 // The standalone chat must keep a call alive while its composer remounts for the main conversation.
 const localCall=useVoiceCall({onSession:id=>{setAdopted(id);setPicked(id);setDashboard(false);setArchiveView(false);void refreshConversation(cache,id,'send');}});
 const requested=new URLSearchParams(location.search).get('session');
 const newest=requested??sessions.data?.items.find(item=>item.parentSessionId===null)?.id;
 useEffect(()=>{if(requested)setPicked(requested);},[requested]);
 useEffect(()=>{if(mainCall?.mainId&&mainCall.active){setPicked(mainCall.mainId);void refreshConversation(cache,mainCall.mainId,'send');}},[mainCall?.mainId,mainCall?.active,cache]);
 // The newest conversation is opened once and then kept: a thread that arrives later (a Discord message, another window) joins the list without taking the reader away.
 useEffect(()=>{if(picked===undefined&&newest!==undefined)setPicked(newest);},[picked,newest]);
 // A sub-session a child agent just started is never followed on its own: the reader stays in the conversation they are in.
 const items=sessions.data?.items??[],sessionId=picked===undefined?items.find(item=>item.parentSessionId===null)?.id??null:picked,current=items.find(item=>item.id===sessionId);
 // Whether the agent can take a message depends on the model this conversation uses, so the status is read for it.
 const windowActive=useWebWindow()?.active!==false;
 const sideWidth=useSideWidth(),side=useSidePanel(sessionId),showSide=useRef(side.show);showSide.current=side.show;
 const status=useQuery({queryKey:['native-agent','status',sessionId],queryFn:async()=>NativeStatus.parse(await api('/api/native-agent'+(sessionId?'?sessionId='+encodeURIComponent(sessionId):''))),retry:false,refetchOnWindowFocus:true,refetchInterval:query=>query.state.data?.maintenance?3000:15_000,placeholderData:keepPreviousData});
 const onEvent=useCallback((event:ConsoleEvent)=>{
  // The agent opening the browser shows it beside a wide conversation when the panel is closed (never over a narrow one).
  if(event.type==='tool.start'&&event.payload.name==='browser')showSide.current('browser',true);
  if(event.type==='run.queued'||event.type==='run.finished'||event.type==='session.titled')void cache.invalidateQueries({queryKey:['native-agent','sessions']});
  // A question asked, answered or closed (here, in a channel, by the agent): the queue is read again.
  if(event.type==='run.finished'||event.type==='run.worktree')void cache.invalidateQueries({queryKey:['native-agent','session-git',event.sessionId]});
  if(event.type==='run.question')void cache.invalidateQueries({queryKey:['native-agent','questions']});
  if(activityEvents.has(event.type))void cache.invalidateQueries({queryKey:activityKey(event.sessionId)});
  // The waiting messages changed (sent, started, ended, steered in, edited or reordered elsewhere): the queue above the composer is read again.
  if(queueEvents.has(event.type))void cache.invalidateQueries({queryKey:['native-agent','queue',event.sessionId]});
  // The permission mode may have changed with that run: `/mode` or `/preset` typed here or in a channel, a plan approved (exit_plan_mode),
  // full access switched on or expired. The chip under the composer reads it again (before, it kept "자동" after `/mode full`).
  if(modeEvents.has(event.type))void cache.invalidateQueries({queryKey:['native-agent','permission-mode',event.sessionId]});
 },[cache]);
 const {history,session:loaded,live,error:loadError,reconnect,older,load:reload}=useNativeSession(sessionId,onEvent);
 // The sidebar entry when listed; otherwise the session from its snapshot (a sub-session opened before the list refreshed, or one whose main session is not listed).
 const parentSessionId=current?.parentSessionId??loaded?.parentSessionId??null;
 const roots=useMemo(()=>history?buildRunTree(history).sort((a,b)=>Date.parse(a.run.createdAt)-Date.parse(b.run.createdAt)):[],[history]),busy=isBusy(history);
 const git=useSessionGit(sessionId),changeCount=git.data?.snapshot?.files??git.data?.diff?.files.length??0;
 const parent=parentSessionId?items.find(item=>item.id===parentSessionId):undefined;
 // A sub-session records a child agent; only its main session takes instructions. Until a picked session is known, neither the composer nor the notice shows.
 // A conversation this window just made is known before the list and its snapshot arrive: the composer and its focus stay.
 const [adopted,setAdopted]=useState<string|null>(null);
 const known=sessionId===null||sessionId===adopted||current!==undefined||loaded!==null,subsession=parentSessionId!==null,title=loaded?.title??current?.title;
 const subRole=current?.parentSessionId?current.role:roots[0]?.run.role;
 // The newest run's todo list, shown in the corner of a wide window.
 const todoView=roots.at(-1),dockTodos=useMemo(()=>todoView?runTodos(todoView.timeline):null,[todoView]);
 const allSources=useMemo(()=>collectSources(roots),[roots]),sourceView=sourceRun?flatten(roots).find(view=>view.run.id===sourceRun):undefined;
 const openSources=(runId:string|null)=>{setSourceRun(runId);side.show('sources');};
 // The header's 출처 shows every source of the conversation; pressed again while it shows them, it closes the panel.
 const toggleSources=()=>{if(side.view==='sources'&&sourceRun===null)side.close();else openSources(null);};
 // Every sub-agent of this conversation, for the task panel; a sub-agent shows under its sub-session title (short, from the server).
 const tasks=useMemo(()=>subAgentViews(roots),[roots]),tally=taskSummary(tasks);
 const titles=useMemo(()=>new Map(items.map(item=>[item.id,item.title])),[items]);
 const titleOf=useCallback((view:RunView)=>subAgentTitle(titles.get(view.run.sessionId),view.run.prompt),[titles]);
 // The instructions of sub-agents seen in this window, so the sidebar can name an old sub-session whose title is a raw prompt,
 // also while another conversation is loading (kept across conversations: a sub-session's prompt never changes).
 const promptCache=useRef(new Map<string,string>());
 const prompts=useMemo(()=>{for(const view of flatten(roots))if(view.run.prompt)promptCache.current.set(view.run.sessionId,view.run.prompt);return new Map(promptCache.current);},[roots]);
 const openTasks=()=>side.show('tasks');
 // One sub-agent or background command, shown whole beside the conversation; another conversation starts without one.
 const [shownWork,setShownWork]=useState<{sessionId:string|null;target:WorkTarget}|null>(null),allRuns=useMemo(()=>flatten(roots),[roots]);
 const openWork=(target:WorkTarget)=>{setShownWork({sessionId,target});side.show('work');};
 // A row of the sidebar's 저장소 section: its changes and commits open in the side panel (over a narrow window, with the list sheet closed).
 const [repoId,setRepoId]=useState<string|null>(readRepo);
 const pickRepo=(id:string)=>{setRepoId(id);try{localStorage.setItem(repoKey,id);}catch{/* private mode: kept for this view */}setListOpen(false);side.show('repo');};
 const openQuestions=()=>side.show('questions');
 // Questions of this conversation waiting for an answer (the queue is the side panel's 질문함).
 const questionCount=useQuestionCount(sessionId,!subsession&&known);
 const harness=useHarness(sessionId),[startHost,setStartHost]=useState('local');
 const executionHosts=useQuery({queryKey:['native-agent','execution-hosts'],queryFn:async()=>NativeExecutionHosts.parse(await api('/api/native-agent/execution-hosts')),enabled:sessionId===null,retry:false});
 const executionHost=sessionId===null?startHost:(current??loaded)?.executionHost;
 const remoteStart=sessionId===null&&startHost!=='local';
 const focusComposer=()=>requestAnimationFrame(()=>document.querySelector<HTMLTextAreaElement>('textarea[aria-label="에이전트에게 보낼 지시"]')?.focus());
 const open=(id:string|null)=>{if(id===null){setStartHost('local');if(sessionId!==null)harness.reset();}selectionVersion.current++;setOpenedProject(null);setDashboard(false);setPicked(id);setSourceRun(null);side.dismiss();setListOpen(false);setNotice('');};
 // The menu bar's 에이전트 popover asks for one conversation or sub-agent (agent-chat-open.ts).
 const openRequested=useRef(open);openRequested.current=open;
 useEffect(()=>subscribeChatSessionRequests(id=>openRequested.current(id)),[]);
 // Browser notifications (off by default; only while this tab is hidden): a click opens the conversation.
 useAgentNotifications(id=>openRequested.current(id));
 // `/new` from the composer: a new empty conversation; a Discord-bound session also moves its channel to a new session (server side).
 async function startNew(title:string){
  let text='';let next:string|null=null;
  if(sessionId){
   try{
    const answer=NativeSideAnswer.parse(await api('/api/native-agent/side',{message:('/new '+title).trim(),sessionId}));
    if(answer.channelBound){text=answer.text;next=answer.sessionId??null;void cache.invalidateQueries({queryKey:['native-agent','sessions']});}
   }catch(reason){setActionError(messageOf(reason));return;}
  }
  open(next);setDraft('');setNotice(text);
 }
 async function startProject(project:ChatProject,text='',keepDraft=false){
  // Project sessions use the project's own execution environment, not the new-chat host picker.
  // Never silently discard an explicit SSH choice when switching into one.
  if(sessionId===null&&startHost!=='local'){setProjectStartError({projectId:project.id,message:'SSH 실행 위치를 선택한 상태에서는 프로젝트 대화를 시작할 수 없습니다. 먼저 이 컴퓨터를 선택하세요.'});return;}
  if(startLock.current)return;
  startLock.current=true;setStartingProject(project.id);setProjectStartError(null);
  const version=selectionVersion.current,key=projectKeys.current.get(project.id)??crypto.randomUUID();
  projectKeys.current.set(project.id,key);
  try{
   const made=ProjectSessionOpened.parse(await api(`/api/projects/${encodeURIComponent(project.id)}/sidebar/sessions`,{key}));
   projectKeys.current.delete(project.id);
   if(selectionVersion.current===version){setAdopted(made.session.sessionId);open(made.session.sessionId);setOpenedProject({sessionId:made.session.sessionId,project});if(!keepDraft)setDraft('');setNotice(text);}
   void cache.invalidateQueries({queryKey:['native-agent','sessions']});
  }catch(reason){setProjectStartError({projectId:project.id,message:messageOf(reason)});}
  finally{startLock.current=false;setStartingProject(null);}
 }
 const currentProject=openedProject?.sessionId===sessionId&&!current?openedProject.project:sidebar?.projects.find(project=>project.id===(sessionId?sidebar.groups[sessionId]:null));
 // The start screen: a new conversation, or a project's that nothing was said in yet (never its orchestrator's). While the list is read for the
 // first time nobody knows yet whether there is one to show.
 const projectStart=sessionId!==null&&!!currentProject&&!subsession&&!roots.length&&!history?.events.length&&(openedProject?.sessionId===sessionId||history!==null)&&!sidebar?.projects.some(project=>project.orchestratorSessionId===sessionId);
 const planned=useNeon(projectStart?sessionId:null).data?.card,start=sessionId===null?picked===null||!sessions.isPending:projectStart&&!planned;
 // The draft a recommendation put into the composer: the next one replaces it, but never what the owner wrote.
 const filled=useRef('');
 const openChanges=(id:string)=>{open(id);side.show('changes',false,id);};
 const openSession=(id:string)=>{open(id);void cache.invalidateQueries({queryKey:['native-agent','sessions']});};
 async function cancel(runId:string){
  setActionError('');
  try{await api('/api/native-agent/runs/'+encodeURIComponent(runId)+'/cancel',{});}
  catch(reason){setActionError(messageOf(reason));}
 }
 const blocker=status.data?.blocker??null,maintenance=status.data?.maintenance;
 const [recovering,setRecovering]=useState(false);
 const retryAdmission=async()=>{
  setRecovering(true);setActionError('');
  try{if(maintenance?.retryable)await api('/api/owner/admission/retry',{});}
  catch(error){setActionError(messageOf(error));}
  finally{await status.refetch();setRecovering(false);}
 };
 const sent=(id:string)=>{if(sessionId===null){setAdopted(id);harness.adopt(id);}setPicked(id);void refreshConversation(cache,id,'send');};
 // The composer and the question card each keep their own request key, so a retry on one never changes the other's.
 const sender=useSender(sessionId,sent,sessionId===null?startHost:undefined),answerSender=useSender(sessionId,sent);
 // `/model` alone opens the composer's model picker instead of answering with a list.
 const modelPicker=useRef<(()=>boolean)|null>(null);
 // A question answered from this window stays closed until the run its answer started arrives, so it cannot be answered twice.
 const [answered,setAnswered]=useState<string|null>(null);
 // Only the newest run of a main session can be waiting for an answer, and only while nothing else is queued after it.
 const last=roots.filter(view=>!view.run.rewoundAt).at(-1),pending=!subsession&&!busy&&blocker===null&&last?pendingQuestion(last):null,waiting=pending&&pending.stepId!==answered?pending:null;
 const answer=waiting&&last?{runId:last.run.id,send:(text:string)=>void answerSender.send(text).then(ok=>{if(ok)setAnswered(waiting.stepId);}),sending:answerSender.sending,error:answerSender.error,uncertain:answerSender.uncertain}:null;
 // Questions asked while a run goes on (ask_user, waiting in its call or with wait:false) are answered on their cards at any time; the answer goes into the working run.
 const liveSender=useSender(sessionId,sent),[liveAnswered,setLiveAnswered]=useState<ReadonlySet<string>>(()=>new Set());
 // 닫기 on a question card: closed without an answer (declined or ignored); the card turns closed when the journal says so.
 const [closingAsks,setClosingAsks]=useState<ReadonlySet<string>>(()=>new Set()),[closeErrors,setCloseErrors]=useState<ReadonlyMap<string,string>>(()=>new Map());
 const closeAsk=(askId:string)=>{
  if(!sessionId)return;
  setClosingAsks(before=>new Set([...before,askId]));setCloseErrors(before=>{const next=new Map(before);next.delete(askId);return next;});
  void api('/api/native-agent/sessions/'+encodeURIComponent(sessionId)+'/questions/close',{askIds:[askId]})
   .catch(reason=>{setCloseErrors(before=>new Map(before).set(askId,reason instanceof ApiError&&reason.status===409?'이미 답했거나 닫힌 질문입니다.':messageOf(reason)));})
   .finally(()=>{setClosingAsks(before=>{const next=new Set(before);next.delete(askId);return next;});void refreshConversation(cache,sessionId,'question');});
 };
 const liveAnswers:LiveAnswers|undefined=subsession?undefined:{send:(stepId,text)=>void liveSender.send(text).then(ok=>{if(ok)setLiveAnswered(before=>new Set([...before,stepId]));}),answered:liveAnswered,sending:liveSender.sending,error:liveSender.error,uncertain:liveSender.uncertain,close:closeAsk,closing:closingAsks,closeErrors};
 // Work this conversation started that still runs; it counts as "background" once the newest run of its own is over.
 const background=useSessionBackground(sessionId,current),idle=last?!isLiveState(last.run.state):!busy,work=idle&&!isLiveState(current?.lastState??null)?background:null;
 // Background jobs of this conversation's runs, newest first, for the task panel.
 const jobs=useMemo(()=>roots.flatMap(view=>view.jobs??[]).reverse().slice(0,30),[roots]);
 // Turns, tokens and a stand-in model of the newest run, shown in the composer's bottom row beside the context ring.
 const runUsage=useRunUsage(history,busy);
 // The permission mode chip, between the model and the context ring.
 const modeSlot:ReactNode=<PermissionModeChip sessionId={sessionId}/>;
 // Conversation branches (agent-chat-branch.tsx): fork, rewind and edit-and-resend under the owner's messages, "< 1/2 >", folded rewinds.
 const tree=useBranchTree(sessionId,!subsession&&known,branchKey(roots));
 const branch:BranchActions|null=sessionId&&!subsession?{sessionId,busy,tree:tree.data,
  changed:()=>{void reload(sessionId).catch(()=>undefined);void refreshConversation(cache,sessionId,'branch');},
  forked:id=>{openSession(id);setNotice('분기한 새 대화를 열었습니다. 원래 대화는 그대로입니다.');},draft:setDraft}:null;
 // What runs and waits now and what the conversation is set to, for 진행 상황. A run at work says what it really uses.
 const activity=useSessionActivity(sessionId,side.view==='now'||side.view==='work'),attempt=last&&isLiveState(last.run.state)?last.attempt:undefined;
 const facts:SessionFacts={model:attempt?.model??(current??loaded)?.model??status.data?.config.model??null,effort:attempt?.effort??(status.data?status.data.config.effort==='auto'?'자동':status.data.config.effort:null),
  project:currentProject?{id:currentProject.id,name:currentProject.name}:null,host:executionHost&&executionHost!=='local'?executionHost:null,usage:contextUsage(history),runTokens:last?liveTokens(last):0};
 // The composer's row keeps at its left end the questions waiting for an answer and, beside them, the way to 진행 상황.
 const subsSlot:ReactNode=<><QuestionsChip count={questionCount} open={side.view==='questions'} onOpen={openQuestions}/>{sessionId&&!subsession&&<NowChip items={activity.data?.items??[]} work={work} open={side.view==='now'} onOpen={()=>side.toggle('now')}/>}</>;
 return <OpenQuestionsContext.Provider value={subsession?null:openQuestions}><div className="agent-chat" ref={side.root} data-side={!dashboard&&side.view?'open':'closed'} data-narrow={side.narrow||undefined} data-list={listOpen?'open':'closed'} style={sideWidth.width?{'--chat-side-choice':sideWidth.width+'px'} as CSSProperties:undefined}>
  <SessionSidebar items={archiveView?archived.data?.items??[]:items} archiveView={archiveView} onArchiveView={()=>setArchiveView(value=>!value)} onImport={()=>setImporting(true)} onChanged={()=>{void cache.invalidateQueries({queryKey:['native-agent','sessions']});}} onDeleted={id=>{if(id===sessionId)open(null);void refreshConversation(cache,id,'send');void cache.invalidateQueries({queryKey:['native-agent','dashboard']});}} prompts={prompts} loading={archiveView?archived.isPending:sessions.isPending} selectedId={sessionId} nowMs={now} status={status.data} onPick={open} dashboard={dashboard} onDashboard={()=>{setDashboard(value=>!value);setListOpen(false);}} onClose={()=>setListOpen(false)}
   sidebar={archiveView?undefined:sidebar} onStartProject={(project,text)=>void startProject(project,text)} startingProject={startingProject} projectStartError={projectStartError}
   onNewProject={text=>{setNotice(text);void cache.invalidateQueries({queryKey:['projects']});}} repoId={side.view==='repo'?repoId:null} onPickRepo={pickRepo} onOpenSession={openSession}/>
  {importing&&<ImportDialog onClose={()=>setImporting(false)} onImported={id=>{setImporting(false);setArchiveView(false);if(id)openSession(id);}}/>}
  {startGit&&<RemoteProjectDialog onClose={()=>setStartGit(false)} onOpen={(project,text)=>{setStartGit(false);void cache.invalidateQueries({queryKey:['native-agent','sessions']});void startProject(project,text,true);}}/>}
  {dashboard&&<section className="chat-main" aria-label="대시보드"><AgentDashboard onOpen={open} onClose={()=>setDashboard(false)}/></section>}
  <section className="chat-main" aria-label="에이전트 대화" hidden={dashboard||undefined}>
   <ChatHeader title={title?(subsession&&subRole&&subRole!=='main'?roleNames[subRole]+' · '+subAgentTitle(title,roots[0]?.run.prompt):title):sessionId?'세션':'새 세션'} state={current?.lastState} background={work?.counts??null} channel={(current??loaded)?.channel==='discord'?{origin:(current??loaded)?.origin}:null}
    crumb={parentSessionId?{title:parent?.title??'상위 세션',open:()=>open(parentSessionId)}:null} sessionId={sessionId} subsession={subsession} live={live} reconnect={reconnect}
    sideView={side.view} changes={changeCount} onChanges={()=>side.toggle('changes')} sources={sourceCount(allSources)} tasks={tally} onSources={toggleSources} onTasks={()=>side.toggle('tasks')} onSession={()=>side.toggle('session')} listOpen={listOpen} setListOpen={setListOpen}/>
   <ErrorNotice error={status.error??(loadError?new Error(loadError):null)}/>
   {actionError&&<p role="alert" className="chat-banner">{actionError}</p>}
   {notice&&<p role="status" className="chat-banner">{notice}</p>}
   {maintenance?<p role="status" className="chat-banner">{maintenance.reason}{' '}
    {maintenance.expiresAt!==null?<>작업이 중단되면 {new Date(maintenance.expiresAt).toLocaleTimeString()}에 자동으로 접수를 다시 확인합니다. </>:maintenance.retryable?<>계속 멈춰 있으면 터미널에서 디스크 여유 공간을 확인하고 <code>agentos up</code>을 실행하세요. </>:null}
    <button type="button" className="chat-link-button" disabled={recovering} onClick={()=>void retryAdmission()}>{maintenance.retryable?'접수 다시 열기':'상태 다시 확인'}</button>
   </p>:blocker&&<p role="alert" className="chat-banner">에이전트를 지금 쓸 수 없습니다: {blocker} <SettingsLink className="chat-link-button">설정 › 에이전트 열기 ↗</SettingsLink></p>}
   {dockTodos&&todoView&&<TodoDock key={todoView.run.id} todos={dockTodos} live={isLiveState(todoView.run.state)} stopped={runStopped(todoView.run.state)}/>}
   {!!history?.forwarded?.length&&<details className="chat-notice"><summary>전달된 콘텐츠 ({history.forwarded.length})</summary>
    {history.forwarded.map((entry,index)=><article key={entry.at+':'+index}><time dateTime={entry.at}>{new Date(entry.at).toLocaleString()}</time><pre style={{whiteSpace:'pre-wrap',overflowWrap:'anywhere'}}>{entry.content}</pre></article>)}
   </details>}
   <div className="chat-stage" data-start={start||undefined}>
   {start?<StartHead/>:<Timeline key={sessionId??'new'} background={idle?background:null} roots={roots} answer={answer} live={liveAnswers} lastSeq={history?.lastSeq??0} older={older} loaded={history!==null} nowMs={now} onCancel={id=>void cancel(id)} onOpenSession={openChanges} onOpenSources={openSources} onOpenTasks={openTasks} onOpenWork={openWork} titleOf={titleOf} branch={branch}/>}
   {sessionId&&known&&!subsession&&<GoalStrip sessionId={sessionId} events={history?.events??[]}/>}
   {sessionId&&known&&!subsession&&<NeonPlanStrip sessionId={sessionId}/>}
   {!known?null:subsession
    ?<p className="chat-readonly">하위 세션은 상위 세션의 에이전트가 맡긴 작업 기록이라 직접 지시할 수 없습니다. <button type="button" className="chat-link-button" onClick={()=>open(parentSessionId)}>상위 세션에서 지시하기</button></p>
    :<>{sessionId&&<NextInputSuggestions sessionId={sessionId} busy={busy} draft={draft} onPick={text=>{setDraft(text);(document.querySelector('textarea[aria-label="에이전트에게 보낼 지시"]') as HTMLTextAreaElement|null)?.focus();}}/>}<Composer localCall={localCall} remoteStart={remoteStart} preparing={startingProject!==null} sessionId={sessionId} projectName={currentProject?.name} focusProject={openedProject?.sessionId===sessionId} busy={busy} blocked={blocker!==null||startingProject!==null} draft={draft} onDraft={setDraft} sender={sender} waiting={waiting!==null} onNew={title=>void startNew(title)} onModelPicker={()=>modelPicker.current?.()??false} onLiveSession={sent} harness={harness} waitingAny={questionCount>0}
      controls={<ComposerControls ownModel={!harness.cli} harnessSlot={<>{(start||harness.shown)&&(!executionHost||executionHost==='local')?<HarnessPicker state={harness}/>:remoteStart?<span className="chat-execution-location">AgentOS</span>:null}
       {start&&sessionId===null?<label className="chat-execution-location">실행 위치 <select aria-label="실행 위치" value={startHost} disabled={sender.sending||startingProject!==null} onChange={event=>{const alias=event.target.value;if(alias!=='local')harness.reset();setStartHost(alias);}}>
        <option value="local">이 컴퓨터</option>
        {remoteStart&&!executionHosts.data?.items.some(item=>item.alias===startHost)&&<option value={startHost}>{startHost} (사용할 수 없음)</option>}
        {executionHosts.data?.items.map(item=><option key={item.alias} value={item.alias}>{item.label===item.alias?item.alias:item.label+' ('+item.alias+')'}{item.online===false?' · 오프라인':''}</option>)}
       </select>{executionHosts.isError&&<small role="status">SSH 호스트 목록을 가져오지 못했습니다.</small>}</label>:executionHost&&executionHost!=='local'?<span className="chat-execution-location" title="고정된 실행 위치">SSH · {executionHost}</span>:null}</>} status={status.data} session={sessionId?{sessionId,connectionId:(current??loaded)?.connectionId??null,model:(current??loaded)?.model??null}:null} usage={contextUsage(history)} run={runUsage} working={busy} opener={modelPicker} contextOpen={side.view==='context'} onContext={()=>side.toggle('context')} modeSlot={modeSlot} subsSlot={subsSlot}/>}/></>}
   {start&&sessionId===null&&<StartPicker projects={sidebar?.projects??[]} recent={items} busy={startingProject!==null||sender.sending} error={projectStartError?.message??''} onProject={project=>void startProject(project,'',true)} onRecent={openSession} onGit={()=>{if(remoteStart){setProjectStartError({projectId:'',message:'SSH 실행 위치를 선택한 상태에서는 저장소에서 시작할 수 없습니다. 먼저 이 컴퓨터를 선택하세요.'});return;}setStartGit(true);}}/>}
   {start&&<Recommendations nowMs={now} onOpen={openSession} onDraft={text=>{const earlier=filled.current;filled.current=text;setDraft(before=>withRecommendation(before,earlier,text));focusComposer();}}/>}
   </div>
  </section>
  {!dashboard&&<ChatSidePanel working={windowActive&&(busy||isLiveState(current?.lastState??null)||roots.some(view=>view.run.sessionId===sessionId&&isLiveState(view.run.state)))} onOpenTask={openChanges} view={side.view} overlay={side.narrow} onWidth={sideWidth.keep} onClose={side.close} onShow={view=>side.show(view)} focusRequest={side.focusRequest} status={status.data} sessionId={sessionId} subsession={subsession} nowMs={now}
   events={history?.events??[]} sources={sourceView?collectSources([sourceView]):allSources} sourcesScoped={sourceView!==undefined} sourcesKey={sourceRun??'all'} onShowAllSources={()=>setSourceRun(null)}
   work={shownWork?.sessionId===sessionId?shownWork.target:null} runs={allRuns} truncated={history?.truncated===true} onOpenWork={openWork}
   tasks={tasks} jobs={jobs} terminals={background?.items.filter(item=>item.kind==='terminal')??[]} titleOf={titleOf} onOpenSession={openSession} onModelPicker={()=>modelPicker.current?.()??false} repoId={repoId} onPickRepo={pickRepo} activity={activity} facts={facts}
   sessionTodos={dockTodos&&todoView?{todos:dockTodos,live:isLiveState(todoView.run.state),stopped:runStopped(todoView.run.state)}:null}/>}
 </div></OpenQuestionsContext.Provider>;
}

/** The channel badge moved to the header module with the header; kept here for existing imports. */
export {OriginBadge} from './agent-chat-header.tsx';

/** Main sessions, newest first, each with the sub-sessions its agent started (oldest first) nested under it. */
function SessionSidebar({archiveView,onArchiveView,onImport,onChanged,onDeleted,items,prompts,loading,selectedId,nowMs,status,onPick,dashboard,onDashboard,onClose,repoId,onPickRepo,onOpenSession,sidebar,onStartProject,startingProject,projectStartError,onNewProject}:{projectStartError:{projectId:string;message:string}|null;sidebar:ProjectSidebar|undefined;onStartProject:(project:ChatProject,notice?:string)=>void;startingProject:string|null;onNewProject:(notice:string)=>void;/** The row of the 저장소 section the side panel shows now. */repoId:string|null;onPickRepo:(id:string)=>void;onOpenSession:(sessionId:string)=>void;archiveView:boolean;onArchiveView:()=>void;onImport:()=>void;onChanged:()=>void;onDeleted:(id:string)=>void;items:NativeSessionSummary[];prompts:ReadonlyMap<string,string>;loading:boolean;selectedId:string|null;nowMs:number;status:NativeStatus|undefined;onPick:(id:string|null)=>void;dashboard:boolean;onDashboard:()=>void;onClose:()=>void}){
 const subsessions=useMemo(()=>{
  const map=new Map<string,NativeSessionSummary[]>();
  for(const item of items)if(item.parentSessionId){
   const siblings=map.get(item.parentSessionId);if(siblings)siblings.push(item);else map.set(item.parentSessionId,[item]);
  }
  for(const list of map.values())list.sort((a,b)=>Date.parse(a.createdAt)-Date.parse(b.createdAt));
  return map;
 },[items]);
 const {mains,members,orchestrators}=useMemo(()=>{
  const groups=new Map<string,NativeSessionSummary[]>(),loose:NativeSessionSummary[]=[],leaders=new Set<string>();
  for(const project of sidebar?.projects??[]){groups.set(project.id,[]);leaders.add(project.orchestratorSessionId);}
  for(const item of items)if(item.parentSessionId===null){
   const group=groups.get(sidebar?.groups[item.id]??'');if(group)group.push(item);else loose.push(item);
  }
  for(const group of groups.values())group.sort((a,b)=>Date.parse(b.updatedAt)-Date.parse(a.updatedAt)||b.id.localeCompare(a.id));
  return {mains:loose,members:groups,orchestrators:leaders};
 },[items,sidebar]);
 const questions=useQuestionSessions(),active=useMemo(()=>{
  const groups=new Set<string>();
  if(sidebar)for(const item of items){
   const id=sidebar.groups[item.parentSessionId??item.id];
   if(id&&(questions.has(item.id)||isLiveState(item.lastState)||rowBackground(item)))groups.add(id);
  }
  return groups;
 },[items,questions,sidebar]);
 const [folded,setFolded]=useState<ReadonlySet<string>>(new Set()),listBase=useId();
 const [projectDialog,setProjectDialog]=useState<{kind:'new';item?:NativeSessionSummary}|{kind:'move';item:NativeSessionSummary}|{kind:'remote'}|null>(null);
 // Open (true), fold (false) or flip (undefined) the sub-agents listed under a main session.
 const fold=(id:string,open?:boolean)=>setFolded(before=>{const next=new Set(before),want=open??next.has(id);if(want)next.delete(id);else next.add(id);return next;});
 const renderRow=(item:NativeSessionSummary,orchestrator=false)=>{
  // Only sub-sessions still at work are listed; finished ones are in the conversation's task panel.
  const all=subsessions.get(item.id)??[],children=visibleSubsessions(all,selectedId),open=!folded.has(item.id),listId=listBase+'-subs-'+item.id;
  const live=children.filter(subsessionLive).length,group=sidebar?.groups[item.id];
  const actions=sidebar&&!orchestrators.has(item.id)?{
   create:()=>setProjectDialog({kind:'new',item}),
   move:sidebar.projects.some(project=>project.id!==group)?()=>setProjectDialog({kind:'move',item}):undefined,
   remove:group?()=>moveChatProject(item.id,null):undefined,
  }:undefined;
  return <li key={item.id}>
   <SessionRow item={item} orchestrator={orchestrator} asking={questions.has(item.id)} selectedId={selectedId} nowMs={nowMs} onPick={onPick}
    fold={children.length>0?{open,controls:listId,onToggle:want=>fold(item.id,want)}:undefined}
    subs={children.length>0?{live,listed:children.length,detached:children.filter(child=>child.detached).length}:undefined}
    menu={<SessionMenu item={item} archived={archiveView} onChanged={onChanged} onDeleted={onDeleted} project={actions}/>}/>
   {open&&children.length>0&&<ul id={listId} className="chat-subsessions" aria-label={item.title+'의 하위 세션'}>
    {children.map(child=><li key={child.id}><SessionRow item={child} sub asking={questions.has(child.id)} title={subAgentTitle(child.title,prompts.get(child.id))+(child.detached?' · 분리 실행 중':'')} selectedId={selectedId} nowMs={nowMs} onPick={onPick} menu={<SessionMenu item={child} archived={archiveView} onChanged={onChanged} onDeleted={onDeleted} copyOnly/>}/></li>)}
   </ul>}
  </li>;
 };
 return <nav className="chat-sidebar" aria-label="세션 목록">
  <header>
   <div><strong>AgentOS 에이전트</strong><span className="chat-ready" data-ready={status?status.blocker===null:undefined}>{status?status.blocker===null?'준비됨':'설정 필요':'확인 중'}</span>{/* Shown only where the list is a sheet over the conversation (mobile shell, agent-chat-header.css). */}<button type="button" className="chat-sidebar-close" aria-label="세션 목록 닫기" onClick={onClose}>✕</button></div>
   <button type="button" className="chat-new" onClick={()=>onPick(null)} aria-current={selectedId===null&&!dashboard}>＋ 새 세션</button>
   {/* The list's two views beside each other, one size and shape (agent-chat-session-menu.css .chat-side-button). */}
   <div className="chat-sidebar-nav" role="group" aria-label="목록 보기">
    <button type="button" className="chat-side-button chat-dashboard-button" aria-pressed={dashboard} onClick={onDashboard}>대시보드</button>
    <button type="button" className="chat-side-button chat-archive-toggle" aria-pressed={archiveView} title={archiveView?'보관함을 닫고 대화 목록으로 돌아갑니다':'보관한 대화 보기'} onClick={onArchiveView}>{archiveView?'← 대화 목록':'보관함'}</button>
   </div>
  </header>
  <ul>
   {loading&&<li className="chat-muted chat-list-note">불러오는 중…</li>}
   {sidebar&&<ProjectSection projects={sidebar.projects} members={members} active={active} renderRow={renderRow} starting={startingProject} startError={projectStartError}
    onNew={()=>setProjectDialog({kind:'new'})} onRemote={()=>setProjectDialog({kind:'remote'})} onStart={onStartProject} onOpen={onPick} onChanged={onChanged}/>}
   {!loading&&(archiveView?!mains.length:!items.length)&&<li className="chat-muted chat-list-note">{archiveView?'보관한 대화가 없습니다.':'아직 세션이 없습니다. 아래에 지시를 보내면 세션이 만들어집니다.'}</li>}
   {!archiveView&&sidebar&&mains.length>0&&<li className="chat-project-category"><h3>개별 대화와 자동화</h3></li>}
   {mains.map(item=>renderRow(item))}
  </ul>
  {/* git under the conversations: repositories by computer, their worktrees (agent-chat-repos.tsx); hidden while there is none. */}
  <RepoSection selectedId={repoId} onPick={onPickRepo} onOpenSession={onOpenSession}/>
  <footer><button type="button" className="chat-side-button chat-import-button" title="Claude Code · Codex 세션 파일을 새 대화로 가져옵니다" onClick={onImport}>세션 가져오기</button>{/* AgentOS-wide settings (the agent's defaults, Discord·Telegram·Slack bots, model accounts) are the 설정 app's, not the chat's: this opens it. */}<SettingsLink className="chat-side-button chat-settings-button" title="에이전트·메신저 설정을 설정 앱에서 엽니다">설정 ↗</SettingsLink></footer>
  {sidebar&&projectDialog?.kind==='new'&&<NewProjectDialog item={projectDialog.item} onClose={()=>setProjectDialog(null)} onCreated={()=>{setProjectDialog(null);onChanged();onNewProject('프로젝트를 만들었습니다.');}}/>}
  {sidebar&&projectDialog?.kind==='remote'&&<RemoteProjectDialog onClose={()=>setProjectDialog(null)}
    onOpen={(project,text)=>{setProjectDialog(null);onChanged();onNewProject(text);onStartProject(project,text);}}/>}
  {sidebar&&projectDialog?.kind==='move'&&<MoveProjectDialog item={projectDialog.item} projects={sidebar.projects}
    current={sidebar.groups[projectDialog.item.id]} suggested={sidebar.suggestions?.[projectDialog.item.id]} onClose={()=>setProjectDialog(null)} onMoved={()=>{setProjectDialog(null);onChanged();}}/>}
 </nav>;
}

/**
 * What a session is, as one small symbol: a sub-agent in an isolated worktree, a sub-agent, an orchestrator project's conversation,
 * one an automation started, a chat platform, or this computer (console). Derived from the listed fields (traits: native-agent.ts
 * listSessions) only.
 */
export function sessionKind(item:NativeSessionSummary):{kind:'discord'|'telegram'|'slack'|'googlechat'|'local'|'sub'|'worktree'|'project'|'automation'|'mcp';label:string}{
 const traits=item.traits??[];
 if(item.parentSessionId!==null)return traits.includes('worktree')?{kind:'worktree',label:'하위 에이전트 · 워크트리 작업'}:{kind:'sub',label:'하위 에이전트'};
 if(traits.includes('project'))return {kind:'project',label:'프로젝트 (오케스트레이터)'};
 if(traits.includes('mcp'))return {kind:'mcp',label:'🔌 외부 에이전트(MCP·A2A)가 맡긴 작업'};
 if(traits.includes('automation'))return {kind:'automation',label:'자동화로 시작된 대화'};
 if(item.channel==='discord'){const platform=item.origin?.platform??'discord';return {kind:platform,label:platform==='telegram'?'Telegram':platform==='slack'?'Slack':platform==='googlechat'?'Google Chat':'Discord'};}
 return {kind:'local',label:'로컬 세션 (웹 콘솔)'};
}
// One glyph per kind, drawn on a 16px grid so each reads by its shape alone (solid parts are `fill`, lines are strokes): a chat
// platform's mark (Discord face, Telegram plane, Slack hash), a browser window (this console), a folder (project), an alarm
// clock (automation), the robot face of the chat's sub-agent mark, and a git branch (a sub-agent in an isolated worktree).
const solid={fill:'currentColor',stroke:'none'} as const;
const robot=(x:number,y:number,k:number)=><g transform={`translate(${x} ${y}) scale(${k})`}><path d="M8 1.500v2.500M4.500 4h7a2 2 0 0 1 2 2v5.500a2 2 0 0 1-2 2h-7a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2zM.800 7.500v2.500M15.200 7.500v2.500"/><circle cx="6" cy="8.500" r="1.200" {...solid}/><circle cx="10" cy="8.500" r="1.200" {...solid}/></g>;
export const kindPaths:Record<ReturnType<typeof sessionKind>['kind'],ReactNode>={
 // Discord's mascot-like silhouette, simplified (two eyes cut out).
 discord:<path {...solid} fillRule="evenodd" d="M3.300 12.800c-.800-2.600-1-5.100-.500-7.500 1-.600 2-.900 3.100-1.100l.400.800a9 9 0 0 1 3.400 0l.400-.800c1.100.200 2.100.500 3.100 1.100.500 2.400.300 4.900-.500 7.500-.900.500-1.800.800-2.800.900l-.700-1.100c.300-.100.700-.300 1-.500l-.300-.200c-1.700.800-3.600.800-5.300 0l-.300.200c.300.200.700.400 1 .500l-.700 1.100c-1-.100-1.900-.400-2.800-.900zM6.400 7.300a1.100 1.300 0 1 0 0 2.600 1.100 1.300 0 0 0 0-2.600zM9.600 7.300a1.100 1.300 0 1 0 0 2.600 1.100 1.300 0 0 0 0-2.600z"/>,
 // A paper plane.
 telegram:<path {...solid} d="M14.600 2.200 1.500 7.300c-.600.200-.600.700-.100.900l3.300 1 1.300 4c.100.400.400.500.700.200l1.800-1.700 3.400 2.500c.500.300 1 .100 1.100-.500l2.100-10.200c.200-.800-.300-1.200-.900-.900zM5.500 8.800l6.200-3.900c.300-.200.500 0 .300.200L6.800 9.800l-.200 2.200z" fillRule="evenodd"/>,
 // A hash with round ends.
 // A speech bubble with two lines.
 googlechat:<path strokeWidth="1.500" d="M2.500 2.500h11v8.500H7l-3 2.700V11H2.500zM5 5.500h6M5 8h4"/>,
 slack:<path strokeWidth="1.700" d="M6.200 2.500 5 13.500M11 2.500 9.800 13.500M2.500 6h11M2.200 10h11"/>,
 // A browser window: this web console.
 local:<><rect x="1.500" y="2.500" width="13" height="11" rx="2" strokeWidth="1.400"/><path strokeWidth="1.400" d="M1.500 6h13"/><circle cx="4" cy="4.300" r=".7" {...solid}/><circle cx="6.200" cy="4.300" r=".7" {...solid}/></>,
 // The sub-agent mark of the conversation (Avatar), alone.
 sub:robot(0,.5,1),
 // A git branch: the sub-agent works in an isolated worktree on its own branch.
 worktree:<><circle cx="4.500" cy="3.500" r="1.700" strokeWidth="1.400"/><circle cx="4.500" cy="12.500" r="1.700" strokeWidth="1.400"/><circle cx="11.500" cy="5.500" r="1.700" strokeWidth="1.400"/><path strokeWidth="1.400" d="M4.500 5.200v5.600M11.500 7.200c0 3.200-7 1.800-7 3.600"/></>,
 // A folder (project / orchestrator), solid.
 project:<path {...solid} d="M1.500 4.500a1.500 1.500 0 0 1 1.500-1.500h3l1.500 1.700H13a1.500 1.500 0 0 1 1.500 1.500v6A1.500 1.500 0 0 1 13 13.700H3a1.500 1.500 0 0 1-1.500-1.500z"/>,
 // An alarm clock.
 automation:<><circle cx="8" cy="9" r="5" strokeWidth="1.500"/><path strokeWidth="1.500" d="M8 6.300V9l1.900 1.200M2 3.800l2.200-1.800M14 3.800 11.800 2"/></>,
 // A plug: an external agent handed this task over MCP (mcp-agent.ts).
 mcp:<path strokeWidth="1.500" d="M5.500 1.500v3.500M10.500 1.500v3.500M3.500 5h9v2.500a4.500 4.500 0 0 1-9 0zM8 12v2.500"/>,
};
export function SessionKindIcon({item,orchestrator=false}:{item:NativeSessionSummary;orchestrator?:boolean}){
 const {kind,label}=orchestrator?{kind:'project' as const,label:'프로젝트 오케스트레이터'}:sessionKind(item);
 return <svg className="chat-kind" data-kind={kind} viewBox="0 0 16 16" width="15" height="15" role="img" aria-label={label} fill="none" stroke="currentColor" strokeWidth="1.300" strokeLinecap="round" strokeLinejoin="round"><title>{label}</title>{kindPaths[kind]}</svg>;
}

/** One line per session: [state dot] title … type symbol. Everything else (origin, time, state words) is in the tooltip. */
/**
 * One session in the list, one line (agent-chat.css "Session list"): the left slot (the chevron that folds the sub-agents, or the state
 * dot), the title taking the rest, and the symbols at the right end — 📌, the sub-agent count, ❓, ⚠ full access, the kind — in the same
 * column on every row whatever the title's length. Pointing at the row or focusing inside it shows ⋯ (the row menu) in the symbols' place
 * instead of a button beside the row; a touch screen without hover keeps ⋯ shown after the symbols. ←/→ fold and open the sub-agents.
 */
function SessionRow({item,sub,title,orchestrator=false,asking,selectedId,nowMs,onPick,fold,subs,menu}:{item:NativeSessionSummary;sub?:boolean;title?:string;orchestrator?:boolean;asking:boolean;selectedId:string|null;nowMs:number;onPick:(id:string|null)=>void;fold?:{open:boolean;controls:string;onToggle:(open?:boolean)=>void}|undefined;subs?:{live:number;listed:number;detached:number}|undefined;menu?:ReactNode}){
 const text=title??item.title,work=rowBackground(item),last=threadState(item.lastState),label=work?.label??last.label,tone=work?'background' as const:last.tone,dot=tone==='background'||tone==='live'||tone==='bad'||tone==='warn';
 const full=item.permissionMode==='full'&&item.parentSessionId===null;
 // The sub-agents at work; when none is (only a finished one being read is listed) the listed count, drawn muted.
 const count=subs?subs.live||subs.listed:0,subsLabel=subs?subs.detached?`분리 실행 중 ${subs.detached}개`:subs.live?`실행 중인 하위 에이전트 ${subs.live}개`:`하위 에이전트 ${count}개 (작업 끝남)`:'';
 const tip=[text,full?'⚠ 전체 권한':'',asking?'❓ 답을 기다리는 질문':'',subsLabel,item.channel==='discord'?originLabel(item.origin):'',item.parentSessionId!==null&&item.model?'모델 '+modelLabel(item.model):'',label,work&&last.tone!=='ok'?'마지막 실행 '+last.label:'',relativeTime(item.updatedAt,nowMs)].filter(Boolean).join(' · ');
 const openMenu=(row:HTMLDivElement)=>{
  const details=row.querySelector<HTMLDetailsElement>(':scope > .session-menu');
  if(!details)return;
  details.open=true;
  showSessionPanel(details);
  details.querySelector<HTMLButtonElement>('[role="menuitem"]')?.focus({preventScroll:true});
 };
 const keys=(event:KeyboardEvent<HTMLDivElement>)=>{
  const details=event.currentTarget.querySelector<HTMLDetailsElement>(':scope > .session-menu[open]');
  if(event.key==='Escape'&&details){event.preventDefault();event.stopPropagation();details.open=false;event.currentTarget.querySelector<HTMLButtonElement>('.chat-thread')?.focus({preventScroll:true});return;}
  if(menu&&(event.key==='ContextMenu'||(event.shiftKey&&event.key==='F10'))){event.preventDefault();openMenu(event.currentTarget);return;}
  if(!fold||(event.target as HTMLElement).closest('.session-menu'))return;
  if(event.key==='ArrowRight'&&!fold.open){event.preventDefault();fold.onToggle(true);}
  else if(event.key==='ArrowLeft'&&fold.open){event.preventDefault();fold.onToggle(false);}
 };
 return <div className="chat-row" data-sub={sub?'true':undefined} data-menu={menu?'true':undefined} data-fold={fold?'true':undefined} onKeyDown={fold||menu?keys:undefined} onContextMenu={menu?event=>{if(!(event.target as HTMLElement).closest('.session-menu')){event.preventDefault();openMenu(event.currentTarget);}}:undefined}>
  {/* First in focus order, drawn over the row's left slot (it is where the state dot of a row without sub-agents is). */}
  {fold&&<button type="button" className="chat-fold" aria-expanded={fold.open} aria-controls={fold.open?fold.controls:undefined} data-tone={dot?tone:undefined}
   aria-label={`${text}의 하위 에이전트 ${count}개 ${fold.open?'접기':'펼치기'}`} title={`하위 에이전트 ${fold.open?'접기':'펼치기'} (←/→)`} onClick={()=>fold.onToggle()}><FoldChevron/></button>}
  <button type="button" className="chat-thread" data-sub={sub?'true':undefined} aria-current={item.id===selectedId} data-live={isLiveState(item.lastState)||undefined} data-background={work?true:undefined} title={tip} onClick={()=>onPick(item.id)}>
   <span className="chat-row-lead">{dot&&(fold?<span className="chat-sr">{label}</span>:<i className="chat-state-dot" data-tone={tone} role="img" aria-label={label}/>)}</span>
   <span className="chat-thread-title">{text}</span>
   <span className="chat-row-symbols">
    {item.pinnedAt&&<span className="chat-thread-pin" role="img" aria-label="고정됨" title="고정됨">📌</span>}
    {count>0&&<span className="chat-subagents" data-live={subs?.live?'true':undefined} role="img" aria-label={subsLabel}><SubAgentsIcon/><b aria-hidden="true">{count}</b></span>}
    {asking&&<span className="chat-thread-ask" role="img" aria-label="답을 기다리는 질문 있음" title="답을 기다리는 질문 있음">❓</span>}
    {full&&<i className="chat-full-access" role="img" aria-label="전체 권한">⚠</i>}
    <SessionKindIcon item={item} orchestrator={orchestrator}/>
   </span>
  </button>
  {menu}
 </div>;
}

/** Messages in order. It follows new activity while the reader is at the bottom and says so, instead of jumping, when they have scrolled up. */
/** A notice recorded for the next run without a model call (NativeAgentService.postNotice): nobody asked and nobody answered. */
const noticeOnly=(run:RunView['run'])=>!!run.wake&&!run.prompt&&run.turns===0&&run.state==='succeeded'&&!!run.finalText;
function Timeline({background,roots,answer,live,lastSeq,older,loaded,nowMs,onCancel,onOpenSession,onOpenSources,onOpenTasks,onOpenWork,titleOf,branch=null}:{onOpenWork:(target:WorkTarget)=>void;background:BackgroundView|null;branch?:BranchActions|null;roots:RunView[];answer:{runId:string;send:(text:string)=>void;sending:boolean;error:string;uncertain:boolean}|null;live?:LiveAnswers|undefined;lastSeq:number;older:OlderHistory|null;loaded:boolean;nowMs:number;onCancel:(runId:string)=>void;onOpenSession:(sessionId:string)=>void;onOpenSources:(runId:string)=>void;onOpenTasks:()=>void;titleOf:(view:RunView)=>string}){
 const ref=useRef<HTMLDivElement>(null),stick=useRef(true),[away,setAway]=useState(false);
 // The size and position the conversation was last seen at (by the observer below, its own scrolling or the reader's).
 const seen=useRef({width:0,height:0,top:0});
 const follow=()=>{const el=ref.current;if(el&&stick.current){el.scrollTop=el.scrollHeight;seen.current.top=el.scrollTop;}};
 // The newest run of the conversation (or of the sub-agent being viewed) ended without finishing: it offers "이어서 진행".
 const resumeRun=useMemo(()=>{const id=resumableRunId(roots);return roots.find(view=>view.run.id===id)?.run;},[roots]);
 // Its newest message carries the work that outlives the runs.
 const newestId=roots.filter(view=>!view.run.rewoundAt).at(-1)?.run.id;
 const onScroll=()=>{
  const el=ref.current;
  if(!el)return;
  const near=el.scrollHeight-el.scrollTop-el.clientHeight<96,last=seen.current,resized=el.clientWidth!==last.width||el.clientHeight!==last.height;
  // The event of an earlier scroll can come after the conversation got smaller (a plan card below it, the side panel beside it) and
  // before the observer below: the distance is the new size's then, not the reader's doing. Only moving up is; the observer does the rest.
  // The same goes for content that grew since: the view follows until the reader moves up, and only that stops it.
  if(!near&&stick.current&&el.scrollTop>=last.top-(resized?0:1)){follow();return;}
  last.top=el.scrollTop;stick.current=near;setAway(!near);
 };
 // The work that outlives the runs is read on its own, without a new event: its lines must not push a reader off the bottom either.
 const workShown=background?[background.counts.jobs,background.counts.agents,background.counts.terminals,background.items.length].join():'';
 useLayoutEffect(follow,[lastSeq,loaded,workShown,roots,live]);
 // The conversation gets shorter when something grows below it (the queue above the composer, attachments, a longer draft): a reader
 // at the bottom stays there instead of being shown "새 활동 ↓".
 useLayoutEffect(()=>{
  const el=ref.current;
  if(!el)return;
  const observer=new ResizeObserver(()=>{follow();seen.current={width:el.clientWidth,height:el.clientHeight,top:el.scrollTop};});
  observer.observe(el);
  // A picture takes its height only once it has loaded.
  el.addEventListener('load',follow,true);
  return ()=>{observer.disconnect();el.removeEventListener('load',follow,true);};
 },[]);
 const toBottom=()=>{const el=ref.current;if(el){el.scrollTo({top:el.scrollHeight,behavior:'smooth'});stick.current=true;setAway(false);}};
 // A long conversation is drawn from its newest turns: older ones join when the reader reaches the top (or presses the button),
 // keeping what they were reading where it was. The view is keyed by session, so each conversation starts from its newest turns.
 const [shown,setShown]=useState(turnPage),top=useRef<HTMLDivElement>(null);
 const keep=useRef<{node:HTMLElement;offset:number}|null>(null);
 const {hidden,visible}=older?{hidden:0,visible:roots}:visibleTurns(roots,shown);
 const remember=useCallback(()=>{
  const el=ref.current;if(!el)return;
  const edge=el.getBoundingClientRect().top;
  for(const node of el.querySelectorAll<HTMLElement>('.chat-turn')){
   const rect=node.getBoundingClientRect();
   if(rect.bottom>edge){keep.current={node,offset:rect.top-edge};break;}
  }
 },[]);
 const loadOlder=older?.load,hasOlder=!!older?.before;
 const more=useCallback(()=>{
  if(hidden){remember();setShown(value=>value+turnPage);}
  else if(hasOlder)void loadOlder?.(remember);
 },[hidden,hasOlder,loadOlder,remember]);
 useLayoutEffect(()=>{
  const el=ref.current,anchor=keep.current;
  if(el&&anchor){if(el.contains(anchor.node))el.scrollTop+=anchor.node.getBoundingClientRect().top-el.getBoundingClientRect().top-anchor.offset;keep.current=null;}
 },[roots,shown,older?.before]);
 const canAuto=!!(hidden||hasOlder&&!older?.loading&&!older?.error);
 useEffect(()=>{
  const node=top.current,el=ref.current;
  if(!node||!el||!away||!canAuto||typeof IntersectionObserver==='undefined')return;
  const observer=new IntersectionObserver(entries=>{if(entries.some(entry=>entry.isIntersecting))more();},{root:el,rootMargin:'240px 0px 0px 0px'});
  observer.observe(node);
  return ()=>observer.disconnect();
 },[more,away,canAuto]);
 const turn=(view:RunView,folded:boolean)=>noticeOnly(view.run)?<div className="chat-turn" key={view.run.id}><WakeNotice wake={view.run.wake!} text={view.run.finalText??''} at={view.run.createdAt} working/></div>:<div className="chat-turn" key={view.run.id}>
  <OwnerMessage run={view.run} from={view.run.parentRunId?'main':'owner'}/>
  {branch&&!folded&&!view.run.parentRunId&&<MessageBranchMenu actions={branch} run={view.run}/>}
  <AgentMessage view={view} nowMs={nowMs} onCancel={onCancel} onOpenSession={onOpenSession} onOpenSources={onOpenSources} onOpenTasks={onOpenTasks} onOpenWork={onOpenWork} titleOf={titleOf} background={!folded&&view.run.id===newestId?background:null} {...live?{live}:{}} {...answer?.runId===view.run.id?{onAnswer:answer.send,sending:answer.sending,answerError:answer.error,answerUncertain:answer.uncertain}:{}}/>
 </div>;
 return <div className="chat-timeline-wrap">
  <div className="chat-timeline" ref={ref} onScroll={onScroll} role="log" aria-live="off">
   {!loaded&&<p className="chat-muted chat-notice" role="status">세션을 불러오는 중…</p>}
   {hidden>0&&<div className="chat-muted chat-notice chat-more-turns" ref={top}><button type="button" className="chat-link-button" onClick={more}>이전 메시지 {Math.min(hidden,turnPage)}개 더 보기</button> · 위에 {hidden}개 더 있음</div>}
   {older&&roots.length>0&&<div className="chat-muted chat-notice chat-more-turns" ref={top}>
    {older.loading?<span role="status">이전 메시지를 불러오는 중…</span>:older.error?<><span role="alert">이전 메시지를 불러오지 못했습니다: {older.error}</span> <button type="button" className="chat-link-button" onClick={more}>다시 시도</button></>:hasOlder?<button type="button" className="chat-link-button" onClick={more}>이전 메시지 더 보기</button>:<span>대화의 시작</span>}
   </div>}
   {/* Messages a rewind hid are folded (agent-chat-branch.tsx); the owner's other messages carry the branch menu. */}
   {foldQuietWakes(foldRewound(visible)).map(item=>item.kind==='turn'?turn(item.view,false):item.kind==='quiet'?<QuietWakeGroup key={'quiet-'+item.views[0]!.run.id} count={item.views.length}>{item.views.map(view=>turn(view,false))}</QuietWakeGroup>:<RewoundFold key={'rewound-'+item.views[0]!.run.id} actions={branch} rewindId={item.rewindId} count={item.views.length}>{item.views.map(view=>turn(view,true))}</RewoundFold>)}
   {loaded&&!roots.length&&<p className="chat-muted chat-notice">아직 메시지가 없습니다.</p>}
  </div>
  {away&&!resumeRun&&<button type="button" className="chat-to-bottom" onClick={toBottom}>새 활동 ↓</button>}
  {loaded&&resumeRun&&<div className="chat-timeline-resume"><ResumeControl key={resumeRun.id} sessionId={resumeRun.sessionId} runId={resumeRun.id} subject={resumeRun.role==='main'?'이 대화':'이 하위 에이전트'}/></div>}
 </div>;
}

export type SideCard={command:string;state:'asking'}|{command:string;state:'answered';text:string;usages?:NativeUsages}|{command:string;state:'failed';error:string};
/**
 * Side commands (`/btw <질문>`, `/usage`, `/help`, `/model` without an argument …) are asked beside the conversation: nothing is
 * recorded in it and the running task is not touched. Only the newest question's answer is kept; an older one arriving late is dropped.
 */
function useSideAsk(sessionId:string|null){
 const [card,setCard]=useState<SideCard|null>(null),latest=useRef(0),cache=useQueryClient();
 // An answer is about the conversation it was asked in: moving to another one closes it.
 useEffect(()=>{latest.current++;setCard(null);},[sessionId]);
 const ask=async(message:string):Promise<boolean>=>{
  const id=++latest.current,command='/'+(parseNativeCommand(message)?.name??'');
  setCard({command,state:'asking'});
  try{
   const answer=NativeSideAnswer.parse(await api('/api/native-agent/side?storedQuota=1',sessionId?{message,sessionId}:{message}));
   if(id===latest.current)setCard({command:answer.command?(answer.command.startsWith('/')?answer.command:'/'+answer.command):command,state:'answered',text:answer.text,...answer.usages?{usages:answer.usages}:{}});
   // A setting changed beside the conversation (`/mode full`, `/model x`…): the chips under the composer read it again.
   void refreshCommand(cache,sessionId,parseNativeCommand(message));
   return true;
  }catch(reason){
   if(id===latest.current)setCard({command,state:'failed',error:messageOf(reason)});
   return false;
  }
 };
 return {card,ask,close:()=>{latest.current++;setCard(null);}};
}

/** The answer to a side command, right above the composer: not part of the conversation, closed with ✕ or Escape. */
export function SideAnswerCard({card,onClose}:{card:SideCard;onClose:()=>void}){
 return <section className="chat-side" aria-label="곁가지 답변" aria-live="polite" data-state={card.state} onKeyDown={event=>{if(event.key==='Escape'){event.preventDefault();onClose();}}}>
  <header>
   <strong><span aria-hidden="true">💬 </span>{card.command}</strong><small>곁가지 답변 · 대화 기록에 남지 않습니다</small>
   <button type="button" className="chat-side-close" aria-label="곁가지 답변 닫기" title="닫기 (Esc)" onClick={onClose}>✕</button>
  </header>
  <div className="chat-side-body">
   {card.state==='asking'&&<p className="chat-side-note" role="status">답을 가져오는 중…</p>}
   {card.state==='answered'&&(card.usages?<ChatUsages usages={card.usages}/>:<Markdown text={card.text}/>)}
   {card.state==='failed'&&<p role="alert" className="chat-error">곁가지 질문을 처리하지 못했습니다: {card.error}</p>}
  </div>
 </section>;
}

function Composer({localCall,remoteStart,preparing,harness,waitingAny,sessionId,projectName,focusProject,busy,blocked,draft,onDraft,sender,waiting,controls,onNew,onModelPicker,onLiveSession}:{localCall:VoiceCall;remoteStart:boolean;preparing:boolean;/** Who gets a normal message. */harness:HarnessState;/** A question of this conversation waits for an answer: what is typed goes to the agent that asked. */waitingAny:boolean;sessionId:string|null;projectName:string|undefined;focusProject:boolean;busy:boolean;blocked:boolean;draft:string;onDraft:Dispatch<SetStateAction<string>>;sender:Sender;waiting:boolean;controls:ReactNode;/** `/new [title]`: opens a new conversation. */onNew:(title:string)=>void;/** Opens the model picker; false when it cannot (then `/model` is answered as text). */onModelPicker?:()=>boolean;/** The live voice mode started this conversation. */onLiveSession?:(sessionId:string)=>void}){
 const {sending,error,uncertain,notice,confirm}=sender,field=useRef<HTMLTextAreaElement>(null),picker=useRef<HTMLInputElement>(null),list=useId(),cache=useQueryClient(),pictures=useAttachments(),formRef=useRef<HTMLFormElement>(null),dropZone=useDropZone(formRef,pictures.add),recorder=useRecorder(file=>pictures.add([file]));
 useEffect(()=>{if(focusProject)field.current?.focus();},[sessionId,focusProject]);
 // The voice call of an empty composer (voice-call.tsx): a conversation it starts opens here like a typed first message.
 const sharedCall=useMainVoice(),call=sharedCall??localCall;
 // A new conversation starts without the attachments picked for another one.
 const clearPictures=pictures.clear,attachmentSession=useRef(sessionId);
 useEffect(()=>{if(!(attachmentSession.current===null&&focusProject))clearPictures();attachmentSession.current=sessionId;},[sessionId]);
 const [active,setActive]=useState(0),[dismissed,setDismissed]=useState(''),side=useSideAsk(sessionId);
 // One line when empty; it grows with what is typed up to `composerMaxHeight`, then scrolls inside.
 useLayoutEffect(()=>{const el=field.current;if(el){el.style.height='0px';el.style.height=Math.min(el.scrollHeight,composerMaxHeight)+'px';}},[draft]);
 // While the first word is being typed after "/", the matching commands are offered; Control answers them without the model.
 const customList=useQuery({queryKey:['native-agent','commands'],queryFn:()=>api<CustomCommandList>('/api/native-agent/commands'),staleTime:30_000,retry:false}).data;
 const typed=typedCommand(draft),suggestions=dismissed===draft?[]:completionItems(typed,nativeCommands,customList?.commands);
 // Enter on a fully typed command sends it ("/usage" while "/usages" is also offered); on a partial one it completes the highlighted one.
 const current=Math.min(active,suggestions.length-1),exact=suggestions[current]?.name===typed;
 // A blocked agent still takes commands: `/model` is one way to unblock it.
 // With attachments picked the message is always a normal one: commands carry none. It waits for uploads still going and for failed ones to be retried or removed.
 const withPictures=pictures.items.length>0,pending=pictures.uploading||pictures.failed,route=withPictures?'chat':composerRoute(draft),command=route==='command'||route==='side'||route==='new',asking=side.card?.state==='asking';
 // An empty composer offers the voice call where the send button would be (Claude app style); typing brings the send button back.
 const empty=!draft.trim()&&!withPictures&&!sending;
 // While a run works: Enter sends the owner's default (agent.queueMode), Alt+Enter or the small button beside send the other way.
 const defaultMode:NativeQueueMode=useQueue(sessionId).data?.defaultMode??'steer',otherMode:NativeQueueMode=defaultMode==='steer'?'followUp':'steer';
 // A normal message is a task for the chosen CLI agent; commands and answers stay with AgentOS. The model AgentOS uses being unusable does not
 // stop a CLI agent, which brings its own; it takes one task at a time.
 const cli=harness.cli&&!waiting&&!waitingAny,cliBusy=cli&&busy,blockedNow=blocked&&!cli;
 const queueable=busy&&!!sessionId&&!command&&!cli;
 async function askSide(message:string){
  // Beside the conversation: works while the agent is busy or blocked, and the chat send is never involved.
  if(await side.ask(message))onDraft(current=>current.trim()===message?'':current);
 }
 const [neonError,setNeonError]=useState(''),asksNeon=useRef(false);
 useEffect(()=>setNeonError(''),[sessionId]);
 async function askNeon(message:string,goal:string){
  if(asksNeon.current)return;
  asksNeon.current=true;setNeonError('');
  try{
   const id=sessionId??NativeSession.parse(await api('/api/native-agent/sessions',{title:sessionTitle(goal)})).id,view=await requestNeonPlan(id,goal);
   cache.setQueryData(['native-agent','neon',id],view);onDraft(current=>current.trim()===message?'':current);
   if(!sessionId)onLiveSession?.(id);
  }catch(reason){setNeonError(messageOf(reason));}
  finally{asksNeon.current=false;}
 }
 async function send(message:string,mode?:NativeQueueMode,approved=false){
  if(!await sender.send(message,pictures.ids,mode,cli&&route==='chat'?{...harness.choice,...approved?{approved}:{}}:undefined))return;
  onDraft('');pictures.clear();
  // The box was switched off while the message went out, which drops the focus: typing goes on where it was.
  requestAnimationFrame(()=>{if(!document.activeElement||document.activeElement===document.body)field.current?.focus();});
  // Control has already answered a command when the send returns, so a changed model, effort or fast mode shows at once.
  await refreshCommand(cache,sessionId,parseNativeCommand(message));
 }
 function complete(name:string){
  // Picking /model from the list opens the model picker; `/model <name>` can still be typed.
  if(name==='model'&&onModelPicker?.()){onDraft('');setActive(0);return;}
  const args=suggestions.find(item=>item.name===name)?.args;
  onDraft('/'+name+(args?' ':''));setActive(0);field.current?.focus();
 }
 function submit(event?:FormEvent,mode?:NativeQueueMode){
  event?.preventDefault();
  if(preparing)return;
  const message=draft.trim();
  // `/model` alone opens the model picker (a form) instead of answering with a list; `/model <name>` still sets it directly.
  const parsed=route==='side'?parseNativeCommand(message):null;
  if(parsed?.name==='model'&&!parsed.args&&onModelPicker?.()){onDraft('');return;}
  if(route==='new'){onNew(parseNativeCommand(message)?.args??'');return;}
  // `/neon <목표>`: the plan is made in the background and shown on its card above the composer, not as a side answer.
  const neon=parsed?.name==='neon'?parseNeonCommand(parsed.args):null;
  if(neon?.kind==='plan'){void askNeon(message,neon.goal);return;}
  if(route==='side'){if(!asking)void askSide(message);return;}
  if((message||withPictures)&&!pending&&!sending&&(command||!blockedNow&&!cliBusy&&!harness.pending))void send(message,queueable?mode:undefined);
 }
 function keys(event:KeyboardEvent<HTMLTextAreaElement>){
  if(suggestions.length&&!event.nativeEvent.isComposing){
   if(event.key==='ArrowDown'||event.key==='ArrowUp'){event.preventDefault();setActive((current+(event.key==='ArrowDown'?1:suggestions.length-1))%suggestions.length);return;}
   if(event.key==='Escape'){event.preventDefault();setDismissed(draft);return;}
   if(event.key==='Tab'||event.key==='Enter'&&!event.shiftKey&&!exact){event.preventDefault();complete(suggestions[current]!.name);return;}
  }
  if(event.key==='Escape'&&side.card&&!event.nativeEvent.isComposing){event.preventDefault();side.close();return;}
  // Enter sends, Shift+Enter breaks the line; a key pressed to confirm an IME composition (Korean) is not a send.
  // Alt+Enter while a run works: the other delivery (끝난 뒤 보내기 ↔ 지금 끼어들기).
  if(event.key==='Enter'&&!event.shiftKey&&!event.nativeEvent.isComposing){event.preventDefault();submit(undefined,event.altKey&&queueable?otherMode:undefined);}
 }
 const optionId=(name:string)=>list+'-'+name;
 return <form ref={formRef} className="chat-composer" onSubmit={submit} inert={preparing||undefined}>
  {dropZone}
  {projectName&&<p className="chat-composer-project" title={projectName} role="status">프로젝트 · {projectName}</p>}
  {side.card&&<SideAnswerCard card={side.card} onClose={()=>{side.close();field.current?.focus();}}/>}
  {error&&<p role="alert" className="chat-error">{error}{uncertain&&' 수락 여부를 확인하지 못했습니다. 위 기록에 이미 있는지 확인한 뒤, 없을 때만 다시 보내세요(같은 요청 키를 씁니다).'}</p>}
  {!error&&notice&&<p role="status" className="chat-call-note">{notice}</p>}
  {neonError&&<p role="alert" className="chat-error">{neonError}</p>}
  <QueueStrip sessionId={sessionId} working={busy}/>
  {confirm&&<div className="chat-cli-confirm" role="group" aria-label="CLI 에이전트에 맡기기 확인"><p role="alert">{confirm}</p><button type="button" autoFocus onClick={()=>void send(draft.trim(),undefined,true)}>맡기기</button><button type="button" className="secondary" onClick={()=>{sender.dismissConfirm();field.current?.focus();}}>취소</button></div>}
  <RecordingBar recorder={recorder}/>
  <AttachmentTray attach={pictures} disabled={sending} returnFocus={()=>field.current?.focus()}/>
  {suggestions.length>0&&<ul id={list} role="listbox" className="chat-commands" aria-label="명령어">
   {suggestions.map((item,index)=><li key={item.name} id={optionId(item.name)} role="option" aria-selected={index===current} onMouseDown={event=>event.preventDefault()} onClick={()=>complete(item.name)}>
    <code>/{item.name}{item.args&&<span> {item.args}</span>}</code><span>{item.description}</span>{item.kind!=='builtin'&&<em className="chat-side-tag">{item.kind==='skill'?'스킬':'내 명령'}</em>}{(item.kind==='builtin'?sideTag(item.name as NativeCommandName):null)&&<em className="chat-side-tag" title={(item.kind==='builtin'?sideTag(item.name as NativeCommandName):null)==='read'?'인자 없이 보기만 하면 곁가지로 답합니다: 대화 기록에 남지 않고 진행 중인 작업을 건드리지 않습니다':'곁가지로 답합니다: 대화 기록에 남지 않고 진행 중인 작업을 건드리지 않습니다'}>{(item.kind==='builtin'?sideTag(item.name as NativeCommandName):null)==='read'?'보기만 곁가지':'곁가지'}</em>}
   </li>)}
  </ul>}
  {call.error&&<p role="alert" className="chat-error chat-call-error">{call.error} <button type="button" className="chat-link-button" onClick={call.clearError}>닫기</button></p>}
  {!call.error&&call.note&&<p role="status" className="chat-call-note">{call.note}</p>}
  {!sharedCall&&call.active&&<VoiceCallBar call={call}/>}
  {!sharedCall&&(call.active||call.turns.length>0)&&<VoiceCallDetails call={call}/>}
  <div className="chat-composer-box">
   {/* Commands appear only once "/" is typed; "+" opens the menu of attachments and voice (pictures and files also by pasting, or dropping them anywhere on the chat). */}
   <ComposerPlusMenu sessionId={sessionId} noLive={remoteStart} recorder={recorder} attachDisabled={sending||pictures.items.length>=nativeAttachmentLimits.perMessage} recordDisabled={sending||pictures.items.length>=nativeAttachmentLimits.perMessage} onAttach={()=>picker.current?.click()} onSession={id=>onLiveSession?.(id)}/>
   <input ref={picker} type="file" hidden multiple onChange={event=>{if(event.target.files)pictures.add(Array.from(event.target.files));event.target.value='';}}/>
   <textarea ref={field} rows={1} maxLength={32000} value={draft} disabled={sending} aria-label="에이전트에게 보낼 지시" title={queueable?'Enter '+modeLabel(defaultMode)+' · Alt+Enter '+modeLabel(otherMode)+' · Shift+Enter 줄바꿈':'Enter 보내기 · Shift+Enter 줄바꿈'}
    role="combobox" aria-autocomplete="list" aria-expanded={suggestions.length>0} aria-controls={suggestions.length?list:undefined} aria-activedescendant={suggestions.length?optionId(suggestions[current]!.name):undefined}
    placeholder={blockedNow?'에이전트를 켜면 지시할 수 있습니다 · /model 로 모델 선택':waiting?'위 질문에 답하거나 직접 적어 보내세요':cliBusy?harness.name+' 작업이 끝나면 다음 작업을 맡길 수 있습니다':cli?harness.name+'에 맡길 작업을 적으세요':sessionId?busy?(defaultMode==='followUp'?'작업 중 · 보내면 끝난 뒤 새 턴으로 (Alt+Enter: 지금 끼어들기)':'작업 중 · 보내면 다음 단계 사이에 바로 반영됩니다 (Alt+Enter: 끝난 뒤 보내기)'):'이어서 지시하기':'무엇이든 요청하세요'}
    onChange={event=>{onDraft(event.target.value);setActive(0);}} onKeyDown={keys}
    onPaste={event=>{const files=Array.from(event.clipboardData.files);if(files.length){event.preventDefault();pictures.add(files);}}}/>
   <div className="chat-composer-actions">
    {/* Empty: the voice call (recording, spoken answers and the settings are in the + menu). With text or attachments: the send button, whose label says what a
        press does now: send, add to the run in progress, run a command or retry the same request. */}
    {empty
     ?<VoiceCallButton call={call} disabled={blocked||remoteStart||recorder.state!=='idle'}/>
     :<>{queueable&&<button type="button" className="chat-send-alt" disabled={sending||pending||blocked||!draft.trim()&&!withPictures} title={modeLabel(otherMode)+' (Alt+Enter)'} onClick={()=>submit(undefined,otherMode)}>{otherMode==='followUp'?'끝난 뒤':'지금'}</button>}<button type="submit" className="chat-send" disabled={route==='side'?asking:sending||pending||!command&&(blockedNow||cliBusy||harness.pending)||!draft.trim()&&!withPictures} aria-label={route==='side'?'곁가지로 묻기':sending?'보내는 중':uncertain?'다시 보내기':command?'명령 실행':cli?harness.name+'에 맡기기':busy?(defaultMode==='followUp'?'끝난 뒤 보내기':'진행 중인 작업에 지시 추가'):'보내기'} title={route==='side'?'곁가지로 묻기 · 대화 기록에 남지 않습니다 (Enter)':sending?'보내는 중':uncertain?'다시 보내기':command?'명령 실행':cli?harness.name+'에 맡기기 (Enter)':busy?(defaultMode==='followUp'?'지금 작업이 끝난 뒤 보내기 (Enter)':'진행 중인 작업에 바로 반영 (Enter)'):'보내기 (Enter)'}>
      {sending||route==='side'&&asking?<span className="chat-send-spinner" aria-hidden="true"/>:<svg viewBox="0 0 20 20" width="16" height="16" aria-hidden="true"><path d="M10 15.5V4.5M5 9.5l5-5 5 5" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"/></svg>}
     </button></>}
   </div>
  </div>
  <div className="chat-composer-status" role="group" aria-label="모델·컨텍스트 상태">{controls}</div>
  {harness.cli&&<p className="chat-harness-note">이 메시지와 첨부만 전달합니다. {harness.name}가 AgentOS의 확인 없이 자기 도구로 일합니다.</p>}
 </form>;
}
