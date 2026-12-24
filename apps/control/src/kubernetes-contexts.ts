import {execFile} from 'node:child_process';
import {readdirSync,realpathSync,statSync} from 'node:fs';
import {homedir} from 'node:os';
import {delimiter,join,resolve,sep} from 'node:path';
import {KubeContext} from '@agent-os/contracts/kubernetes';

export type KubernetesContexts = {state:'ready';contexts:string[]}|{state:'missing'|'error';contexts:[]};
export interface KubectlOptions {executable?:string;env?:NodeJS.ProcessEnv;timeoutMs?:number}
export type KubectlResult={state:'ready';stdout:string}|{state:'missing'|'error'};

/** No shell, no request-provided executable/env, no diagnostic forwarding, no persistent stdout. */
export function kubectl(args:string[],options:KubectlOptions={},stdin?:string,maxBuffer=512*1024):Promise<KubectlResult>{
 function run(file:string,argv:string[]):Promise<KubectlResult>{
  return new Promise(resolve=>{
   const child=execFile(file,argv,{env:options.env??process.env,timeout:options.timeoutMs??6500,
    maxBuffer,encoding:'utf8',windowsHide:true,killSignal:'SIGKILL'},(error,stdout)=>{
    resolve(error?{state:(error as NodeJS.ErrnoException).code==='ENOENT'?'missing':'error'}:{state:'ready',stdout});
   });
   child.stdin?.on('error',()=>{});child.stdin?.end(stdin);
  });
 }
 return run(options.executable??'kubectl',args).then(result=>result.state==='missing'&&!options.executable?run('k3s',['kubectl',...args]):result);
}

/** Name discovery only. Never run `config view` or read kubeconfig files in Control. */
export async function discoverKubernetesContexts(options:KubectlOptions={}):Promise<KubernetesContexts>{
 const result=await kubectl(['config','get-contexts','-o','name'],options,undefined,64*1024);
 if(result.state!=='ready')return {state:result.state,contexts:[]};
 const contexts=result.stdout.split('\n').map(line=>line.replace(/\r$/,''));
 if(contexts.at(-1)==='')contexts.pop();
 if(contexts.length>256||contexts.some(name=>!KubeContext.safeParse(name).success)||new Set(contexts).size!==contexts.length)return {state:'error',contexts:[]};
 return {state:'ready',contexts};
}

/**
 * The kubeconfig files kubectl and k3s read on this machine, for the agent's protected paths (the file tools refuse them and the macOS
 * exec sandbox denies them). Existing ones only, as real paths, so a symlinked config is covered at its target. Contents are not read.
 */
export function kubeconfigPaths(env:NodeJS.ProcessEnv=process.env,home=homedir()):string[]{
 const found=new Set<string>();
 const add=(path:string,folder=false)=>{try{const real=realpathSync(path),info=statSync(real);if(folder?info.isDirectory():info.isFile())found.add(real);}catch{}};
 const dir=join(home,'.kube');
 add(dir,true);
 try{for(const name of readdirSync(dir))add(join(dir,name));}catch{}
 for(const path of (env.KUBECONFIG??'').split(delimiter))if(path)add(resolve(path));
 for(const path of ['/etc/rancher/k3s/k3s.yaml','/etc/rancher/rke2/rke2.yaml','/etc/kubernetes/admin.conf','/etc/kubernetes/super-admin.conf'])add(path);
 return [...found].filter(path=>![...found].some(other=>path.startsWith(other+sep)));
}
