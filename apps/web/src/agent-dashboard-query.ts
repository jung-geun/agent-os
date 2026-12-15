import {NativeDashboard} from '@agent-os/contracts/native-dashboard';
import {api} from './api.ts';

/** The dashboard polls every 15 s (the dashboard screen and the notification watcher share this query). */
export const dashboardPollMs=15_000;
export const agentDashboardQuery=()=>({
 queryKey:['native-agent','dashboard'] as const,
 queryFn:async()=>NativeDashboard.parse(await api('/api/native-agent/dashboard?tzOffset='+new Date().getTimezoneOffset())),
 refetchInterval:dashboardPollMs,refetchOnWindowFocus:false,retry:false,staleTime:dashboardPollMs/2,
});
