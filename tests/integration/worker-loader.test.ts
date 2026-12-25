import {execFileSync,spawnSync} from 'node:child_process';
import {mkdirSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {afterAll,describe,expect,it} from 'vitest';
import {computerMcpConfiguration} from '../../scripts/agentos-computer-mcp.ts';

/*
 * A release bundle (install.sh, agentos switch-install) puts AgentOS under <home>/releases/<v>/lib/node_modules/@agentos-ai/agentos.
 * Node refuses to strip TypeScript types under node_modules (ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING), so a process started
 * with --experimental-transform-types exits at once: in 0.1.6 every model request of a bundle install failed with
 * provider_worker_stopped. The provider worker and the computer MCP server are started with tsx's ESM loader instead (only the ESM
 * hooks: tsx's CommonJS hook breaks OpenClaw's plugin loading).
 */
const root=mkdtempSync(join(tmpdir(),'agentos-loader-'));
afterAll(()=>rmSync(root,{recursive:true,force:true}));
const tsxEsm=import.meta.resolve('tsx/esm');

describe('TypeScript entry points under node_modules (bundle installs)',()=>{
 const file=join(root,'node_modules','@agentos-ai','agentos','probe.ts');
 mkdirSync(join(root,'node_modules','@agentos-ai','agentos'),{recursive:true});
 // Like the bundle's package.json: an ESM package, so tsx's ESM hooks (not Node's CommonJS loader) compile its .ts files.
 writeFileSync(join(root,'node_modules','@agentos-ai','agentos','package.json'),JSON.stringify({name:'@agentos-ai/agentos',type:'module'}));
 writeFileSync(file,"const answer:number=41+1;\ninterface Unused {a:string}\nconsole.log('loaded '+answer);\n");

 it('runs with tsx/esm, where Node type stripping refuses',()=>{
  expect(execFileSync(process.execPath,['--import',tsxEsm,'--disable-warning=ExperimentalWarning',file],{encoding:'utf8'}).trim()).toBe('loaded 42');
  const stripped=spawnSync(process.execPath,['--experimental-transform-types','--disable-warning=ExperimentalWarning',file],{encoding:'utf8'});
  expect(stripped.status).not.toBe(0);
  expect(stripped.stderr).toMatch(/ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING/);
 });

 it('the provider worker and the computer MCP server are started with tsx/esm, not type stripping',()=>{
  const providers=readFileSync(fileURLToPath(new URL('../../packages/providers/src/index.ts',import.meta.url)),'utf8');
  const fork=/fork\(new URL\(compiled \? '\.\/worker\.js' : '\.\/worker\.ts'[^\n]*/.exec(providers)?.[0]??'';
  expect(fork).toContain("'--import', import.meta.resolve('tsx/esm')");
  expect(fork).not.toContain('--experimental-transform-types');
  const args=(computerMcpConfiguration({home:'/agent-os',connectionId:'00000000-0000-4000-8000-000000000000'}).mcp_servers.agentos as {args:string[]}).args;
  expect(args.slice(0,2)).toEqual(['--import',tsxEsm]);
  expect(args).not.toContain('--experimental-transform-types');
 });
});
