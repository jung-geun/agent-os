import {execFile} from 'node:child_process';
import {readdir} from 'node:fs/promises';
import {parseShell} from './tool-permissions.ts';

/*
 * The setup helper of auto mode (docs/auto-mode.md): drafts `environment` entries from what a project names – the hosts of its git
 * remotes, which well-known files it has, and the names of the programs agents ran. File contents, messages, arguments and outputs are
 * never read, and a name that is not plainly a name is dropped, so nothing in a repository can write a sentence into the owner's list.
 */

const hostName=/^[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?(?::\d{1,5})?$/,pathName=/^[A-Za-z0-9_~][A-Za-z0-9_.~/-]{0,199}$/;
/** `git@host:org/repo.git`, `https://user:pass@host/org/repo` … as host and path, without any credential; null when it is not plain. */
export function remotePlace(url:string):{host:string;path:string}|null{
 const text=url.trim();
 const scp=/^(?:[^@\s/:]+@)?([^\s/:@]+):(?!\/\/)(.+)$/.exec(text);
 let host:string,path:string;
 if(/^[a-z][a-z0-9+.-]*:\/\//i.test(text)){
  try{const parsed=new URL(text);if(!/^(https?|ssh|git):$/.test(parsed.protocol))return null;host=parsed.host;path=parsed.pathname;}catch{return null;}
 }else if(scp){host=scp[1]!;path=scp[2]!;}
 else return null;
 path=path.replace(/^\/+/,'').replace(/\/+$/,'').replace(/\.git$/,'');
 return hostName.test(host)&&pathName.test(path)&&!path.split('/').includes('..')?{host:host.toLowerCase(),path}:null;
}

/** Files whose mere presence says how a project is deployed. */
const clues:readonly [test:RegExp,entry:string][]=[
 [/^(Dockerfile|Containerfile|(docker-)?compose\.ya?ml)$/i,'컨테이너로 실행하는 프로젝트입니다.'],
 [/^(k8s|kubernetes|helm|charts|Chart\.yaml|kustomization\.ya?ml)$/i,'쿠버네티스에 배포하는 프로젝트입니다. 클러스터 변경은 소유자가 네임스페이스를 말했을 때만 합니다.'],
 [/^(terraform|[\w-]+\.tf|pulumi\.ya?ml|cdk\.json|terragrunt\.hcl)$/i,'보호하는 인프라 정의: 이 프로젝트의 인프라 코드. 적용과 삭제는 소유자가 대상을 말했을 때만 합니다.'],
 [/^(\.github|\.gitlab-ci\.yml|Jenkinsfile|\.circleci)$/i,'푸시하면 CI가 실행되는 프로젝트입니다.'],
 [/^(vercel\.json|netlify\.toml|fly\.toml|wrangler\.toml|render\.yaml|Procfile)$/i,'호스팅 서비스에 배포하는 프로젝트입니다. 배포는 소유자가 시켰을 때만 합니다.'],
];
/** Programs that act on something beyond this computer: worth naming in the environment. */
const outside=new Set(['aws','gcloud','gsutil','az','kubectl','helm','terraform','tofu','pulumi','cdk','terragrunt','ansible','ansible-playbook','docker','podman','gh','glab','flyctl','fly','vercel','netlify','wrangler','heroku','doctl','psql','mysql','mongosh','redis-cli','openstack','ceph','ssh','rsync','npm','pnpm','yarn','cargo','twine','jira','sentry-cli']);
/** The program names of command lines (first word of each part), most used first; nothing of their arguments. */
export function commandNamesOf(commands:readonly string[]):string[]{
 const uses=new Map<string,number>();
 for(const command of commands){
  const parsed=parseShell(command);
  if(!parsed.ok)continue;
  for(const segment of parsed.segments){
   const word=segment.words[0];
   if(!word||word.expanded||word.glob)continue;
   const name=word.text.split('/').at(-1)!;
   if(outside.has(name))uses.set(name,(uses.get(name)??0)+1);
  }
 }
 return [...uses].sort((a,b)=>b[1]-a[1]||a[0].localeCompare(b[0])).slice(0,15).map(([name])=>name);
}

const git=(cwd:string,args:readonly string[])=>new Promise<string>(resolve=>{
 execFile('git',[...args],{cwd,timeout:5000,maxBuffer:256*1024,encoding:'utf8',env:{PATH:process.env.PATH??'/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin',HOME:process.env.HOME??'/',GIT_TERMINAL_PROMPT:'0',GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null'}},(error,stdout)=>resolve(error?'':stdout));
});
export async function draftEnvironment(cwd:string,commands:readonly string[]):Promise<{entries:string[];read:string[]}>{
 const entries:string[]=[];
 // `git config` only prints the repository's own settings: it runs no hook and reaches no network.
 const lines=(await git(cwd,['config','--local','--get-regexp','^remote\\..*\\.(url|pushurl)$'])).split('\n').filter(Boolean);
 const places=[...new Map(lines.flatMap(line=>{const place=remotePlace(line.slice(line.indexOf(' ')+1));return place?[[place.host+'/'+place.path,place] as const]:[];})).values()];
 for(const place of places.slice(0,10))entries.push('신뢰하는 저장소: '+place.host+'/'+place.path);
 const names=await readdir(cwd).catch(()=>[] as string[]);
 for(const [test,entry] of clues)if(names.some(name=>test.test(name)))entries.push(entry);
 if(commands.length)entries.push('이 설치에서 자주 쓰는 외부 도구: '+commands.join(', ')+'. 쓴다는 뜻일 뿐, 그 대상을 믿는다는 뜻은 아닙니다.');
 return {entries:entries.slice(0,30),read:['git 원격 '+lines.length+'개','프로젝트 폴더의 파일 이름 '+names.length+'개','에이전트가 실행한 명령의 이름 '+commands.length+'종']};
}
