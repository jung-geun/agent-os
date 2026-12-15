import {describe,it,expect} from 'vitest';
import {assertRunTransition,isTerminal} from './state.ts';
import {terminalStates,type RunState} from './index.ts';
describe('run cancellation transitions',()=>{
 it('requires quiescent cancellation before a running run becomes cancelled',()=>{expect(()=>assertRunTransition('running','cancelled')).toThrow();assertRunTransition('running','cancelling');assertRunTransition('cancelling','cancelled');});
 it('does not mark uncertain cancelling effects succeeded',()=>{expect(()=>assertRunTransition('cancelling','succeeded')).toThrow();assertRunTransition('cancelling','interrupted');});
 it('never revives terminal runs and permits immediate queued cancellation',()=>{for(const state of terminalStates){expect(isTerminal(state)).toBe(true);for(const target of ['queued','running','provisioning'] as RunState[])expect(()=>assertRunTransition(state,target)).toThrow();}assertRunTransition('queued','cancelled');});
});
