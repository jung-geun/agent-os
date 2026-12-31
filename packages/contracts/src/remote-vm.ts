import {z} from 'zod';
import {SshAlias,SshFingerprint,SshUser} from './remote-hosts.ts';

/*
 * Remote VMs: cloud accounts (AWS EC2, Google Compute Engine, OpenStack) whose virtual machines the owner lists, creates, powers and
 * connects to AgentOS as SSH hosts. Secret fields accept a plain value or a SecretRef (env:, file:, keychain:, op://); they are kept only in
 * the private store and every view shows only whether they are set.
 */

export const RemoteVmProvider=z.enum(['aws','gcp','openstack']);
export type RemoteVmProvider=z.infer<typeof RemoteVmProvider>;
export const remoteVmProviderLabels:Record<RemoteVmProvider,string>={aws:'AWS EC2',gcp:'Google Cloud',openstack:'OpenStack'};
/** Default number of VMs AgentOS may create per account (owner can change it per account). */
export const REMOTE_VM_DEFAULT_MAX_CREATED=5;
export const REMOTE_VM_MAX_CREATED_LIMIT=50;

/** A secret: the value itself or a SecretRef. Never echoed back. */
export const RemoteVmSecret=z.string().trim().min(1).max(32768).refine(value=>!/[\u0000]/.test(value),'NUL 문자는 허용되지 않습니다');
const Label=z.string().trim().min(1).max(80);
/** Cloud size ids (EC2 instance type, GCP machine type, OpenStack flavor id). */
export const RemoteVmSize=z.string().trim().regex(/^[A-Za-z0-9._-]{1,64}$/,'크기 형식이 올바르지 않습니다');

/*
 * Agent VM management per account: the owner's prior consent that the agent may create and delete VMs in this account (remote_vm tool
 * actions options/create/connect/delete). Off by default and when the stored account has no such field.
 */
export const REMOTE_VM_AGENT_MAX_VMS_LIMIT=20;
export const REMOTE_VM_AGENT_DEFAULT_MAX_VMS=3;
export const REMOTE_VM_AGENT_AUTO_DELETE_MAX_HOURS=720;
/** Name prefix every VM the agent creates carries. */
export const REMOTE_VM_AGENT_PREFIX='agent-';
export const RemoteVmAgentManage=z.object({
 enabled:z.boolean(),
 maxVms:z.number().int().min(1).max(REMOTE_VM_AGENT_MAX_VMS_LIMIT),
 /** Sizes the agent may pick; empty or absent: every size. */
 allowedSizes:z.array(RemoteVmSize).max(50).optional(),
 /** May the agent attach a floating (external) IP to its VMs? Absent: yes (the SSH CIDR rule still limits who can reach it). */
 allowFloatingIp:z.boolean().optional(),
 /** Agent VMs older than this many hours are deleted by the hourly cleanup; null: never. */
 autoDeleteHours:z.number().int().min(1).max(REMOTE_VM_AGENT_AUTO_DELETE_MAX_HOURS).nullable().optional(),
}).strict();
export type RemoteVmAgentManage=z.infer<typeof RemoteVmAgentManage>;
export interface RemoteVmAgentManageView {enabled:boolean;maxVms:number;allowedSizes:string[];autoDeleteHours:number|null;allowFloatingIp:boolean}
export const remoteVmAgentManageDefaults=():RemoteVmAgentManageView=>({enabled:false,maxVms:REMOTE_VM_AGENT_DEFAULT_MAX_VMS,allowedSizes:[],autoDeleteHours:null,allowFloatingIp:true});
/** PATCH body part: any subset; missing fields keep the stored (or default) value. */
export const RemoteVmAgentManagePatch=RemoteVmAgentManage.partial().strict();
const MaxCreated=z.number().int().min(1).max(REMOTE_VM_MAX_CREATED_LIMIT);
export const AwsRegion=z.string().regex(/^[a-z]{2}(-gov|-iso[a-z]?)?-[a-z]+-\d$/,'AWS 리전 형식이 아닙니다 (예: ap-northeast-2)');
export const GcpProject=z.string().regex(/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/,'GCP 프로젝트 ID 형식이 아닙니다');
export const GcpZone=z.string().regex(/^[a-z]+-[a-z]+\d+-[a-z]$/,'GCP zone 형식이 아닙니다 (예: asia-northeast3-a)');
const OpenStackName=z.string().trim().min(1).max(255).refine(value=>!/[\u0000-\u001f]/.test(value),'제어 문자는 허용되지 않습니다');

const OpenStackId=z.string().trim().regex(/^[A-Za-z0-9_-]{1,64}$/,'ID 형식이 올바르지 않습니다');
/** One-time code of an authenticator app (spaces allowed). Used for one login, never stored. */
export const RemoteVmPasscode=z.string().max(20).transform(value=>value.replaceAll(/\s+/g,'')).pipe(z.string().regex(/^\d{6,8}$/,'일회용 코드는 숫자 6~8자리입니다'));
export const REMOTE_VM_CREDENTIAL_DEFAULT_DAYS=30;
export const REMOTE_VM_CREDENTIAL_MAX_DAYS=365;
const CredentialDays=z.number().int().min(1).max(REMOTE_VM_CREDENTIAL_MAX_DAYS);

export const AwsAccountInput=z.object({provider:z.literal('aws'),label:Label,region:AwsRegion,accessKeyId:RemoteVmSecret,secretAccessKey:RemoteVmSecret,sessionToken:RemoteVmSecret.optional(),maxCreated:MaxCreated.optional()}).strict();
export const GcpAccountInput=z.object({provider:z.literal('gcp'),label:Label,project:GcpProject.optional(),zone:GcpZone,serviceAccountKey:RemoteVmSecret,maxCreated:MaxCreated.optional()}).strict();
export const OpenStackAccountInput=z.object({
 provider:z.literal('openstack'),label:Label,authUrl:z.string().trim().url().max(500),region:OpenStackName.optional(),
 method:z.enum(['password','application_credential']),
 username:OpenStackName.optional(),userDomainName:OpenStackName.optional(),userDomainId:OpenStackId.optional(),password:RemoteVmSecret.optional(),
 projectName:OpenStackName.optional(),projectId:z.string().regex(/^[A-Za-z0-9_-]{1,64}$/).optional(),projectDomainName:OpenStackName.optional(),projectDomainId:OpenStackId.optional(),
 applicationCredentialId:z.string().regex(/^[A-Za-z0-9_-]{1,64}$/).optional(),applicationCredentialSecret:RemoteVmSecret.optional(),
 /** With method password: log in with this code, make an application credential and store only that (method becomes application_credential). */
 passcode:RemoteVmPasscode.optional(),credentialDays:CredentialDays.optional(),
 maxCreated:MaxCreated.optional(),
}).strict();
export const RemoteVmAccountInput=z.discriminatedUnion('provider',[AwsAccountInput,GcpAccountInput,OpenStackAccountInput]);
export type RemoteVmAccountInput=z.infer<typeof RemoteVmAccountInput>;
/** Update: every field optional; a missing (or empty) secret keeps the stored one. provider cannot change. */
export const RemoteVmAccountPatch=z.object({
 label:Label.optional(),maxCreated:MaxCreated.optional(),
 /** Agent VM management (owner only); may be sent alone. */
 agentManage:RemoteVmAgentManagePatch.optional(),
 region:z.string().trim().min(1).max(255).optional(),zone:GcpZone.optional(),project:GcpProject.optional(),
 accessKeyId:RemoteVmSecret.optional(),secretAccessKey:RemoteVmSecret.optional(),sessionToken:z.union([RemoteVmSecret,z.literal('')]).optional(),
 serviceAccountKey:RemoteVmSecret.optional(),
 authUrl:z.string().trim().url().max(500).optional(),username:OpenStackName.optional(),userDomainName:OpenStackName.optional(),userDomainId:OpenStackId.optional(),password:RemoteVmSecret.optional(),
 projectName:OpenStackName.optional(),projectId:z.string().regex(/^[A-Za-z0-9_-]{1,64}$/).optional(),projectDomainName:OpenStackName.optional(),projectDomainId:OpenStackId.optional(),
 applicationCredentialId:z.string().regex(/^[A-Za-z0-9_-]{1,64}$/).optional(),applicationCredentialSecret:RemoteVmSecret.optional(),
}).strict();
/** Disconnect. With the password (and code) the application credential AgentOS made is deleted in the cloud too. */
export const RemoteVmAccountRemove=z.object({confirm:Label,password:RemoteVmSecret.optional(),passcode:RemoteVmPasscode.optional()}).strict();
/** OpenStack: make an application credential with the owner's login and switch the account to it (first time or renewal). */
export const RemoteVmCredentialInput=z.object({password:RemoteVmSecret.optional(),passcode:RemoteVmPasscode.optional(),days:CredentialDays.optional()}).strict();
/** The application credential AgentOS made for an account. leftovers: older ones still to be deleted in the cloud. */
export interface RemoteVmCredentialView {id:string;name:string;user:string;project:string;createdAt:string;expiresAt:string;state:'ok'|'soon'|'expired';leftovers:{name:string;expiresAt:string}[]}

export interface RemoteVmSecretState {set:boolean;ref:'env'|'file'|'keychain'|'op'|null}
export interface RemoteVmAccountView {
 id:string;provider:RemoteVmProvider;label:string;createdAt:string;updatedAt:string;
 /** Non-secret settings (region/zone/project/authUrl/method/username/projectName/…). */
 settings:Record<string,string>;
 secrets:Record<string,RemoteVmSecretState>;
 maxCreated:number;created:number;
 /** Agent VM management settings (defaults when never set) and how many live VMs the agent created here. */
 agentManage:RemoteVmAgentManageView;agentCreated:number;
 lastTest:{ok:boolean;at:string;detail:string}|null;
 /** null: no application credential made by AgentOS. */
 credential:RemoteVmCredentialView|null;
}

/** Cloud VM ids: EC2 i-…, OpenStack UUID, GCP "zone:name". */
export const RemoteVmId=z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/,'VM ID 형식이 올바르지 않습니다');
export const RemoteVmName=z.string().regex(/^[a-z]([a-z0-9-]{0,61}[a-z0-9])?$/,'VM 이름은 영문 소문자로 시작하고 소문자·숫자·- 만 쓸 수 있습니다 (최대 63자)');
export const RemoteVmState=z.enum(['pending','running','stopping','stopped','rebooting','terminated','error','unknown']);
export type RemoteVmState=z.infer<typeof RemoteVmState>;
export interface RemoteVmView {
 id:string;name:string;state:RemoteVmState;rawState:string;
 publicIp:string|null;privateIp:string|null;size:string;location:string;image:string;launchedAt:string|null;
 /** Created by AgentOS (counts toward the account's limit). */
 managed:boolean;
 /** Who created it through AgentOS: the owner (web console) or the agent (remote_vm tool); null: not created by AgentOS. */
 createdBy:'owner'|'agent'|null;
 /** Agent VMs: when the hourly cleanup deletes it (account autoDeleteHours), else null. */
 autoDeleteAt:string|null;
 /** Registered as an AgentOS SSH host. */
 connected:{sshHostId:string;alias:string}|null;
 /** Login user AgentOS installed its key for (created VMs) or a guess from the image. */
 loginUser:string|null;
}
export interface RemoteVmImageChoice {id:string;name:string;description:string;defaultUser:string}
export interface RemoteVmSizeChoice {id:string;description:string;vcpus?:number;memoryMiB?:number;diskGb?:number}
export interface RemoteVmNetworkChoice {id:string;name:string}

/*
 * Read-only network topology of an OpenStack project (Neutron + Nova), drawn as ports and cables. Networks act as switches; every port of
 * a device is one cable to one network. Names, addresses and states only: no secrets, and nothing here can change the cloud.
 */
/** State of a port's cable (or of a network / device): up = connected and working. */
export type RemoteVmLinkState='up'|'down'|'building'|'error'|'disabled'|'unknown';
/** service: DHCP, metadata and other ports Neutron makes for itself; unattached: a port with no device. */
export type RemoteVmTopologyDeviceKind='router'|'load_balancer'|'server'|'unattached'|'other'|'service';
export interface RemoteVmTopologySubnet {id:string;name:string;cidr:string;gateway:string|null;dhcp:boolean}
export interface RemoteVmTopologyNetwork {id:string;name:string;external:boolean;shared:boolean;state:RemoteVmLinkState;subnets:RemoteVmTopologySubnet[]}
export interface RemoteVmTopologyPort {
 id:string;networkId:string;state:RemoteVmLinkState;addresses:string[];floatingIps:string[];mac:string|null;
 /** A router's uplink to an external network. */
 gateway:boolean;
}
export interface RemoteVmTopologyDevice {
 id:string;kind:RemoteVmTopologyDeviceKind;name:string;state:RemoteVmLinkState;
 /** The provider's own status word (ACTIVE, SHUTOFF, …); empty when the provider gave none. */
 status:string;
 ports:RemoteVmTopologyPort[];
}
export interface RemoteVmTopology {
 networks:RemoteVmTopologyNetwork[];devices:RemoteVmTopologyDevice[];
 /** Floating IPs of the project that are linked to no port. */
 idleFloatingIps:string[];
 /** Parts that could not be read (the rest is still shown). */
 warnings:string[];
 /** A list was longer than AgentOS reads: the picture is incomplete. */
 truncated:boolean;
 collectedAt:string;
}
export interface RemoteVmOptions {images:RemoteVmImageChoice[];sizes:RemoteVmSizeChoice[];networks:RemoteVmNetworkChoice[];defaultDiskGb:number;notes:string[]}

const ipv4=/^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;
/** IPv4 CIDR allowed to reach SSH (22). Prefixes shorter than /8 (e.g. 0.0.0.0/0) are refused. */
export const RemoteVmSshCidr=z.string().trim().refine(value=>{const [ip,bits,...rest]=value.split('/');if(rest.length||!ip||!bits||!ipv4.test(ip)||!/^\d{1,2}$/.test(bits))return false;const n=Number(bits);return n>=8&&n<=32;},'SSH 허용 범위는 IPv4 CIDR(/8~/32)이어야 합니다 (예: 203.0.113.7/32). 0.0.0.0/0처럼 전체 공개는 허용하지 않습니다');
export const RemoteVmCreateInput=z.object({
 name:RemoteVmName,
 environment:z.enum(['test','production']).optional(),purpose:z.string().trim().min(1).max(250).optional(),removalAt:z.iso.datetime().optional(),
 image:z.string().trim().min(1).max(300).regex(/^[A-Za-z0-9._:/-]+$/,'이미지 ID 형식이 올바르지 않습니다'),
 size:RemoteVmSize,
 diskGb:z.number().int().min(8).max(2048).optional(),
 sshCidr:RemoteVmSshCidr,
 /** More CIDRs allowed to reach SSH (e.g. the local source address on a private path); each as strict as sshCidr. */
 extraSshCidrs:z.array(RemoteVmSshCidr).max(4).optional(),
 /** AWS subnet id or OpenStack network id (optional; the default network otherwise). */
 network:z.string().trim().regex(/^[A-Za-z0-9._-]{1,128}$/).optional(),
 userData:z.string().max(16_000).optional(),
 loginUser:SshUser.optional(),
 /** The owner saw the billing warning and the size: must be exactly true. */
 confirm:z.boolean().optional(),
}).strict();
export type RemoteVmCreateInput=z.infer<typeof RemoteVmCreateInput>;
/** Floating (external) IP of a VM: attach (reuse an idle one or allocate) or detach (release: also give the allocated address back). */
export const RemoteVmFloatingIpInput=z.object({
 action:z.enum(['attach','detach']),release:z.boolean().optional(),
 /** OpenStack: external network (id or name) to allocate from when there are several. */
 network:z.string().trim().min(1).max(128).regex(/^[A-Za-z0-9._ -]+$/).optional(),
}).strict();
export type RemoteVmFloatingIpInput=z.infer<typeof RemoteVmFloatingIpInput>;
/** Change who may reach SSH (22) of a VM AgentOS created (its own security group / firewall only). */
export const RemoteVmSshAccessInput=z.object({cidr:RemoteVmSshCidr,mode:z.enum(['add','replace'])}).strict();
export type RemoteVmSshAccessInput=z.infer<typeof RemoteVmSshAccessInput>;
export const RemoteVmPowerInput=z.object({action:z.enum(['start','stop','reboot'])}).strict();
/** Deleting a VM needs its exact name (or id) typed by the owner. */
export const RemoteVmDeleteInput=z.object({confirm:z.string().min(1).max(200)}).strict();
export const RemoteVmConnectInput=z.object({
 alias:SshAlias,label:z.string().trim().min(1).max(100).optional(),user:SshUser.optional(),
 /** Address to use (defaults to the public IP, then the private one). */
 address:z.string().trim().min(1).max(253).optional(),
 port:z.number().int().min(1).max(65535).optional(),
 /** agentos-key: AgentOS's own key (VMs AgentOS created); host-user: the host user's ssh-agent/keys. */
 auth:z.enum(['agentos-key','host-user']).optional(),
 /** Only when the console did not show the host keys: the fingerprint the owner checked on screen. */
 confirmFingerprint:SshFingerprint.optional(),
}).strict();
export type RemoteVmConnectInput=z.infer<typeof RemoteVmConnectInput>;
export type RemoteVmConnectResult=
 |{state:'connected';host:{id:string;alias:string;fingerprint:string};pinnedFrom:'console'|'owner';user:string;address:string;/** Agent connect: was registered before. */already?:true}
 |{state:'needs_confirmation';reason:string;user:string;address:string;keys:{type:string;fingerprint:string}[]};
/** Agent connect attempt: also "booting" (not running yet, no address, SSH not answering yet: try again later). */
export type RemoteVmAgentConnectResult=RemoteVmConnectResult|{state:'booting';reason:string};

/**
 * Agent tool input (one flat object: providers keep only top-level properties). list/status/options read; start/stop power VMs AgentOS
 * created or connected; create/connect/delete only in accounts where the owner switched agent VM management on.
 */
export const RemoteVmToolInput=z.object({
 action:z.enum(['list','status','options','start','stop','create','connect','delete','attach_floating_ip','detach_floating_ip','ssh_access']),
 account:z.string().max(100).optional(),
 vm:z.string().max(200).optional(),
 environment:z.enum(['test','production']).optional(),removalAt:z.iso.datetime().optional(),
 /** create: VM name ("agent-" is prepended when missing). */
 name:z.string().trim().min(1).max(63).optional(),
 image:z.string().trim().min(1).max(300).optional(),
 size:z.string().trim().min(1).max(64).optional(),
 diskGb:z.number().int().min(8).max(2048).optional(),
 network:z.string().trim().min(1).max(128).optional(),
 /** SSH (22) allowed from this IPv4 CIDR (/8–/32); default this host's public IP /32. */
 sshCidr:z.string().trim().min(1).max(18).optional(),
 userData:z.string().max(16_000).optional(),
 /** create: attach a floating (external) IP once the VM is running (needs the account's allowFloatingIp). */
 floatingIp:z.boolean().optional(),
 /** create / attach_floating_ip: OpenStack external network (id or name) when there are several. */
 floatingNetwork:z.string().trim().min(1).max(128).optional(),
 /** detach_floating_ip: also give the address back when AgentOS allocated it (an IP the owner attached is never released). */
 release:z.boolean().optional(),
 /** ssh_access: IPv4 CIDR (/8–/32, never 0.0.0.0/0) and add (keep the others) or replace (only this one). */
 cidr:z.string().trim().min(1).max(18).optional(),
 mode:z.enum(['add','replace']).optional(),
 /** create: why the VM is needed (recorded in tags and the audit). */
 reason:z.string().trim().min(1).max(300).optional(),
}).strict();
export type RemoteVmToolInput=z.infer<typeof RemoteVmToolInput>;
