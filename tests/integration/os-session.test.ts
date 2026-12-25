import {readFile,readdir,stat} from 'node:fs/promises';
import {join,relative} from 'node:path';
import {fileURLToPath} from 'node:url';
import {describe,expect,it} from 'vitest';
import {sourcePatchPathProblem} from '@agent-os/contracts/source-dev';
import {isSupportedNodeRuntime} from '@agent-os/contracts/node-runtime';

// Static checks of the Linux desktop session and OS image (infra/os). The container verification (infra/os/verify.sh)
// installs and validates them on Debian/Fedora; these keep them consistent with the AgentOS code they wrap.
const root=fileURLToPath(new URL('../../',import.meta.url));
const os=join(root,'infra/os');
const read=(path:string)=>readFile(join(os,path),'utf8');
async function files(dir:string):Promise<string[]>{
 const out:string[]=[];
 for(const entry of await readdir(dir,{withFileTypes:true})){
  const path=join(dir,entry.name);
  if(entry.isDirectory()){if(entry.name!=='output')out.push(...await files(path));}else out.push(path);
 }
 return out;
}

describe('AgentOS Linux session (infra/os/session)',()=>{
 it('runs the same supervisor command as the macOS LaunchAgent',async()=>{
  const wrapper=await read('session/agentos-service'),{supervisorArgumentsFor}=await import('../../scripts/services.ts');
  expect(supervisorArgumentsFor('/app','/home/x','/node')).toEqual(['/node','--import','/app/node_modules/tsx/dist/loader.mjs','/app/scripts/agent-os.ts','up','--foreground','--home','/home/x']);
  expect(wrapper).toContain('--import "$loader" "$app/scripts/agent-os.ts" up --foreground --home "$AGENT_OS_HOME"');
  expect(wrapper).toContain('loader="$app/node_modules/tsx/dist/loader.mjs"');
 });
 it('is a user unit that never force-kills owned work and does not restart on configuration errors',async()=>{
  const unit=await read('session/agentos.service');
  expect(unit).toMatch(/^ExecStart=@LIBEXECDIR@\/agentos\/agentos-service$/m);
  expect(unit).toMatch(/^KillMode=process$/m);
  expect(unit).toMatch(/^RestartPreventExitStatus=78$/m);
  expect(unit).toMatch(/^UMask=0077$/m);
  expect(unit).toMatch(/^WantedBy=default\.target$/m);
 });
 it('opens the default local Control origin and enforces the AgentOS Node floor',async()=>{
  const [env,config,wrapper]=await Promise.all([read('session/session.env'),readFile(join(root,'apps/control/src/config.ts'),'utf8'),read('session/agentos-service')]);
  const port=/controlPort:z\.number\(\)\.int\(\)\.min\(1\)\.max\(65535\)\.default\((\d+)\)/.exec(config)?.[1];
  expect(port).toBeDefined();
  expect(env).toMatch(new RegExp('^AGENTOS_URL=http://127\\.0\\.0\\.1:'+port+'/$','m'));
  // The wrapper refuses below 24.22.1 in the 24 line, the same floor as requireSupportedNodeRuntime.
  expect(wrapper).toContain('"$major" != 24');expect(wrapper).toContain('"$minor" -lt 22');expect(wrapper).toContain('"$patch" -lt 1');
  expect(isSupportedNodeRuntime('24.22.0')).toBe(false);expect(isSupportedNodeRuntime('24.22.1')).toBe(true);
 });
 it('offers both Wayland sessions with installed paths and executable scripts',async()=>{
  for(const [file,compositor] of [['agentos.desktop','cage'],['agentos-labwc.desktop','labwc']] as const){
   const text=await read('session/'+file);
   expect(text).toMatch(/^\[Desktop Entry\]$/m);
   expect(text).toContain('Exec=@LIBEXECDIR@/agentos/agentos-session '+compositor+'\n');
   expect(text).toContain('TryExec='+compositor+'\n');
  }
  for(const script of ['agentos-session','agentos-browser','agentos-service','install.sh'])expect((await stat(join(os,'session',script))).mode&0o111).not.toBe(0);
  const install=await read('session/install.sh');
  expect(install).toContain('for script in agentos-session agentos-browser agentos-service; do');
  for(const name of ['agentos-env','agentos.service','agentos.desktop','agentos-labwc.desktop','session.env','boot.html','labwc/rc.xml','labwc/environment','greetd-config.toml'])expect(install).toContain('"$src/'+name+'"');
 });
 it('boot screen script compiles and only follows http(s) targets',async()=>{
  const html=await read('session/boot.html');
  const script=/<script>([\s\S]*)<\/script>/.exec(html)?.[1];
  expect(script).toBeDefined();
  expect(()=>new Function(script!)).not.toThrow();
  expect(script).toContain("target.protocol!=='http:'&&target.protocol!=='https:'");
  expect(script).not.toMatch(/innerHTML/);
 });
});

describe('AgentOS OS image (infra/os/image)',()=>{
 it('builds on bootc, installs the session with install.sh and lints the result',async()=>{
  const file=await read('image/Containerfile');
  expect(file).toMatch(/^FROM quay\.io\/fedora\/fedora-bootc:\$\{FEDORA_VERSION\}$/m);
  expect(file).toContain('sh /tmp/agentos-session/install.sh --prefix /usr');
  expect(file).toMatch(/systemctl enable agentos\.service /);
  expect(file).toMatch(/^RUN bootc container lint/m);
 });
 it('every infra/os file is something an AgentOS upgrade plan may carry',async()=>{
  const problems=(await files(os)).map(path=>relative(root,path)).map(path=>[path,sourcePatchPathProblem(path,'create',[])]).filter(([,problem])=>problem);
  expect(problems).toEqual([]);
 });
});
