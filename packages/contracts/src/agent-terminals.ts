import {z} from 'zod';

/** Agent terminals (apps/control/src/agent-terminals.ts): herdr-core terminals the owner and agents create, watch and drive. */
export const AgentTerminalKind=z.enum(['shell','agent','agentos']);
export type AgentTerminalKind=z.infer<typeof AgentTerminalKind>;
export const AgentTerminalCreate=z.object({
 /** shell: a login shell (or command); agent: a CLI agent command such as `claude` or `codex`; agentos: `agentos chat` in that terminal. */
 kind:AgentTerminalKind.default('shell'),
 command:z.string().min(1).max(2000).optional(),
 name:z.string().max(32).optional(),
 cwd:z.string().min(1).max(4096).optional(),
 /** For kind agentos: the AgentOS session to continue (otherwise a new one). */
 session:z.string().uuid().optional(),
 /** Replace a lost program with a shell instead of ending (hc --keep). */
 keep:z.boolean().optional(),
}).strict();
export type AgentTerminalCreate=z.infer<typeof AgentTerminalCreate>;
export const AgentTerminalInput=z.object({
 text:z.string().min(1).max(8000).optional(),
 keys:z.array(z.string().min(1).max(20)).max(20).optional(),
 /** Type even when the program is blocked on a question (it may answer it). */
 force:z.boolean().optional(),
}).strict().refine(value=>value.text!==undefined||(value.keys?.length??0)>0,{message:'text or keys is required'});
export type AgentTerminalInput=z.infer<typeof AgentTerminalInput>;
export interface AgentTerminal {
 address:string;name:string|null;program:string|null;cwd:string|null;
 /** herdr's words: working, blocked (needs an answer), idle; exited when its program ended. */
 state:'working'|'blocked'|'idle'|'exited';status:string|null;statusAt:string|null;turn:number;exitCode:number|null;
 createdAt:string|null;finishedAt:string|null;
 /** Made through AgentOS (label agentos=1), its kind and who made it (owner or an agent session id). */
 agentos:boolean;kind:AgentTerminalKind|null;createdBy:string|null;title:string|null;
 /** The command that attaches this terminal from any other terminal (Ghostty, iTerm, ssh). */
 attach:string;
}
/** Terminal programs of a Linux desktop that can show `hc attach tN`. */
export type LinuxViewerName='foot'|'gnome-terminal'|'konsole'|'xterm'|'xdg-terminal-exec';
export interface AgentTerminalList {
 available:boolean;reason:string|null;version:string|null;ghostty:boolean;terminals:AgentTerminal[];
 /** terminal.viewer (off | terminal | ghostty | iterm | auto) and the app it picks now (null: none can open). */
 viewer?:'off'|'terminal'|'ghostty'|'iterm'|'auto'|LinuxViewerName;viewerApp?:'ghostty'|'iterm'|'terminal'|LinuxViewerName|null;
}
/** Orders terminals: ones needing an answer first, then working, idle and finished; newest first inside a group. */
export function sortTerminals(items:AgentTerminal[]):AgentTerminal[]{
 const rank:Record<AgentTerminal['state'],number>={blocked:0,working:1,idle:2,exited:3};
 return [...items].sort((a,b)=>rank[a.state]-rank[b.state]||String(b.createdAt??'').localeCompare(String(a.createdAt??'')));
}
export interface AgentTerminalScreen {address:string;text:string;lines:number}
