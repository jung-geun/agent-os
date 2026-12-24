import {z} from 'zod';

/*
 * Git 소스 (docs/git-sources.md): the Git hosts the owner registered (GitHub, GitLab, Gitea …) so that an agent's plain `git clone`,
 * `git pull` and `git push` authenticate through AgentOS's credential helper. Shared by Control (apps/control/src/git-sources*.ts),
 * the web settings page, the CLI (`agentos git`) and the TUI. Nothing here ever carries a token: a view says only whether one is set.
 * Every field added later must be optional: an older generation of Control reads the same file during a zero-downtime update.
 */

export const gitSourceKinds=['github','github-enterprise','gitlab','gitlab-self','gitea','bitbucket','generic'] as const;
export const GitSourceKind=z.enum(gitSourceKinds);
export type GitSourceKind=z.infer<typeof GitSourceKind>;
/** Which REST API a kind speaks (connection test, PR/MR tool); null: none (git ls-remote only). */
export type GitSourceApi='github'|'gitlab'|'gitea'|'bitbucket'|null;
export interface GitSourceKindInfo {
 label:string;
 /** Fixed host of a hosted service; null when the owner types it (self-hosted). */
 host:string|null;
 api:GitSourceApi;
 /** The API base for a host (no trailing slash); null without an API. */
 apiBase:(host:string)=>string|null;
 /** Basic-auth user name git sends with a token when the owner gave none. */
 tokenUser:string;
 /** Where the owner creates a token, in words. */
 tokenHelp:string;
}
const trimSlash=(value:string)=>value.replace(/\/+$/,'');
export const gitSourceKindInfo:Readonly<Record<GitSourceKind,GitSourceKindInfo>>={
 github:{label:'GitHub',host:'https://github.com',api:'github',apiBase:()=>'https://api.github.com',tokenUser:'x-access-token',tokenHelp:'GitHub › Settings › Developer settings › Personal access tokens (fine-grained 권장: 필요한 저장소만, Contents 읽기/쓰기·Pull requests)'},
 'github-enterprise':{label:'GitHub Enterprise',host:null,api:'github',apiBase:host=>trimSlash(host)+'/api/v3',tokenUser:'x-access-token',tokenHelp:'GitHub Enterprise › Settings › Developer settings › Personal access tokens'},
 gitlab:{label:'GitLab',host:'https://gitlab.com',api:'gitlab',apiBase:()=>'https://gitlab.com/api/v4',tokenUser:'oauth2',tokenHelp:'GitLab › Preferences › Access tokens (read_repository·write_repository, MR 도구는 api) — 프로젝트·그룹 액세스 토큰도 됩니다'},
 'gitlab-self':{label:'자체 호스팅 GitLab',host:null,api:'gitlab',apiBase:host=>trimSlash(host)+'/api/v4',tokenUser:'oauth2',tokenHelp:'GitLab › Preferences › Access tokens (read_repository·write_repository, MR 도구는 api) — 프로젝트·그룹 액세스 토큰도 됩니다'},
 gitea:{label:'Gitea · Forgejo',host:null,api:'gitea',apiBase:host=>trimSlash(host)+'/api/v1',tokenUser:'git',tokenHelp:'Gitea/Forgejo › 설정 › 애플리케이션 › 액세스 토큰 (repository 읽기/쓰기)'},
 bitbucket:{label:'Bitbucket',host:'https://bitbucket.org',api:'bitbucket',apiBase:()=>'https://api.bitbucket.org/2.0',tokenUser:'x-token-auth',tokenHelp:'Bitbucket › 저장소·워크스페이스 액세스 토큰, 또는 앱 비밀번호(사용자 이름 칸에 Bitbucket 사용자 이름)'},
 generic:{label:'일반 Git 호스트',host:null,api:null,apiBase:()=>null,tokenUser:'git',tokenHelp:'호스트가 발급한 HTTPS 토큰 또는 비밀번호'},
};
export const gitSourceAuthMethods=['token','ssh'] as const;
export const GitSourceAuthMethod=z.enum(gitSourceAuthMethods);
export type GitSourceAuthMethod=z.infer<typeof GitSourceAuthMethod>;
export const gitSourceAuthLabels:Readonly<Record<GitSourceAuthMethod,string>>={token:'액세스 토큰 (HTTPS)',ssh:'SSH 키'};
/** Branches a push is treated as protected for unless the owner lists others (the remote's default branch always counts when known). */
export const defaultProtectedBranches=['main','master','release/*'] as const;
/** How many days before a token's expiry the owner is told once. */
export const gitTokenExpiryNoticeDays=7;

export const GitSourceId=z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/);
const Name=z.string().trim().min(1).max(60).regex(/^[^\u0000-\u001f\u007f]+$/,'이름에 제어 문자를 쓸 수 없습니다');
/** An origin: scheme://host[:port], no path, no user, lower-case host. */
const Origin=z.string().trim().min(8).max(300).refine(value=>normalizeGitOrigin(value)!==null,'호스트 주소는 https://호스트[:포트] 형태여야 합니다');
const ApiUrl=z.string().trim().min(8).max(400).refine(value=>{try{const url=new URL(value);return (url.protocol==='https:'||url.protocol==='http:')&&!url.username&&!url.password&&!url.search&&!url.hash;}catch{return false;}},'API 주소는 http(s) 주소여야 합니다');
/** An organisation, group or repository path the token may be used for: `org`, `org/repo`, `group/sub/project` (no leading slash, no ..). */
export const GitScopePath=z.string().trim().min(1).max(200).regex(/^[A-Za-z0-9._~-]+(?:\/[A-Za-z0-9._~-]+)*$/,'허용 범위는 조직·그룹·저장소 경로(org, org/repo)로 적습니다').refine(value=>!value.split('/').some(part=>part==='.'||part==='..'),'허용 범위에 . 이나 .. 은 쓸 수 없습니다');
const Branch=z.string().trim().min(1).max(120).regex(/^[A-Za-z0-9._\/*-]+$/,'브랜치 규칙은 영문·숫자·._-/ 와 * 만 쓸 수 있습니다');
const AbsPath=z.string().trim().min(2).max(1024).regex(/^\/[^\u0000-\u001f\u007f]*$/,'절대 경로여야 합니다');
const Fingerprint=z.string().regex(/^SHA256:[A-Za-z0-9+/]{43}$/);
const UserName=z.string().trim().min(1).max(100).regex(/^[A-Za-z0-9._@+-]+$/,'사용자 이름은 영문·숫자·._@+- 만 쓸 수 있습니다');

/** scheme://host[:port] of a host address the owner typed (a bare host gets https); null when it is not one. */
export function normalizeGitOrigin(value:string):string|null{
 const text=value.trim();
 let url:URL;
 try{url=new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text)?text:'https://'+text);}catch{return null;}
 if(url.protocol!=='https:'&&url.protocol!=='http:')return null;
 if(url.username||url.password||url.search||url.hash||(url.pathname!=='/'&&url.pathname!==''))return null;
 if(!url.hostname||!/^[a-z0-9.\-[\]:]+$/i.test(url.hostname))return null;
 return url.protocol+'//'+url.host.toLowerCase();
}

export const GitSourceStatus=z.object({
 ok:z.boolean(),checkedAt:z.string(),
 /** How it was checked. */
 via:z.enum(['api','ls-remote','ssh']).optional(),
 login:z.string().max(200).nullable().optional(),
 /** Token scopes when the host reports them (GitHub classic tokens, GitLab). */
 tokenScopes:z.array(z.string().max(80)).max(60).nullable().optional(),
 /** Token expiry (ISO date or time) when the host reports it. */
 expiresAt:z.string().max(40).nullable().optional(),
 /** Korean reason of a failure. */
 error:z.string().max(400).nullable().optional(),
 code:z.string().max(40).nullable().optional(),
}).loose();
export type GitSourceStatus=z.infer<typeof GitSourceStatus>;

/** What every surface shows of a source. No secret: `hasToken` and the kind of reference only; of an SSH key the public half only. */
export const GitSourceView=z.object({
 id:GitSourceId,name:z.string(),kind:GitSourceKind,kindLabel:z.string(),
 host:z.string(),insecureHttp:z.boolean(),apiUrl:z.string().nullable(),
 method:GitSourceAuthMethod,username:z.string().nullable(),
 hasToken:z.boolean(),tokenRef:z.enum(['env','file','keychain','op']).nullable(),
 ssh:z.object({keySource:z.enum(['generated','path']),keyPath:z.string().nullable(),publicKey:z.string().nullable(),keyFingerprint:z.string().nullable(),user:z.string(),port:z.number().int(),hostname:z.string(),hostKeyFingerprint:z.string().nullable(),hostKeyType:z.string().nullable()}).nullable(),
 scopes:z.array(z.string()),protectedBranches:z.array(z.string()),allowDevHosts:z.boolean(),caBundle:z.string().nullable(),memo:z.string(),
 /** Usable by the credential helper now (a token or key is set, an SSH host key is pinned). */
 usable:z.boolean(),
 /** The token came from a sign-in (git-login.ts): when it ends, and whether AgentOS renews it by itself. Null: a pasted token. */
 oauth:z.object({expiresAt:z.string().nullable(),refreshable:z.boolean()}).nullable().optional(),
 /** Why it is not usable, in Korean; null when it is. */
 problem:z.string().nullable(),
 status:GitSourceStatus.nullable(),lastUsedAt:z.string().nullable(),addedAt:z.string(),updatedAt:z.string(),
}).loose();
export type GitSourceView=z.infer<typeof GitSourceView>;
/** The status code of a test that ended because the host's SSH key is not the pinned one (or the pinned one is gone from this computer). */
export const gitHostKeyRefused='ssh_host_key_mismatch';
/** Whether the owner has to look at an SSH source's host key: none is pinned yet, or the last test found another one. Its card offers the fix. */
export function gitHostKeyTrouble({ssh,status}:Pick<GitSourceView,'ssh'|'status'>):'missing'|'changed'|null{
 if(!ssh)return null;
 return !ssh.hostKeyFingerprint?'missing':status?.code===gitHostKeyRefused?'changed':null;
}

/** One use of a source by the credential helper or a tool. Never a secret; the path is the repository path only. */
export const GitSourceAudit=z.object({
 at:z.string(),source:z.string().nullable(),host:z.string().max(300),path:z.string().max(300).nullable().optional(),
 /** get: git asked for the credential; store: the host accepted it; erase: the host refused it; api: a repo_review call; test: a connection test; push: a push command passed the call guard. */
 action:z.enum(['get','store','erase','api','test','push']),
 /** The git operation when it could be told (추정: read from the calling process), e.g. clone, fetch, pull, push, ls-remote. */
 operation:z.string().max(40).nullable().optional(),
 outcome:z.enum(['granted','denied','ok','failed']),
 reason:z.string().max(200).nullable().optional(),
 sessionId:z.string().max(80).nullable().optional(),runId:z.string().max(80).nullable().optional(),role:z.string().max(20).nullable().optional(),
}).loose();
export type GitSourceAudit=z.infer<typeof GitSourceAudit>;

export const GitSourceList=z.object({items:z.array(GitSourceView),recent:z.array(GitSourceAudit),helper:z.object({active:z.boolean(),note:z.string().nullable()}).loose()}).loose();
export type GitSourceList=z.infer<typeof GitSourceList>;

const common={
 name:Name,host:Origin.optional(),apiUrl:ApiUrl.nullable().optional(),
 /** Plain http is refused unless the owner says so (a token would cross the network unencrypted). */
 allowInsecureHttp:z.boolean().optional(),
 username:UserName.nullable().optional(),
 scopes:z.array(GitScopePath).max(50).optional(),protectedBranches:z.array(Branch).max(30).optional(),
 allowDevHosts:z.boolean().optional(),caBundle:AbsPath.nullable().optional(),memo:z.string().max(500).optional(),
 /** token: the value (stored in AgentOS's private folder) or a SecretRef (keychain:service/account, op://…, env:NAME, file:/abs/path). */
 token:z.string().min(1).max(4096).regex(/^[^\u0000-\u001f\u007f]+$/,'토큰에 제어 문자·줄바꿈을 쓸 수 없습니다').optional(),
 /** ssh: `generated` (AgentOS makes an ed25519 pair and shows the public key) or `path` (an existing private key file, referenced only). */
 keySource:z.enum(['generated','path']).optional(),keyPath:AbsPath.optional(),sshUser:UserName.optional(),sshPort:z.number().int().min(1).max(65535).optional(),
 /** ssh: the host key fingerprint the owner saw and confirmed (from POST …/host-key). */
 confirmHostKey:Fingerprint.optional(),
};
export const GitSourceCreate=z.object({...common,id:GitSourceId.optional(),kind:GitSourceKind,method:GitSourceAuthMethod}).strict();
export type GitSourceCreate=z.infer<typeof GitSourceCreate>;
export const GitSourceUpdate=z.object({...common,name:Name.optional()}).strict();
export type GitSourceUpdate=z.infer<typeof GitSourceUpdate>;
export const GitSourceRotate=z.object({token:common.token.unwrap()}).strict();
export const GitSourceTest=z.object({repo:z.string().trim().min(1).max(600).regex(/^[^\s\u0000-\u001f\u007f]+$/,'저장소 주소에 공백을 쓸 수 없습니다').optional()}).strict();
export const GitHostKeyScan=z.object({host:z.string().trim().min(1).max(253).regex(/^[A-Za-z0-9.\-:]+$/),port:z.number().int().min(1).max(65535).optional()}).strict();
export const GitHostKeys=z.object({hostname:z.string(),port:z.number(),keys:z.array(z.object({type:z.string(),fingerprint:z.string()}).loose())}).loose();
export type GitHostKeys=z.infer<typeof GitHostKeys>;
export const GitSourceKey=z.object({publicKey:z.string(),fingerprint:z.string(),created:z.boolean()}).loose();

/** The id a new source gets from its name ("사내 GitLab" → "gitlab-2"…): lower-case letters, digits and dashes. */
export function gitSourceIdFrom(name:string,kind:GitSourceKind,taken:readonly string[]):string{
 const base=(name.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g,'-').replace(/^-+|-+$/g,'').slice(0,32)||kind).replace(/^-+/,'')||'source';
 if(!taken.includes(base))return base;
 for(let n=2;;n++){const id=base.slice(0,36)+'-'+n;if(!taken.includes(id))return id;}
}

/** Whether a repository path (`org/repo`, with or without `.git`) is inside the allowed scopes; an empty list allows every path. */
export function gitPathAllowed(scopes:readonly string[],path:string|null|undefined):boolean{
 if(!scopes.length)return true;
 if(!path)return false;
 const clean=path.replace(/^\/+/,'').replace(/\/+$/,'').replace(/\.git$/i,'').toLowerCase();
 if(!clean||clean.split('/').some(part=>part===''||part==='.'||part==='..'))return false;
 return scopes.some(scope=>{const want=scope.replace(/\.git$/i,'').toLowerCase();return clean===want||clean.startsWith(want+'/');});
}
/** Whether `branch` matches one of the protected rules (`release/*` covers everything under release/). */
export function gitBranchProtected(rules:readonly string[],branch:string):boolean{
 const name=branch.replace(/^refs\/heads\//,'');
 return rules.some(rule=>{
  if(!rule.includes('*'))return rule===name;
  return new RegExp('^'+rule.split('*').map(part=>part.replace(/[.+?^${}()|[\]\\]/g,'\\$&')).join('.*')+'$').test(name);
 });
}

/**
 * What a remote URL points at: an http(s) origin and repository path, or an SSH host (ssh://[user@]host[:port]/path and the scp form
 * user@host:path). Null for a local path, file:// or anything else.
 */
export function parseGitRemote(remote:string):{transport:'http'|'ssh';origin:string;hostname:string;port:number|null;path:string;user:string|null}|null{
 const text=remote.trim();
 if(!text||/[\s\u0000-\u001f]/.test(text))return null;
 if(/^https?:\/\//i.test(text)){
  let url:URL;try{url=new URL(text);}catch{return null;}
  return {transport:'http',origin:url.protocol+'//'+url.host.toLowerCase(),hostname:url.hostname.toLowerCase(),port:url.port?Number(url.port):null,path:decodeURIComponent(url.pathname).replace(/^\/+/,''),user:url.username?decodeURIComponent(url.username):null};
 }
 if(/^ssh:\/\//i.test(text)||/^git\+ssh:\/\//i.test(text)){
  let url:URL;try{url=new URL(text.replace(/^git\+ssh:/i,'ssh:'));}catch{return null;}
  return {transport:'ssh',origin:'ssh://'+url.host.toLowerCase(),hostname:url.hostname.toLowerCase(),port:url.port?Number(url.port):null,path:decodeURIComponent(url.pathname).replace(/^\/+/,''),user:url.username?decodeURIComponent(url.username):null};
 }
 if(/^[a-z][a-z0-9+.-]*:\/\//i.test(text))return null;
 const scp=/^(?:([A-Za-z0-9._-]+)@)?([A-Za-z0-9.-]+):(?!\/\/)(.+)$/.exec(text);
 if(scp&&!/^[A-Za-z]$/.test(scp[2]!))return {transport:'ssh',origin:'ssh://'+scp[2]!.toLowerCase(),hostname:scp[2]!.toLowerCase(),port:null,path:scp[3]!.replace(/^\/+/,''),user:scp[1]??null};
 return null;
}
