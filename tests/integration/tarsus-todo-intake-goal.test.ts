import {expect,it} from 'vitest';
import {requestedTodos} from '../../apps/control/src/native-todo-intake.ts';

it('tarsus: prompts AgentOS writes itself are never taken for requests of the owner',()=>{
 const work='1. 배포 확인을 실행\n2. 결과를 보고';
 expect(requestedTodos(work)).toHaveLength(2);
 for(const head of ['[AgentOS /goal 2/5]','[AgentOS] ','[AgentOS /loop]'])expect(requestedTodos(head+'\n'+work)).toEqual([]);
});
