import type {ReactNode} from 'react';
import type {NativeRole,NativeRun} from '@agent-os/contracts/native-agent';

const avatarLetters:Record<'owner'|'main',string>={owner:'나',main:'A'};
const subAgent=(who:NativeRole|'owner')=>who!=='owner'&&who!=='main';

/** `name` (a Discord sender) puts its first letter in place of the default one. */
/** A sub-agent (any role) shares one neutral robot mark. */
export function Avatar({who,name}:{who:NativeRole|'owner';name?:string|null}){
 if(subAgent(who))return <span className="chat-avatar" data-who="sub" aria-hidden="true"><svg viewBox="0 0 20 20" width="60%" height="60%"><path d="M10 2.5v2.5M5.5 6.5h9a2 2 0 0 1 2 2v5.5a2 2 0 0 1-2 2h-9a2 2 0 0 1-2-2V8.5a2 2 0 0 1 2-2zM1.5 10v2.5M18.5 10v2.5" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round"/><circle cx="7.6" cy="10.8" r="1.25" fill="currentColor"/><circle cx="12.4" cy="10.8" r="1.25" fill="currentColor"/></svg></span>;
 const letter=avatarLetters[who as 'owner'|'main'];
 return <span className="chat-avatar" data-who={who} aria-hidden="true">{name?Array.from(name.trim())[0]?.toUpperCase()??letter:letter}</span>;
}
/** The common transcript frame for owner instructions and agent replies. */
export function ChatMessageFrame({who,name,state,header,children}:{who:NativeRole|'owner';name?:string|null;state?:NativeRun['state'];header:ReactNode;children:ReactNode}){
 return <article className={'chat-message'+(state?' chat-agent':'')} data-state={state}>
  <Avatar who={who} name={name}/>
  <div className="chat-message-body"><header>{header}</header>{children}</div>
 </article>;
}
