import {StdioServerTransport} from '@modelcontextprotocol/sdk/server/stdio.js';
import {createAppleHomeServer,DEFAULT_TIMEOUT_MS} from './apple-home-core.ts';

/*
 * Apple Home (Shortcuts) MCP server over stdio. Environment: AGENTOS_SHORTCUTS_FOLDER limits the visible/runnable Shortcuts
 * folder; AGENTOS_SHORTCUTS_TIMEOUT_MS sets the default run time limit.
 */
const timeout=Number(process.env.AGENTOS_SHORTCUTS_TIMEOUT_MS);
const server=createAppleHomeServer({
 folder:process.env.AGENTOS_SHORTCUTS_FOLDER,
 defaultTimeoutMs:Number.isFinite(timeout)&&timeout>=1000?timeout:DEFAULT_TIMEOUT_MS,
});
await server.connect(new StdioServerTransport());
