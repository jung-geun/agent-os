import {dirname,join,relative} from 'node:path';
import {resolveEntry} from '../../../../scripts/entry-command.ts';
import {fileURLToPath} from 'node:url';

/*
 * MCP servers that ship with AgentOS itself (owner, 2026-12-19: Apple Home has no official MCP server). Each is a small stdio
 * program in this folder, started like any stdio server the owner adds, with the Node AgentOS runs on and the tsx loader it uses
 * (agentos-restart.ts does the same). The connector catalog (mcp-connectors) offers them as one-click entries.
 *
 * Contract between the catalog and the servers: `builtinMcpServers` lists them; `builtinMcpCommand(id)` gives the command and
 * arguments the stdio entry stores. Paths are resolved from this file, so a release in another folder gets its own copy.
 */

export interface BuiltinMcpServer {
 /** Stable id stored in the server entry (never renamed). */
 id:string;
 /** Shown in the catalog. */
 title:string;
 description:string;
 /** File in this folder that runs the server over stdio. */
 entry:string;
 /** Platforms it can run on (process.platform values). */
 platforms:readonly NodeJS.Platform[];
}

export const builtinMcpServers:readonly BuiltinMcpServer[]=[
 {id:'apple-home',title:'Apple Home (단축어)',description:'macOS 단축어로 홈 앱 장면·기기를 실행합니다(Apple 공식 MCP 서버가 없어 AgentOS가 제공).',entry:'apple-home.ts',platforms:['darwin']},
];

const here=dirname(fileURLToPath(import.meta.url));
/** The repository or release root (apps/control/src/mcp-builtin → four levels up). */
const root=join(here,'..','..','..','..');

/** The command and arguments that start a built-in server, or null when it does not exist or cannot run here. */
export function builtinMcpCommand(id:string,options:{node?:string;platform?:NodeJS.Platform}={}):{command:string;args:string[]}|null{
 const server=builtinMcpServers.find(item=>item.id===id);
 if(!server||!server.platforms.includes(options.platform??process.platform))return null;
 return {command:options.node??process.execPath,args:resolveEntry(root,relative(root,join(here,server.entry))).args};
}
