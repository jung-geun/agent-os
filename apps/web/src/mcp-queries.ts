import type {QueryClient} from '@tanstack/react-query';
import {McpConnectorList} from '@agent-os/contracts/mcp-connectors';
import {McpServerList} from '@agent-os/contracts/mcp-servers';
import {api} from './api.ts';

/** The queries of 도구·스킬 › MCP 서버 shared by its parts (mcp-servers.tsx, mcp-server-parts.tsx, mcp-connectors.tsx, mcp-connector-modal.tsx). */
export const mcpServersKey=['mcp-servers'] as const;
export const mcpConnectorsKey=['mcp-connectors'] as const;
/** The GitHub MCP Registry catalog (mcp-registry.tsx); its entries show which servers reach them. */
export const mcpRegistryKey=['mcp-registry'] as const;
export const mcpServersQuery={queryKey:mcpServersKey,queryFn:async()=>McpServerList.parse(await api('/api/mcp-servers')),refetchInterval:15_000};
export const mcpConnectorsQuery={queryKey:mcpConnectorsKey,queryFn:async()=>McpConnectorList.parse(await api('/api/mcp-connectors')),refetchInterval:15_000};
/** After a change to a server: both lists (the connector cards show their servers' state too). */
export const refreshMcp=(client:QueryClient)=>Promise.all([client.invalidateQueries({queryKey:mcpServersKey}),client.invalidateQueries({queryKey:mcpConnectorsKey}),client.invalidateQueries({queryKey:mcpRegistryKey})]);
