import {parseNativeCommand} from '@agent-os/contracts/native-agent';
import {isResumable} from '@agent-os/contracts/native-resume';
import {isLiveState} from './agent-chat-model.ts';
import type {RunView} from './task-console-model.ts';

/**
 * Command answers (`/model x`) and notices of resumed sub-agents (a finished run without a prompt) are recorded as runs of the
 * conversation, but they are not the agent's work: "이어서 진행" looks past them, as the server does (native-resume.ts).
 */
export const isAgentWork=(view:RunView)=>!(view.run.role==='main'&&(view.run.prompt===''||parseNativeCommand(view.run.prompt)!==null));

/** The run that offers "이어서 진행": the newest piece of agent work, when it ended without finishing and nothing works or waits now. */
export function resumableRunId(roots:readonly RunView[]):string|null{
 if(roots.some(view=>isLiveState(view.run.state)))return null;
 const last=roots.filter(isAgentWork).at(-1);
 return last&&isResumable(last.run.state)?last.run.id:null;
}

/** A sub-agent card offers "이어서 진행" when it ended without finishing (it is the newest run of its sub-session). */
export const resumableTask=(view:RunView)=>isResumable(view.run.state);
