import {RemoteTuiToken,type SharedProjectHistory,type SharedProjectList} from '@agent-os/contracts/remote-tui';
import type {z} from 'zod';
import {clip,stripAnsi,wrap} from './text.ts';
import type {Key} from './tui-input.ts';
import {RemoteTuiClient,RemoteTuiError,remoteTuiOrigin} from './tui-remote-client.ts';
import {Terminal} from './tui-terminal.ts';

type History=z.infer<typeof SharedProjectHistory>;
type Project=z.infer<typeof SharedProjectList>['projects'][number];
// Remote text is plain text, never terminal protocol (OSC/CSI, C0/C1 or directional overrides).
export const remoteTuiText=(text:string)=>stripAnsi(text).replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g,'');
const title=(text:string,width:number)=>clip(remoteTuiText(text).replace(/[\n\t]/g,' '),width);

export async function runRemoteTui(input:string){
 const origin=remoteTuiOrigin(input),terminal=new Terminal(),lifetime=new AbortController();
 let token='',client:RemoteTuiClient|null=null,projects:Project[]=[],history:History|null=null,notice='',busy=false,index=0,offset=0;
 const rows=()=>projects.flatMap<{project:Project;chat:Project['conversations'][number]|null}>(project=>project.conversations.length?project.conversations.map(chat=>({project,chat})):[{project,chat:null}]);
 const transcript=(width:number)=>history?.messages.flatMap(message=>[message.role==='user'?'사용자':'에이전트',...wrap(remoteTuiText(message.text),width),''])??[];
 let quit!:()=>void;
 const exited=new Promise<void>(resolve=>{quit=resolve;});
 const draw=()=>{
  const {columns,rows:height}=terminal.size,view=Math.max(1,height-4);
  const heading=['AgentOS · 원격 TUI · 읽기 전용',title(history?.title??origin,columns)];
  let body:string[],help:string;
  if(!client){body=['웹 멤버 화면에서 만든 기기 토큰을 붙여넣으세요.',token?'토큰 입력됨 (표시하지 않음)':'기기 토큰:'];help='Enter 연결 · Esc 종료';}
  else if(history){const lines=transcript(columns);offset=Math.max(0,Math.min(offset,lines.length-view));body=lines.slice(offset,offset+view);help='↑↓ / PageUp·Down 스크롤 · Esc 목록 · q 종료';}
  else{
   const items=rows(),start=Math.max(0,index-view+1);
   body=items.length?items.slice(start,start+view).map(({project,chat},i)=>(i+start===index?'› ':'  ')+title(project.name+' / '+(chat?.title??'공유 대화 없음'),columns-2)):['공유 프로젝트 또는 대화가 없습니다.'];
   help='↑↓ 선택 · Enter 읽기 · r 목록 새로고침 · q 종료';
  }
  terminal.draw([...heading,...body.slice(0,view),...Array(Math.max(0,view-body.length)).fill(''),busy?'불러오는 중…':notice,help]);
 };
 const request=async(work:()=>Promise<void>)=>{
  if(busy)return;
  busy=true;notice='';draw();
  try{await work();}catch(error){
   if(error instanceof RemoteTuiError&&error.status===401){client=null;history=null;projects=[];index=0;}
   notice=error instanceof RemoteTuiError?error.message:'원격 TUI를 연결하지 못했습니다.';
  }finally{busy=false;if(!lifetime.signal.aborted)draw();}
 };
 const key=(event:Key)=>{
  if(event.name==='ctrl'&&event.letter==='c'||event.name==='escape'&&!history||event.name==='char'&&event.text==='q'&&client){quit();return;}
  if(busy)return;
  if(!client){
   if(event.name==='backspace')token=token.slice(0,-1);
   else if(event.name==='char'||event.name==='paste'){const value=(event.text??'').trim();if(/^[A-Za-z0-9_-]+$/.test(value))token=(token+value).slice(0,52);}
   else if(event.name==='enter'){
    const parsed=RemoteTuiToken.safeParse(token);token='';
    if(!parsed.success){notice='기기 토큰 형식을 확인하세요.';return;}
    void request(async()=>{const next=new RemoteTuiClient(origin,parsed.data);projects=(await next.projects(lifetime.signal)).projects;client=next;index=0;});
   }
   return;
  }
  const connected=client;
  if(history){
   if(event.name==='escape'){history=null;offset=0;notice='';}
   if(event.name==='down'||event.name==='wheeldown'||event.name==='pagedown')offset+=event.name==='pagedown'?Math.max(1,terminal.size.rows-4):1;
   if(event.name==='up'||event.name==='wheelup'||event.name==='pageup')offset-=event.name==='pageup'?Math.max(1,terminal.size.rows-4):1;
   if(event.name==='home')offset=0;
   if(event.name==='end')offset=Number.MAX_SAFE_INTEGER;
   return;
  }
  const items=rows();
  if(event.name==='down'||event.name==='wheeldown')index=Math.min(Math.max(0,items.length-1),index+1);
  if(event.name==='up'||event.name==='wheelup')index=Math.max(0,index-1);
  if(event.name==='char'&&event.text==='r')void request(async()=>{projects=(await connected.projects(lifetime.signal)).projects;index=0;});
  const picked=items[index];
  if(event.name==='enter'&&picked?.chat){
   const chat=picked.chat;
   void request(async()=>{history=await connected.history(picked.project.id,chat.id,lifetime.signal);offset=0;});
  }
 };
 try{terminal.start(keys=>{for(const item of keys)key(item);draw();},draw);draw();await exited;}
 finally{lifetime.abort();token='';client=null;terminal.stop();}
}
