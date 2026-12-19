import {useMutation,useQuery,useQueryClient} from '@tanstack/react-query';
import {McpAlwaysLoad} from '@agent-os/contracts/mcp-servers';
import {api} from './api.ts';
import {errorText} from './format.ts';

/*
 * "항상 불러오기" of one MCP server (설정 → MCP 서버 › 편집): by default the agent finds a server's tools with tool_search when a task
 * needs them, and no definition is sent before; switched on, every run starts with this server's tools. Saved at once on its own
 * route (apps/control/src/mcp-servers.ts), apart from the server form, so the server view stays as older generations read it.
 */
export const mcpAlwaysLoadKey=['mcp-servers','always-load'] as const;

export function McpAlwaysLoadSwitch({serverId,disabled}:{serverId:string;disabled?:boolean}){
 const client=useQueryClient();
 const state=useQuery({queryKey:mcpAlwaysLoadKey,queryFn:async()=>McpAlwaysLoad.parse(await api('/api/mcp-servers/always-load'))});
 const save=useMutation({retry:false,mutationFn:async(alwaysLoad:boolean)=>McpAlwaysLoad.parse(await api('/api/mcp-servers/'+serverId+'/always-load',{alwaysLoad},'PUT')),
  onSuccess:saved=>{client.setQueryData(mcpAlwaysLoadKey,saved);}});
 const on=state.data?.servers.includes(serverId)??false;
 return <>
  <label className="mcp-check"><input type="checkbox" checked={on} disabled={disabled||!state.data||save.isPending} onChange={event=>save.mutate(event.target.checked)}/>항상 불러오기: 모든 실행이 이 서버의 도구를 처음부터 받습니다 (끄면 에이전트가 필요할 때 tool_search로 찾아 불러와 프롬프트가 작아집니다; 바로 저장)</label>
  {(save.error??state.error)&&<p className="mcp-notice is-error" role="alert">{errorText(save.error??state.error)}</p>}
 </>;
}
