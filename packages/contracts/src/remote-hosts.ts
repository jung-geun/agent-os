import {z} from 'zod';

/** SSH alias names an owner may approve. No leading dash, whitespace, shell metacharacters, '@' or ':'. */
export const SshAlias=z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$/,'SSH 별칭은 영문·숫자로 시작하고 영문·숫자·._- 만 사용할 수 있습니다');
export const SshUser=z.string().regex(/^[A-Za-z_][A-Za-z0-9_.-]{0,31}$/,'SSH 사용자 이름 형식이 올바르지 않습니다');
const label=/^(?!-)[A-Za-z0-9-]{1,63}(?<!-)$/;
/** DNS name, IPv4 literal or bare IPv6 literal (brackets removed). Never starts with '-'. */
export const SshHostName=z.string().min(1).max(253).refine(value=>value.split('.').every(part=>label.test(part))||/^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/.test(value)||/^[0-9A-Fa-f:]{2,39}$/.test(value)&&value.includes(':'),'호스트 이름 또는 IP 주소 형식이 올바르지 않습니다');
export const SshPort=z.number().int().min(1).max(65535);
export const SshFingerprint=z.string().regex(/^SHA256:[A-Za-z0-9+/]{43}$/,'SHA256 호스트 키 지문이 필요합니다');
export const SshHostKeyType=z.enum(['ssh-ed25519','ecdsa-sha2-nistp256','ecdsa-sha2-nistp384','ecdsa-sha2-nistp521','ssh-rsa']);
/** One-off owner target: user@host[:port] or user@[ipv6]:port. */
export function parseSshTarget(value:string){
 const match=/^([^@\s]+)@(\[[0-9A-Fa-f:]+\]|[^:\s[\]]+)(?::([0-9]{1,5}))?$/.exec(value.trim());
 if(!match)throw new Error('user@host[:port] 형식으로 입력하세요');
 return {user:SshUser.parse(match[1]),host:SshHostName.parse(match[2]!.replace(/^\[|\]$/g,'')),port:SshPort.parse(Number(match[3]??22))};
}
export const SshTargetInput=z.string().min(3).max(300).transform((value,ctx)=>{try{return parseSshTarget(value);}catch{ctx.addIssue({code:'custom',message:'user@host[:port] 형식으로 입력하세요'});return z.NEVER;}});
/** Remote argv, never a shell string. Each element is quoted for the POSIX login shell on the remote side. */
export const SshArgv=z.array(z.string().min(1).max(4096).refine(value=>!value.includes('\0'),'NUL 문자는 허용되지 않습니다')).min(1).max(64).refine(argv=>argv.reduce((total,item)=>total+Buffer.byteLength(item),0)<=12_000,'명령 인자 전체 크기가 너무 큽니다');
export const SSH_EXEC_DEFAULT_TIMEOUT=30_000,SSH_EXEC_MAX_TIMEOUT=120_000,SSH_EXEC_DEFAULT_OUTPUT=64*1024,SSH_EXEC_MAX_OUTPUT=1024*1024;
export const SshExecInput=z.object({alias:SshAlias,argv:SshArgv,timeoutMs:z.number().int().min(1000).max(SSH_EXEC_MAX_TIMEOUT).default(SSH_EXEC_DEFAULT_TIMEOUT),maxOutput:z.number().int().min(1024).max(SSH_EXEC_MAX_OUTPUT).default(SSH_EXEC_DEFAULT_OUTPUT)}).strict();
export type SshExecInput=z.infer<typeof SshExecInput>;
export const SshHostKey=z.object({type:SshHostKeyType,key:z.string().regex(/^[A-Za-z0-9+/]{40,8192}={0,2}$/),fingerprint:SshFingerprint}).strict();
/** Owner-approved, non-secret SSH host record. hostKey is the pinned PUBLIC host key, never a private key. */
export const SshHostConfiguration=z.object({kind:z.literal('ssh'),alias:SshAlias,label:z.string().trim().min(1).max(100),user:SshUser,host:SshHostName,port:SshPort,source:z.enum(['config','manual']),hostKey:SshHostKey,
 /** How agent runs authenticate to this host: absent = the host user's ssh-agent/keys; 'agentos-key' = AgentOS's own key (remote VMs AgentOS created). */
 auth:z.enum(['host-user','agentos-key']).optional()}).strict();
export type SshHostConfiguration=z.infer<typeof SshHostConfiguration>;
/** Owner first-contact request. Registration re-scans and pins only the explicitly confirmed fingerprint. */
export const SshHostScanInput=z.union([z.object({alias:SshAlias}).strict(),z.object({target:SshTargetInput,alias:SshAlias}).strict()]);
export const SshHostRegisterInput=z.union([
 z.object({alias:SshAlias,label:z.string().trim().min(1).max(100).optional(),confirmFingerprint:SshFingerprint}).strict(),
 z.object({target:SshTargetInput,alias:SshAlias,label:z.string().trim().min(1).max(100).optional(),confirmFingerprint:SshFingerprint}).strict(),
]);
export const SshHostRemoveInput=z.object({confirm:SshAlias}).strict();

/** Main-agent actions over the standalone control channel. Destinations are owner-approved aliases or server-derived candidates only. */
export const ProposalCandidateId=z.string().regex(/^[a-f0-9]{64}$/);
export const RemoteAgentAction=z.discriminatedUnion('action',[
 z.object({action:z.literal('ssh_hosts')}).strict(),
 SshExecInput.extend({action:z.literal('ssh_exec')}).strict(),
 z.object({action:z.literal('agent_candidates')}).strict(),
 z.object({action:z.literal('propose_connection'),candidateId:ProposalCandidateId,reason:z.string().trim().min(1).max(500).optional()}).strict(),
]);
/** token/allowInsecureLan are typed by the OWNER at approval, and only for ssh-host candidates (a new remote agent); agents never supply them. */
export const ProposalDecision=z.object({decision:z.enum(['approve','reject']),fingerprint:ProposalCandidateId,token:z.string().min(1).max(4096).regex(/^[\x21-\x7e]+$/).optional(),allowInsecureLan:z.boolean().optional()}).strict();
/** Fixed OpenClaw Gateway default port (also the ~/.openclaw discovery default). */
export const OPENCLAW_DEFAULT_PORT=18789;
