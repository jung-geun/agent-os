import {createElement} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {expect,it,vi} from 'vitest';
import {LocalCommandList,stopTaskCommand} from '../../apps/web/src/task-manager-commands.tsx';
it('renders a queued command and uses the existing job or confirmed whole-run stop, never a PID',async()=>{
 const c={sessionId:'conversation',runId:'run1',jobId:'job1',command:'pytest',state:'Waiting: pressure',cpuPercent:null,rssBytes:null};
 const html=renderToStaticMarkup(createElement(LocalCommandList,{view:{limit:1,commands:[c]},notice:()=>{}}));
 expect(html).toContain('Waiting: pressure');expect(html).toContain('pytest');expect(html).toContain('작업 중지');
 const post=vi.fn(async()=>({stopped:true})),ask=vi.fn(()=>false),send=post as typeof import('../../apps/web/src/api.ts').api;
 await stopTaskCommand(c,ask,send);expect(post).toHaveBeenCalledWith('/api/native-agent/sessions/conversation/background/stop',{runId:'run1',jobId:'job1'});expect(ask).not.toHaveBeenCalled();
 const foreground={...c,jobId:null};await stopTaskCommand(foreground,ask,send);expect(post).toHaveBeenCalledTimes(1);
 ask.mockReturnValue(true);await stopTaskCommand(foreground,ask,send);expect(post).toHaveBeenLastCalledWith('/api/native-agent/runs/run1/cancel',{});
});
