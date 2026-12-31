import type {ReactNode} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {MacWindowFrame} from '../../web/src/mac-app/window-frame.tsx';
import {ProjectCardView} from '../../web/src/project-card-view.tsx';
import {ChatMessageFrame} from '../../web/src/chat-message-frame.tsx';
import {ActivitySummaryView} from '../../web/src/activity-summary-view.tsx';
import {dateLabel} from '../../web/src/activity-model.ts';
import {sampleActivity,sampleChat,sampleNow,sampleProjects} from './fixtures.ts';

const notice='데모입니다. 화면의 모든 기록은 가상이며, 실행하거나 변경할 수 없습니다.';
function DemoButton({children,className='secondary'}:{children:ReactNode;className?:string}){
 return <button type="button" disabled title="데모입니다" aria-describedby="demo-notice" className={className}>{children}</button>;
}

function Projects(){return <MacWindowFrame contentAs="section" title="프로젝트" subtitle="가상 워크스페이스 · 데모입니다" toolbar={<DemoButton>새 프로젝트</DemoButton>}>
 <div className="projects"><ul className="projects-list" aria-label="가상 프로젝트 목록">
  {sampleProjects.map(item=><ProjectCardView key={item.id} item={item} now={sampleNow}><div className="projects-actions">
   <a href="#task-console">대화 예시 보기</a>
   <DemoButton>{item.state==='active'?'일시정지':'다시 시작'}</DemoButton><DemoButton className="danger">보관</DemoButton>
  </div></ProjectCardView>)}
 </ul></div>
 </MacWindowFrame>;}

function TaskConsole(){return <MacWindowFrame contentAs="section" title="태스크 콘솔" subtitle="저장된 예시 · 데모입니다" toolbar={<DemoButton>새 대화</DemoButton>}>
 <div className="demo-chat">
  <h2>{sampleChat.title}</h2>
  <ChatMessageFrame who="owner" header={<><strong>예시 사용자</strong><time dateTime={sampleChat.date+'T09:15:00Z'}>09:15</time></>}>
   <p className="chat-owner-text">{sampleChat.question}</p>
  </ChatMessageFrame>
  <ChatMessageFrame who="main" state="succeeded" header={<><strong>예시 에이전트</strong><span className="chat-pill" data-tone="ok">완료</span><time dateTime={sampleChat.date+'T09:16:00Z'}>09:16</time></>}>
   <div className="chat-say"><div className="chat-markdown"><p>{sampleChat.answer}</p></div></div>
  </ChatMessageFrame>
  <div className="demo-composer" role="group" aria-label="읽기 전용 메시지 입력">
   <textarea rows={2} disabled aria-label="메시지" aria-describedby="demo-notice" placeholder="데모입니다. 메시지를 입력할 수 없습니다."/><DemoButton>보내기</DemoButton>
  </div>
 </div>
 </MacWindowFrame>;}

function Activity(){return <MacWindowFrame contentAs="section" title="활동" subtitle="하루 · 데모입니다" toolbar={<DemoButton>설정</DemoButton>}>
 <div className="activity activity-summary">
  <div className="activity-nav"><strong className="activity-nav-title">{dateLabel(sampleActivity.date)}</strong></div>
  <ActivitySummaryView data={sampleActivity} range="day" timeLabel={at=>new Date(at).toISOString().slice(11,16)}/>
 </div>
 </MacWindowFrame>;}

export function renderDemo(){return '<!doctype html>'+renderToStaticMarkup(<html lang="ko">
 <head><meta charSet="utf-8"/><meta name="viewport" content="width=device-width, initial-scale=1"/><title>AgentOS 공개 데모</title><link rel="stylesheet" href="/demo.css"/></head>
 <body>
  <header className="demo-header">
   <div className="demo-heading"><strong>AgentOS</strong><span>공개 데모 · 읽기 전용</span></div>
   <p id="demo-notice">{notice}</p>
   <nav aria-label="데모 화면"><a href="#projects">프로젝트</a><a href="#task-console">태스크 콘솔</a><a href="#activity">활동</a></nav>
  </header>
  <main className="demo-workspace">
   <section id="projects" aria-label="프로젝트 예시"><Projects/></section>
   <section id="task-console" aria-label="태스크 콘솔 예시"><TaskConsole/></section>
   <section id="activity" aria-label="활동 예시"><Activity/></section>
  </main>
 </body>
 </html>);}
