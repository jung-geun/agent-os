import {randomUUID} from 'node:crypto';
import {createElement} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {QueryClient,QueryClientProvider} from '@tanstack/react-query';
import {expect,it,vi} from 'vitest';
import type {PipelineTask} from '@agent-os/contracts/native-task-pipeline';
import {SHARED_DESKTOP_OWNER_ONLY_APPS} from '@agent-os/contracts/shared-desktop';
import {TaskPipelinePage} from '../../apps/web/src/task-pipeline.tsx';
import {applicationForPath,launcherApplications} from '../../apps/web/src/web-desktop-apps.ts';
import type {AppContext} from '../../scripts/agentos-cli/tui-app.ts';
import {TaskPipelineScreen,pipelineStatuses} from '../../scripts/agentos-cli/tui-task-pipeline.ts';
import {localCommand} from '../../scripts/agentos-cli/tui-slash.ts';
import {painter} from '../../scripts/agentos-cli/text.ts';

const sessionId=randomUUID(),runId=randomUUID();
const item:PipelineTask={id:'child:'+sessionId,kind:'child',title:'Review the release',origin:'Ship safely',conversation:'Release conversation',project:'Release project',projectId:randomUUID(),status:'interrupted',updatedAt:'2026-12-01T00:00:00.000Z',reason:'Time limit',nextStep:'Check branch',sessionId,rootSessionId:sessionId,runId,originRunId:runId,branch:'release/review',canContinue:true};
it('tarsus-task-pipeline: appears as an owner desktop app and renders search, status, grouping and resume',()=>{
 const client=new QueryClient();
 client.setQueryData(['owner-task-pipeline',{status:'open',q:''},0],{items:[item],nextOffset:40});
 const html=renderToStaticMarkup(createElement(QueryClientProvider,{client},createElement(TaskPipelinePage)));
 expect(applicationForPath('/tasks')).toBe('task-pipeline');
 expect(applicationForPath('/tasks/external-run')).toBe('tasks');
 expect(launcherApplications.some(app=>app.id==='task-pipeline')).toBe(true);
 expect(SHARED_DESKTOP_OWNER_ONLY_APPS).toContain('task-pipeline');
 for(const word of ['role="search"','value="interrupted"','Release project','Review the release','이어서 진행','/task-console?session='+sessionId,'Check branch','다음'])expect(html).toContain(word);
});
it('tarsus-task-pipeline: TUI filters, searches, pages and jumps through the owner CLI route',async()=>{
 const call=vi.fn(async()=>({items:[item],nextOffset:40})),go=vi.fn();
 const ctx={paint:painter(false),invalidate:vi.fn(),client:async()=>({call}),go,modal:{prompt:async()=> 'release review',choose:async()=>pipelineStatuses.findIndex(choice=>choice.value==='interrupted')}} as unknown as AppContext;
 const screen=new TaskPipelineScreen(ctx);
 expect(localCommand('/tasks')).toMatchObject({name:'tasks'});
 await screen.key({name:'char',text:'s'});await screen.key({name:'char',text:'/'});
 expect(call.mock.calls.at(-1)).toEqual(['GET','/api/cli/task-pipeline?status=interrupted&q=release+review&offset=0',expect.anything()]);
 expect(screen.render(100,20).lines.join('\n')).toContain('Check branch');
 await screen.key({name:'pagedown'});
 expect(call.mock.calls.at(-1)).toEqual(['GET','/api/cli/task-pipeline?status=interrupted&q=release+review&offset=40',expect.anything()]);
 await screen.key({name:'enter'});expect(go).toHaveBeenCalledWith('chat',{session:sessionId});
});
