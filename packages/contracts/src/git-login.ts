import {z} from 'zod';
import {GitHostKeys,GitSourceCreate,GitSourceId,GitSourceView,gitSourceKindInfo} from './git-sources.ts';

/*
 * Git 소스 로그인 (docs/git-sources.md "로그인"): registering GitHub or GitLab the way `gh auth login` does — service, how to sign in
 * (web browser with a one-time code, a pasted token, or the token of the gh/glab CLI), protocol, SSH key, then the key on the account,
 * the host key pinned and a connection test. Shared by Control (apps/control/src/git-sources-login.ts), the web page, `agentos git
 * login` and the TUI. The owner's one-time code is shown; the device code and every token stay inside Control.
 */

export const gitLoginKinds=['github','github-enterprise','gitlab','gitlab-self'] as const;
export const GitLoginKind=z.enum(gitLoginKinds);
export type GitLoginKind=z.infer<typeof GitLoginKind>;
export const gitLoginKindLabels:Readonly<Record<GitLoginKind,string>>={github:'GitHub.com','github-enterprise':'GitHub Enterprise',gitlab:'GitLab.com','gitlab-self':'자체 호스팅 GitLab'};
export const isGitLoginKind=(kind:string):kind is GitLoginKind=>(gitLoginKinds as readonly string[]).includes(kind);
const isGitHub=(kind:GitLoginKind)=>kind==='github'||kind==='github-enterprise';
/** The CLI whose stored token can be imported for a kind. */
export const gitLoginCli=(kind:GitLoginKind):'gh'|'glab'=>isGitHub(kind)?'gh':'glab';

export const gitLoginMethods=['device','token','import'] as const;
export const GitLoginMethod=z.enum(gitLoginMethods);
export type GitLoginMethod=z.infer<typeof GitLoginMethod>;
export const gitLoginProtocols=['ssh','https'] as const;
export const GitLoginProtocol=z.enum(gitLoginProtocols);
export type GitLoginProtocol=z.infer<typeof GitLoginProtocol>;

/**
 * The scopes asked for, no more than the choice needs: over HTTPS the token does git's work (GitHub refuses a push that touches
 * .github/workflows without `workflow`), over SSH it only puts the public key on the account and is then thrown away. GitHub's
 * write:public_key lists and adds keys and cannot delete one (admin:public_key can); GitLab has nothing narrower than api for it.
 */
export function gitLoginScopes(kind:GitLoginKind,protocol:GitLoginProtocol):readonly string[]{
 if(isGitHub(kind))return protocol==='ssh'?['write:public_key']:['repo','workflow'];
 return protocol==='ssh'?['api']:['read_user','read_repository','write_repository'];
}

/** How the owner registers the OAuth app whose client ID the browser sign-in uses (AgentOS ships none, and never borrows gh's or glab's). */
export function gitOAuthAppSetup(kind:GitLoginKind,host?:string):{url:string;steps:readonly string[]}{
 const origin=(gitSourceKindInfo[kind].host??host??(isGitHub(kind)?'https://github.example.com':'https://gitlab.example.com')).replace(/\/+$/,'');
 if(isGitHub(kind)){
  const url=origin+'/settings/applications/new';
  return {url,steps:[
   'GitHub › Settings › Developer settings › OAuth apps › New OAuth App을 엽니다: '+url,
   'Application name에 알아볼 이름(예: AgentOS)을, Homepage URL과 Authorization callback URL에 http://127.0.0.1 을 넣습니다. 코드 로그인은 콜백 주소를 쓰지 않습니다.',
   '"Enable Device Flow"를 켜고 등록합니다.',
   '등록된 앱 화면의 Client ID를 여기에 넣습니다. Client secret은 필요 없으니 만들거나 넣지 마세요.',
  ]};
 }
 const url=origin+'/user_settings/applications';
 return {url,steps:[
  'GitLab › 프로필 편집 › Access › Applications › Add new application을 엽니다: '+url+' (코드 로그인은 GitLab 17.3 이상)',
  'Name에 알아볼 이름(예: AgentOS)을, Redirect URI에 http://127.0.0.1 을 넣습니다. 코드 로그인은 이 주소를 쓰지 않습니다.',
  '"Confidential"을 끄고 Scopes에서 api(SSH 키 등록용)와 read_user·read_repository·write_repository(HTTPS용)를 고릅니다.',
  '저장한 화면의 Application ID를 여기에 넣습니다. Secret은 필요 없습니다.',
 ]};
}

const fields=GitSourceCreate.shape;
export const GitOAuthClientId=z.string().trim().min(8).max(200).regex(/^[A-Za-z0-9._-]+$/,'클라이언트 ID는 영문·숫자·._- 만 쓸 수 있습니다');
/** The client ID of one host's OAuth app; null removes it. Not a secret, but shown to the owner only. */
export const GitOAuthAppSet=z.object({kind:GitLoginKind,host:fields.host,allowInsecureHttp:fields.allowInsecureHttp,clientId:GitOAuthClientId.nullable()}).strict();
export const GitOAuthApp=z.object({kind:GitLoginKind,host:z.string(),clientId:z.string(),updatedAt:z.string()}).loose();
export type GitOAuthApp=z.infer<typeof GitOAuthApp>;

/** One `~/.ssh/*.pub`. The private half is never opened: `usable` says only whether a file with its name exists beside it. */
export const GitLocalKey=z.object({name:z.string(),keyPath:z.string(),type:z.string(),comment:z.string(),fingerprint:z.string(),usable:z.boolean()}).loose();
export type GitLocalKey=z.infer<typeof GitLocalKey>;
export const GitLoginOptions=z.object({apps:z.array(GitOAuthApp),sshKeys:z.array(GitLocalKey)}).loose();
export type GitLoginOptions=z.infer<typeof GitLoginOptions>;

/** The code of a sign-in the host refused for its client ID: the terminal then asks for the ID again. */
export const gitOAuthAppRefused='oauth_app_refused';
export const gitLoginKeyTitle='AgentOS';
export const GitLoginStart=z.object({
 /** Sign in again for a registered source: HTTPS gets a new token, SSH puts its public key on the account. Kind and host are its own. */
 source:GitSourceId.optional(),
 kind:GitLoginKind.optional(),host:fields.host,allowInsecureHttp:fields.allowInsecureHttp,caBundle:fields.caBundle,
 /** Absent only when nothing is signed in to (an SSH key the owner registers by hand). */
 method:GitLoginMethod.optional(),token:fields.token,
 protocol:GitLoginProtocol.optional(),
 key:fields.keySource,keyPath:fields.keyPath,sshUser:fields.sshUser,sshPort:fields.sshPort,
 /** ssh: whether the public key goes on the account. Always said outright, never assumed. */
 upload:z.boolean().optional(),keyTitle:z.string().trim().min(1).max(80).regex(/^[^\u0000-\u001f\u007f]+$/,'키 제목에 제어 문자를 쓸 수 없습니다').optional(),
 name:fields.name.optional(),scopes:fields.scopes,protectedBranches:fields.protectedBranches,allowDevHosts:fields.allowDevHosts,
}).strict().superRefine((value,context)=>{
 const refuse=(path:string,message:string)=>context.addIssue({code:'custom',path:[path],message});
 if(!value.source&&!value.kind)refuse('kind','서비스를 고르세요');
 if(!value.source&&!value.protocol)refuse('protocol','프로토콜(ssh, https)을 고르세요');
 if(!value.source&&value.protocol==='ssh'&&value.upload===undefined)refuse('upload','공개 키를 계정에 올릴지 고르세요');
 if(value.protocol==='https'&&(value.key||value.keyPath||value.upload))refuse('protocol','HTTPS에는 SSH 키 항목을 쓰지 않습니다');
 if(value.key==='path'&&!value.keyPath)refuse('keyPath','쓸 공개 키를 고르세요');
 if(value.method==='token'&&!value.token)refuse('token','토큰이 필요합니다');
 if(value.method!=='token'&&value.token)refuse('token','토큰은 토큰 붙여넣기에서만 받습니다');
 if(!value.method&&(value.source!==undefined||value.protocol==='https'||value.upload))refuse('method','로그인 방법을 고르세요');
});
export type GitLoginStart=z.input<typeof GitLoginStart>;

/**
 * What a check of an SSH host key found. `official`: the host publishes its keys where AgentOS can verify them (github.com over TLS from
 * api.github.com/meta, gitlab.com from its documentation) and they are the ones it offers (match: pinned), are not (mismatch) or could
 * not be read (unavailable); none: the host has no such source, so the owner compares and confirms.
 */
export const GitHostKeyCheck=GitHostKeys.extend({pinned:z.boolean(),official:z.enum(['match','mismatch','unavailable','none']),officialUrl:z.string().nullable(),
 /** The key pinned until now, when it is not the one pinned by this check: the host offers another. */
 previous:z.string().nullable().optional(),source:GitSourceView}).loose();
export type GitHostKeyCheck=z.infer<typeof GitHostKeyCheck>;
export const GitHostKeyPin=z.object({confirm:fields.confirmHostKey}).strict();
export function gitHostKeyAdvice(check:Pick<GitHostKeyCheck,'official'|'officialUrl'|'hostname'|'pinned'|'previous'>):string{
 const before=check.previous&&!check.pinned?' 전에 고정한 지문은 '+check.previous+' 입니다. 서버 키를 바꾼 것이 확실할 때만 고정하세요.':'';
 if(check.official==='match')return '공식 지문과 같습니다 ('+check.officialUrl+').'+(check.previous?' 전에 고정한 키를 이 키로 바꿨습니다.':'');
 if(check.official==='mismatch')return '경고: '+check.hostname+'이(가) 내놓은 호스트 키가 공식 지문과 다릅니다. 연결을 가로채는 중일 수 있어 고정하지 않았습니다. '+check.officialUrl+' 에서 지문을 확인하세요.';
 if(check.official==='unavailable')return '공식 지문을 읽지 못했습니다 ('+check.officialUrl+'). 직접 비교해 같은 것을 고르세요.'+before;
 return '이 호스트는 확인된 공식 지문이 없습니다. 서버 관리자에게 받은 지문과 같은 것을 고르세요.'+before;
}

export const gitLoginStepIds=['sign-in','save','upload','host-key','test'] as const;
export type GitLoginStepId=typeof gitLoginStepIds[number];
export const gitLoginStepLabels:Readonly<Record<GitLoginStepId,string>>={'sign-in':'로그인',save:'저장',upload:'공개 키 등록','host-key':'호스트 키 고정',test:'연결 시험'};
export const gitLoginStepStates={pending:'대기',running:'진행 중',done:'완료',skipped:'건너뜀',action:'확인 필요',failed:'실패'} as const;
export const GitLoginStep=z.object({id:z.enum(gitLoginStepIds),state:z.enum(['pending','running','done','skipped','action','failed']),note:z.string().nullable()}).loose();
export type GitLoginStep=z.infer<typeof GitLoginStep>;
export const GitLoginView=z.object({
 id:z.string(),
 /** waiting: the owner has to enter the code; done: the source is saved (a later step may still have failed); failed/cancelled: nothing was. */
 state:z.enum(['waiting','running','done','failed','cancelled']),
 kind:GitLoginKind,host:z.string(),protocol:GitLoginProtocol,method:GitLoginMethod.nullable(),
 device:z.object({userCode:z.string(),verificationUri:z.string(),expiresAt:z.string()}).nullable(),
 account:z.string().nullable(),steps:z.array(GitLoginStep),
 source:GitSourceView.nullable(),
 /** The keys to compare when the host key could not be verified. */
 hostKeys:GitHostKeyCheck.nullable(),
 error:z.string().nullable(),code:z.string().nullable(),
}).loose();
export type GitLoginView=z.infer<typeof GitLoginView>;
export const gitLoginRunning=(view:Pick<GitLoginView,'state'>)=>view.state==='waiting'||view.state==='running';
