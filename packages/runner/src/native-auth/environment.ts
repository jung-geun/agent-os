import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { chmod, lstat, mkdir, open, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { SpawnOptions, SpawnedProcess } from '@anthropic-ai/claude-agent-sdk';

export type NativeHarness='claude'|'codex';
export const nativeExecutable={claude:'/usr/local/libexec/agent-os/claude',codex:'/usr/local/libexec/agent-os/codex/bin/codex'} as const;
export const claudeSubscriptionSettings={forceLoginMethod:'claudeai',enabledPlugins:{},disableClaudeAiConnectors:true,disableBundledSkills:true,syncClaudeAiSkills:false,syncClaudeAiPlugins:false,autoMemoryEnabled:false,enableAllProjectMcpServers:false} as const;
export const codexSubscriptionConfig='forced_login_method = "chatgpt"\n[analytics]\nenabled = false\n[otel]\nexporter = "none"\nmetrics_exporter = "none"\nlog_user_prompt = false\n';
/** Fixed supervisor-managed CA locations; never inherit owner/proxy settings. */
export async function nativeTrustEnvironment():Promise<Record<string,string>>{
 // The qualified supervisor's /run material is UID1000, mode0444 and
 // Landlock-protected; its parent is root-owned. Do not infer immutability
 // from UID alone. Opening for write below never truncates or writes bytes.
 const layouts=[{directory:'/run/openshell-supervisor-ca/material',parent:'/run/openshell-supervisor-ca',ca:'/run/openshell-supervisor-ca/material/ca.crt',bundle:'/run/openshell-supervisor-ca/material/ca-bundle.crt'},{directory:'/etc/openshell-tls',parent:'/etc',ca:'/etc/openshell-tls/openshell-ca.pem',bundle:'/etc/openshell-tls/ca-bundle.pem'}];
 for(const {directory,parent,ca,bundle} of layouts){
  try{
   const ancestor=await lstat(parent);if(!ancestor.isDirectory()||ancestor.isSymbolicLink()||ancestor.uid!==0||(ancestor.mode&0o022)!==0)throw new Error('Untrusted OpenShell TLS parent');
   for(const path of [directory,ca,bundle]){const info=await lstat(path);if(info.isSymbolicLink()||![0,1000].includes(info.uid)||(info.mode&0o022)!==0||(path!==directory&&(!info.isFile()||(info.mode&0o222)!==0)))throw new Error('Untrusted OpenShell TLS material');}
   for(const path of [ca,bundle]){let writable;try{writable=await open(path,'r+');}catch(error){if(error instanceof Error&&'code'in error&&['EACCES','EPERM','EROFS'].includes(String(error.code)))continue;throw error;}await writable.close();throw new Error('OpenShell TLS material must be write-protected');}
  }catch(error){if(error instanceof Error&&'code'in error&&error.code==='ENOENT')continue;throw error;}
  return {NODE_EXTRA_CA_CERTS:ca,DENO_CERT:ca,SSL_CERT_FILE:bundle,REQUESTS_CA_BUNDLE:bundle,CURL_CA_BUNDLE:bundle,GIT_SSL_CAINFO:bundle};
 }
 return {};
}
export async function nativeEnvironment(stateDir:string,harness:NativeHarness):Promise<Record<string,string>>{
 const home=join(stateDir,'home'),store=join(stateDir,harness);
 for(const directory of [stateDir,home,store]){await mkdir(directory,{recursive:true,mode:0o700});await chmod(directory,0o700);}
 return {HOME:home,PATH:'/usr/local/bin:/usr/bin:/bin',LANG:'C.UTF-8',TMPDIR:'/tmp',SHELL:'/bin/bash',BROWSER:'/bin/false',DISABLE_TELEMETRY:'1',DO_NOT_TRACK:'1',DOCKER_HOST:'unix:///sandbox/work/state/docker.sock',DOCKER_BUILDKIT:'0',...await nativeTrustEnvironment(),...(harness==='claude'?{CLAUDE_CONFIG_DIR:store,CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:'1',CLAUDE_CODE_DISABLE_AUTO_MEMORY:'1',CLAUDE_CODE_DISABLE_BACKGROUND_TASKS:'1'}:{CODEX_HOME:store})};
}
export async function subscriptionEnvironment(stateDir:string,harness:NativeHarness):Promise<Record<string,string>>{
 const env=await nativeEnvironment(stateDir,harness);
 const path=join(stateDir,harness,harness==='claude'?'settings.json':'config.toml');
 await writeFile(path,harness==='claude'?JSON.stringify(claudeSubscriptionSettings):codexSubscriptionConfig,{mode:0o600});await chmod(path,0o600);
 return env;
}
/** Explicit spawn allowlist, including only the pinned SDK's protocol flags. */
export function isolatedClaudeSpawn(env:Record<string,string>,onSpawn?:(child:ChildProcessWithoutNullStreams)=>void){
 const sdkEnv={...env,CLAUDE_CODE_ENTRYPOINT:'sdk-ts',CLAUDE_AGENT_SDK_VERSION:'0.3.316',CLAUDE_CODE_SDK_READS_SESSION_STATE:'1'};
 return (options:SpawnOptions):SpawnedProcess=>{const child=spawn(process.platform==='linux'?'/usr/local/libexec/agent-os/native-auth-exec':options.command,process.platform==='linux'?[options.command,...options.args]:options.args,{cwd:options.cwd,env:sdkEnv,signal:options.signal,stdio:['pipe','pipe','pipe'],shell:false});onSpawn?.(child);return child;};
}
export async function secureNativeCredentials(stateDir:string,harness:NativeHarness):Promise<void>{
 // Change permissions without reading, copying, or parsing CLI-owned secrets.
 for(const name of harness==='claude'?['.credentials.json']:['auth.json']){
  try{await chmod(join(stateDir,harness,name),0o600);}catch(error){if(!(error instanceof Error&&'code'in error&&error.code==='ENOENT'))throw error;}
 }
}
