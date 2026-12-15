import {z} from 'zod';

/*
 * Remote access to the AgentOS web console (apps/control/src/remote-access.ts, apps/web/src/remote-access.tsx).
 *
 * Shared between Control and the web console: the owner's trusted-proxy settings, the public origin and the status view.
 */

/** A Tailscale login or Cloudflare Access email the owner allows to sign in as the owner through a trusted proxy. */
export const RemoteIdentity=z.string().trim().toLowerCase().min(3).max(320).regex(/^[^\s@,;<>"]+@[^\s@,;<>"]+$/,'이메일 또는 Tailscale 로그인(user@provider) 형식이어야 합니다.');
/** The Cloudflare Zero Trust team name: `myteam` of https://myteam.cloudflareaccess.com (the full host is accepted and shortened). */
export const CloudflareTeam=z.string().trim().toLowerCase().transform(value=>value.replace(/^https:\/\//,'').replace(/\/+$/,'').replace(/\.cloudflareaccess\.com$/,'')).pipe(z.string().regex(/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/,'Cloudflare 팀 이름은 영문 소문자·숫자·하이픈입니다 (예: myteam).'));
/** The Access application's AUD tag (Zero Trust → Access → Applications → 개요). */
export const CloudflareAudience=z.string().trim().regex(/^[A-Za-z0-9]{16,128}$/,'AUD 태그는 16~128자의 영문·숫자입니다.');
/** The machine's MagicDNS name (`mac.tail1234.ts.net`); a trailing dot is dropped. */
export const TailscaleHost=z.string().trim().toLowerCase().transform(value=>value.replace(/\.$/,'')).pipe(z.string().max(253).regex(/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+ts\.net$/,'Tailscale MagicDNS 이름(…ts.net)이어야 합니다.'));

export const RemoteAccessConfig=z.object({
 /** Trust `Tailscale-User-Login` from `tailscale serve` (loopback peer, *.ts.net host, verified Tailscale process). `host` pins the MagicDNS name; null = the detected one. */
 tailscale:z.object({trustIdentity:z.boolean(),host:TailscaleHost.nullable()}).strict(),
 /** Trust Cloudflare Access: the `Cf-Access-Jwt-Assertion` JWT is verified against the team's keys and the application's AUD tag. */
 cloudflare:z.object({trustIdentity:z.boolean(),team:CloudflareTeam.nullable(),audience:CloudflareAudience.nullable()}).strict()
  .refine(value=>!value.trustIdentity||(value.team!==null&&value.audience!==null),'Cloudflare Access 신원을 믿으려면 팀 이름과 AUD 태그가 필요합니다.'),
 /** Logins and emails that are signed in as the owner. Empty = nobody (the headers are then only refused). */
 allowlist:z.array(RemoteIdentity).max(20).transform(items=>[...new Set(items)]),
}).strict().refine(value=>!(value.tailscale.trustIdentity||value.cloudflare.trustIdentity)||value.allowlist.length>0,'신원을 믿는 방식을 켜려면 허용할 로그인/이메일을 하나 이상 넣으세요.');
export type RemoteAccessConfig=z.infer<typeof RemoteAccessConfig>;
export const defaultRemoteAccessConfig:RemoteAccessConfig={tailscale:{trustIdentity:false,host:null},cloudflare:{trustIdentity:false,team:null,audience:null},allowlist:[]};

/** The console's public origin: an https origin without path, query, fragment or credentials. Returns `https://host[:port]`. */
export function parsePublicOrigin(input:unknown):string{
 if(typeof input!=='string'||!input.trim())throw new Error('https:// 로 시작하는 주소를 입력하세요.');
 let url:URL;
 try{url=new URL(input.trim());}catch{throw new Error('주소 형식이 올바르지 않습니다.');}
 if(url.protocol!=='https:')throw new Error('공개 주소는 https:// 여야 합니다 (브라우저 쿠키 보호에 필요합니다).');
 if(url.username||url.password)throw new Error('주소에 사용자 이름이나 비밀번호를 넣을 수 없습니다.');
 if(url.pathname!=='/'||url.search||url.hash)throw new Error('경로·쿼리 없이 https://호스트[:포트] 형태로 입력하세요.');
 return url.origin;
}
export const PublicOriginChange=z.object({publicOrigin:z.string().trim().max(2048).nullable(),confirm:z.boolean().optional()}).strict();
export const RunRemoteCommand=z.object({confirm:z.literal(true)}).strict();

export const RemoteCommandId=z.enum(['tailscale-serve','tailscale-serve-off','tailscale-serve-status']);
export type RemoteCommandId=z.infer<typeof RemoteCommandId>;
export interface RemoteCommand {
 id:string;provider:'tailscale'|'cloudflare';title:string;description:string;
 /** The command as the owner would type it in Terminal. */
 display:string;
 /** Whether the console's 실행 button may run it (only fixed, predefined commands; never interactive or long-running ones). */
 runnable:boolean;
 /** Why it cannot run now (not installed, not logged in, …), or null. */
 blocked:string|null;
}
export interface RemoteCommandResult {id:string;display:string;exitCode:number|null;output:string;ok:boolean;at:string}

export interface RemoteServeEntry {host:string;path:string;target:string;matchesControl:boolean;funnel:boolean}
export interface TailscaleStatus {
 installed:boolean;path:string|null;version:string|null;
 backendState:string|null;loggedIn:boolean;login:string|null;tailnet:string|null;magicDnsName:string|null;
 /** The console's address through `tailscale serve` (https://<MagicDNS name>), when MagicDNS is known. */
 url:string|null;
 serve:{entries:RemoteServeEntry[];mapped:boolean;funnel:boolean}|null;
 error:string|null;
}
export interface CloudflareTunnelStatus {
 installed:boolean;path:string|null;version:string|null;
 /** cloudflared's local metrics servers (127.0.0.1:20241–20245) that answered. */
 tunnels:{metrics:string;ready:boolean;connections:number|null;quickTunnel:string|null}[];
 error:string|null;
}
export type RemoteSessionVia='tailscale'|'cloudflare'|'password';
export interface RemoteSession {id:string;via:RemoteSessionVia;identity:string|null;createdAt:string;expiresAt:string;client:string|null;userAgent:string|null;current:boolean}
export interface RemoteAuditEntry {at:string;type:'login'|'refused'|'ignored'|'settings'|'public-origin'|'command'|'revoke'|'health';summary:string;via?:'tailscale'|'cloudflare'|undefined;identity?:string|null|undefined}
export interface RemoteAccessStatus {
 controlPort:number;localOrigin:string;
 /** stored: config.json publicUrl; running: the origin Control serves and signs in on now; env: AGENT_OS_PUBLIC_URL, which wins over stored. */
 publicOrigin:{stored:string|null;running:string;env:string|null;pendingRestart:boolean};
 tailscale:TailscaleStatus;
 cloudflare:CloudflareTunnelStatus;
 config:RemoteAccessConfig;
 commands:RemoteCommand[];
 audit:RemoteAuditEntry[];
 /** Addresses the server may health-check (the public origin and detected tunnel addresses); nothing else. */
 candidates:string[];
 checkedAt:string;
}
export interface RemoteHealth {url:string;ok:boolean;status:number|null;latencyMs:number|null;agentOS:boolean;detail:string;at:string}
