import {useEffect,useState} from 'react';
import {useQueryClient} from '@tanstack/react-query';
import {VzBaseScreen,type VzBaseSetup,type VzBaseStatus} from '@agent-os/contracts/vz-sandbox';
import {api,ApiError} from './api.ts';
import {useWebWindow} from './web-desktop-context.tsx';
import './computer-base-setup.css';
import {errorText} from './format.ts';

const phases:Record<VzBaseSetup['phase'],string>={downloading:'Apple 공식 복원 이미지 내려받는 중',installing:'macOS 설치 중',first_boot:'첫 부팅 · 자동 기본 설정 중',attesting:'게스트 SSH 호스트 키 안전 확인 중',bootstrapping:'제어 도구 설정 중',finalizing:'기본 컴퓨터 등록 중',ready:'준비 완료',failed:'준비 실패',cancelled:'준비 취소됨'};
const message=(error:unknown)=>errorText(error,'요청을 완료하지 못했습니다.');

/** The only owner-facing entry to the host's one-time default macOS base preparation. */
export function BaseSetupPanel({base}:{base:VzBaseStatus}){
 const cache=useQueryClient(),[busy,setBusy]=useState(''),[error,setError]=useState('');
 const setup=base.setup,active=base.state==='preparing'&&!!setup&&!['ready','failed','cancelled'].includes(setup.phase);
 async function send(label:string,body:Record<string,unknown>){
  if(busy)return;setBusy(label);setError('');
  try{await api('/api/vm/base-setup',body);}
  catch(reason){setError(message(reason)+' 자동 재전송하지 않습니다.');}
  finally{setBusy('');await cache.invalidateQueries({queryKey:['vm-sandboxes']});}
 }
 if(!base.setupSupported)return <div className="computer-base-setup"><strong>현재 호스트 아키텍처용 Linux 컴퓨터 이미지가 없습니다.</strong><p>{base.blocker??'Linux Docker Engine 또는 컴퓨터 이미지를 확인할 수 없습니다.'}</p><p className="muted">Linux 기본 이미지는 AgentOS가 내려받지 않습니다. 호스트 운영자가 agent-os-linux-computer 이미지를 빌드해야 합니다.</p></div>;
 return <section className="computer-base-setup" aria-label="macOS 기본 컴퓨터 준비">
  <h3>macOS 기본 컴퓨터 준비</h3>
  <p>Apple 공식 복원 이미지(IPSW)로 기본 macOS를 그대로 설치하고, AgentOS가 게스트를 제어하는 데 필요한 전용 SSH 키와 게스트 전용 관리자 권한만 이 호스트에서 한 번 설정합니다. 필요한 앱과 서비스는 이후 에이전트가 각자의 게스트 안에 직접 설치합니다. 비밀번호를 묻거나 저장하지 않습니다.</p>
  {!active&&<>
   {setup&&(setup.phase==='failed'||setup.phase==='cancelled')&&<p role="status">{phases[setup.phase]}{setup.error?' · '+setup.error:''}</p>}
   {base.blocker&&<p role="alert" className="error">{base.blocker}</p>}
   <button type="button" disabled={!!busy||!!base.blocker} onClick={()=>void send('start',{action:'start'})}>{busy==='start'?'실제 디스크·메모리 여유 확인 중…':'기본 컴퓨터 준비 시작'}</button>
   <p className="muted">시작 전에 실제 디스크·메모리 여유를 확인하며, 부족하면 아무것도 내려받지 않습니다. 내려받기와 설치는 한 시간 이상 걸릴 수 있고 언제든 취소할 수 있습니다.</p>
  </>}
  {active&&setup&&<>
   <div className="computer-base-progress"><strong role="status">{phases[setup.phase]}{setup.buildVersion?' · macOS '+setup.buildVersion:''}</strong>{setup.progress!==null&&<progress value={setup.progress} max={1}>{Math.round(setup.progress*100)}%</progress>}</div>
   {setup.screen&&<SetupScreen key={setup.id} setupId={setup.id}/>}
   <button type="button" className="danger" disabled={!!busy} onClick={()=>{if(window.confirm('기본 컴퓨터 준비를 취소하고 내려받은 이미지와 부분 설치를 삭제합니다.'))void send('cancel',{action:'cancel',setupId:setup.id});}}>{busy==='cancel'?'취소 · 정리 확인 중…':'준비 취소'}</button>
  </>}
  {error&&<p role="alert" className="error">{error}</p>}
 </section>;
}
/** Owner-only, read-only view of the setup guest. */
function SetupScreen({setupId}:{setupId:string}){
 const frame=useWebWindow(),[screen,setScreen]=useState<VzBaseScreen['image']>(null),[error,setError]=useState('');
 useEffect(()=>{
  if(frame?.active===false)return;
  let disposed=false,timer:number|undefined,stopped=false;
  const poll=async()=>{
   if(disposed||stopped)return;
   if(document.visibilityState==='visible')try{const value=VzBaseScreen.parse(await api('/api/vm/base-setup/screen?setupId='+setupId));if(!disposed){setScreen(value.image);setError('');}}
   catch(reason){if(!disposed){setScreen(null);setError(message(reason));if(reason instanceof ApiError&&[401,403,404].includes(reason.status))stopped=true;}}
   if(!disposed&&!stopped)timer=window.setTimeout(()=>void poll(),1500);
  };
  void poll();
  return()=>{disposed=true;window.clearTimeout(timer);};
 },[setupId,frame?.active]);
 return <figure className="agent-screen-viewport computer-base-screen">
  <div className="guest-computer-surface">
   {screen?<img draggable={false} src={'data:image/png;base64,'+screen.data} alt="준비 중인 macOS 게스트의 실제 화면"/>:<div className="agent-screen-empty" style={{aspectRatio:'1280 / 800'}}><strong>{error?'게스트 화면을 확인할 수 없습니다.':'게스트 화면 연결 중…'}</strong><p>{error||'첫 부팅이 진행되는 동안 실제 화면이 표시됩니다.'}</p></div>}
  </div>
  <figcaption>실제 화면 · AgentOS가 전용 VZ 공유 채널로 SSH 호스트 키를 확인합니다. 보기 전용</figcaption>
  {error&&<p role="alert" className="agent-screen-error">{error}</p>}
 </figure>;
}
