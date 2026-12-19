/*
 * Glyphs of the session list's rows (agent-chat.tsx SessionRow), drawn on the same 16px grid and stroke as the row's kind symbols
 * (agent-chat.tsx kindPaths): lines are `currentColor` strokes, solid parts `currentColor` fills, so light and dark follow the text.
 */

/**
 * "Sub-agents": two robot heads, one in front and one behind it — the robot of the chat's sub-agent mark (Avatar, the `sub` kind
 * symbol), doubled to read as "the agents this one started". Shown before their count ("⧉ 2") at the row's right end.
 */
export function SubAgentsIcon({size=13}:{size?:number}){
 return <svg className="chat-subagents-icon" viewBox="0 0 16 16" width={size} height={size} aria-hidden="true" focusable="false" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
  {/* The one behind: only its top-right corner shows above and beside the front head. */}
  <path d="M6.200 4.200V3.400A1.600 1.600 0 0 1 7.800 1.800h5A1.600 1.600 0 0 1 14.400 3.400v4.600A1.600 1.600 0 0 1 12.800 9.600H12"/>
  {/* The one in front: a rounded head with two eyes. */}
  <rect x="1.600" y="5.800" width="9.200" height="8.400" rx="2"/>
  <circle cx="4.500" cy="10" r="1.050" fill="currentColor" stroke="none"/>
  <circle cx="7.900" cy="10" r="1.050" fill="currentColor" stroke="none"/>
 </svg>;
}

/** The fold control's chevron: points right while the sub-agents are folded and turns down (CSS, 90°) when they are listed. */
export function FoldChevron(){
 return <svg className="chat-fold-chevron" viewBox="0 0 16 16" width="12" height="12" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="m6 3.500 4.500 4.500L6 12.500"/></svg>;
}
