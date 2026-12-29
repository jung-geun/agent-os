import {createSocket} from 'node:dgram';
import {isIP} from 'node:net';
import {AppError} from '@agent-os/contracts';
import type {RemoteVmCreateInput,RemoteVmImageChoice,RemoteVmNetworkChoice,RemoteVmSizeChoice,RemoteVmState,RemoteVmTopology} from '@agent-os/contracts/remote-vm';
import {SshHostKeyType} from '@agent-os/contracts/remote-hosts';
import {sshFingerprint} from '../../host-bridge/src/ssh.ts';

/*
 * Shared pieces of the remote VM drivers: the cloud HTTP client (no redirects, bounded bodies, errors that never carry a secret),
 * a small XML reader for the EC2 Query API, and the parser of the SSH host keys cloud-init prints on the console.
 * cloud-init's cc_keys_to_console module prints the blocks parsed here:
 *   https://cloudinit.readthedocs.io/en/latest/reference/modules.html#keys-to-console
 */

export interface CloudVm {
 id:string;name:string;state:RemoteVmState;rawState:string;publicIp:string|null;privateIp:string|null;
 size:string;location:string;image:string;launchedAt:string|null;tags:Record<string,string>;
}
/** What a driver needs to create a VM: the validated owner input plus AgentOS's public key. */
export interface CloudCreateSpec extends Omit<RemoteVmCreateInput,'confirm'> {
 description?:string;
 planChild?:import('./cloud-resources.ts').PlanChild;
 publicKey:string;keyName:string;loginUser:string;
 /** Extra markers (agent VMs: agentos.createdBy, agentos.session, agentos.reason). AWS tags, OpenStack metadata, GCP labels + metadata. */
 tags?:Record<string,string>;
}
/** Tag text from untrusted input (a reason the model wrote): printable, single line, bounded. */
export const tagValue=(value:string,max=250)=>cloudBytes(cleanCloudText(value,[],max).replace(/…$/,''),max);
/** A provider byte limit must not split a UTF-8 code point (notably Korean purpose text). */
export function cloudBytes(value:string,max:number){let size=0,out='';for(const ch of value){size+=Buffer.byteLength(ch,'utf8');if(size>max)break;out+=ch;}return out;}
/** Preserve a distinguishing suffix inside the 63-character Compute name budget. */
export const cloudChildName=(base:string,suffix:string)=>base.slice(0,63-suffix.length).replace(/-+$/,'')+suffix;
/** GCP label key/value: lowercase letters, digits, - and _ (max 63). */
export const gcpLabel=(value:string)=>value.toLowerCase().replace(/[^a-z0-9_-]+/g,'-').replace(/^-+|-+$/g,'').slice(0,63);
/** Every CIDR a created VM's SSH rule allows: the main one first, then the extras, without duplicates. */
export const sshCidrsOf=(spec:{sshCidr:string;extraSshCidrs?:string[]|undefined})=>[...new Set([spec.sshCidr,...spec.extraSshCidrs??[]])];
/** What deleting a VM did with the addresses AgentOS had allocated for it (released) and what it could not clean up (warnings). */
export interface CloudRemoveReport {released:string[];warnings:string[]}
export interface CloudFloatingAttached {providerId?:string|undefined;address:string;/** Newly allocated by this call (false: an idle address was reused). */allocated:boolean;/** Keys to remember in the VM record (the id to give back at delete); empty when the address is not AgentOS's to release. */extras:Record<string,string>}
export interface CloudFloatingDetached {releasedIds?:string[]|undefined;address:string|null;released:boolean;/** Record keys that no longer apply. */clearExtras:string[]}
/** Cloud resources made next to the VM, removed again when AgentOS deletes it. */
export interface CloudCreated {vm:CloudVm;network?:string|undefined;extras:Record<string,string>}
export interface ChildLookup {kind:string;subkind?:string|undefined;providerId:string|null;ledgerId:string;name:string;parentProviderId:string|null}
/** undefined: unsupported/unreachable; null: exact ID or marker query confirmed absent. */
export type ChildObservation={id:string;stopped?:boolean;unattached?:boolean}|null|undefined;
export interface ProviderScope {source:string;providerAccount?:string|undefined;user?:string|undefined;domain?:string|undefined;project?:string|undefined;region?:string|undefined}
export interface DiscoveryDates {created?:string|undefined;removal?:string|undefined;purpose?:string|undefined}
/** Extract only public schedule fields, never persist whole provider descriptions or tag maps. */
export function discoveryDates(tags?:Record<string,string>,description?:string):DiscoveryDates{
 const date=(s:string|undefined)=>s&&/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/.test(s)&&Number.isFinite(Date.parse(s))?new Date(s).toISOString():undefined;
 const parts=/^AgentOS \(Tarsus\); [^;]+; ledger=[a-f0-9-]{36}; created=([^;]+); removal=([^;]+);/.exec(description??'');
 return {created:date(tags?.created)??date(parts?.[1]),removal:date(tags?.removal)??date(parts?.[2]),purpose:tags?.purpose};
}
export interface DiscoveredChild extends DiscoveryDates {subkind?:string|undefined;kind:import('./cloud-resources.ts').Kind;id:string;name:string;ledger?:string|undefined;test:boolean;unattached?:boolean|undefined}
export interface CloudDriver {
 containsSecret?(text:string):boolean;
 discoverChildren?():Promise<DiscoveredChild[]>;
 resourceScope?():Promise<ProviderScope>;
 inspectChild?(q:ChildLookup):Promise<ChildObservation>;
 /** A cheap authenticated read that proves the credentials work. */
 test():Promise<string>;
 list():Promise<CloudVm[]>;
 inventory?(advance?:boolean):Promise<{vms:CloudVm[];complete:boolean}>;
 /** A bounded exact marker or deterministic-name read for an old plan. null means a complete negative. */
 plannedInstance?(name:string,ledgerId:string):Promise<CloudVm|null|undefined>;
 get(id:string):Promise<CloudVm>;
 power(id:string,action:'start'|'stop'|'reboot'):Promise<void>;
 /** Deletes the VM and what AgentOS made next to it (also gives back floating IPs recorded in extras). */
 remove(id:string,extras:Record<string,string>):Promise<CloudRemoveReport|void>;
 images():Promise<RemoteVmImageChoice[]>;
 sizes():Promise<RemoteVmSizeChoice[]>;
 networks():Promise<RemoteVmNetworkChoice[]>;
 /** OpenStack only: the project's networks, routers, servers and ports. Reads only. */
 topology?():Promise<RemoteVmTopology>;
 create(spec:CloudCreateSpec):Promise<CloudCreated>;
 consoleOutput(id:string):Promise<string>;
 /** GCP only: adds AgentOS's public key to an existing VM's ssh-keys metadata. */
 installKey?(id:string,user:string,publicKey:string):Promise<void>;
 /** Adds a public/floating address to a running VM. OpenStack: reuses an idle one of the project, else allocates; AWS: Elastic IP; GCP: external access config. */
 attachFloatingIp?(id:string,options:{planAddress?:()=>Promise<import('./cloud-resources.ts').ResourceTicket>;network?:string|undefined;/** The VM record's extras: an address AgentOS allocated earlier and only detached is reused. */extras?:Record<string,string>|undefined}):Promise<CloudFloatingAttached>;
 /** release: also give the address back, only when extras say AgentOS allocated it (or any:true: the owner asked). */
 detachFloatingIp?(id:string,extras:Record<string,string>,options:{release:boolean;any:boolean}):Promise<CloudFloatingDetached>;
 /** Changes the SSH (22) sources of the security group / firewall AgentOS created (named in extras). Returns the sources before and after. */
 updateSshAccess?(extras:Record<string,string>,cidrs:string[],mode:'add'|'replace',rule?:(cidr:string)=>Promise<import('./cloud-resources.ts').ResourceTicket>):Promise<{before:string[];after:string[]}>;
 /** The SSH sources of that group/firewall now. */
 sshCidrs?(extras:Record<string,string>):Promise<string[]>;
 defaultDiskGb:number;
}

export type Fetcher=typeof fetch;
export interface CloudHttpOptions {fetch?:Fetcher;timeoutMs?:number;maxBytes?:number}
const DEFAULT_TIMEOUT=30_000,DEFAULT_MAX=8*1024*1024;

/** Cloud error text is untrusted: only printable characters, bounded, and every known secret removed. */
export function cleanCloudText(text:string,secrets:readonly string[]=[],max=300):string{
 let out=text.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g,' ').replace(/\s+/g,' ').trim();
 for(const secret of secrets)if(secret&&secret.length>=4)out=out.split(secret).join('[secret]');
 return out.length>max?out.slice(0,max)+'…':out;
}

export interface CloudResponse {status:number;headers:Headers;text:string}
/** One request to a cloud API: no redirects, a time limit and a body size limit. Network failures never echo the URL's query or headers. */
export async function cloudRequest(url:string,init:RequestInit,options:CloudHttpOptions={}):Promise<CloudResponse>{
 const controller=new AbortController(),timer=setTimeout(()=>controller.abort(new Error('timeout')),options.timeoutMs??DEFAULT_TIMEOUT);
 try{
  let response:Response;
  try{response=await(options.fetch??fetch)(url,{...init,redirect:'manual',signal:controller.signal});}
  catch{throw new AppError('remote_vm_unreachable','클라우드 API('+new URL(url).host+')에 연결하지 못했습니다'+(controller.signal.aborted?' (시간 초과)':''),502,true);}
  if(response.status>=300&&response.status<400)throw new AppError('remote_vm_redirect','클라우드 API가 다른 주소로 보내려 했습니다. 리디렉션은 따르지 않습니다',502);
  const reader=response.body?.getReader(),chunks:Uint8Array[]=[];let size=0;
  if(reader)for(;;){const {done,value}=await reader.read();if(done)break;size+=value.byteLength;if(size>(options.maxBytes??DEFAULT_MAX)){await reader.cancel();throw new AppError('remote_vm_response_too_large','클라우드 API 응답이 너무 큽니다',502);}chunks.push(value);}
  return {status:response.status,headers:response.headers,text:Buffer.concat(chunks).toString('utf8')};
 }finally{clearTimeout(timer);}
}
/**
 * The JSON of a cloud API's answer. An answer that is not JSON did not come from the API but from something in front of it (a proxy, a
 * firewall, a login page): say that, with the host and the status, not that a format could not be read.
 */
export function responseJson(response:Pick<CloudResponse,'status'|'headers'|'text'>,url:string,what:string,secrets:readonly string[]=[]):unknown{
 try{return response.text?JSON.parse(response.text):{};}catch{/* not the API */}
 const host=new URL(url).host,said=cleanCloudText(response.text.replace(/<(script|style)[\s\S]*?<\/\1>/gi,' ').replace(/<[^>]*>/g,' '),secrets,160),answer=' ('+host+', HTTP '+response.status+(said?': '+said:'')+')';
 if(response.status===401||response.status===403||response.status===407)throw new AppError('remote_vm_blocked',what+' API 앞의 프록시나 방화벽이 이 컴퓨터의 요청을 막았습니다'+answer+'. 비밀번호 문제가 아닙니다. 클라우드 관리자에게 이 주소의 접근 허용을 요청하거나, 접근이 허용된 네트워크(VPN)에서 다시 시도하세요',502);
 throw new AppError('remote_vm_bad_response',what+' 주소가 API 대신 다른 내용을 돌려줬습니다'+answer+'. 주소와 앞단 프록시를 확인하세요',502);
}
export function parseJson(text:string):unknown{try{return text?JSON.parse(text):{};}catch{throw new AppError('remote_vm_bad_response','클라우드 API 응답 형식을 해석하지 못했습니다',502);}}

/**
 * Base URLs a driver may call. Production endpoints are https; plain http is allowed only for loopback hosts when the service was built
 * with allowInsecureLoopback (tests with fake clouds). Credentials are never sent anywhere else.
 */
export function checkedBaseUrl(raw:string,allowInsecureLoopback:boolean,what:string):URL{
 let url:URL;try{url=new URL(raw);}catch{throw new AppError('invalid_input',what+' 주소 형식이 올바르지 않습니다',422);}
 if(url.username||url.password)throw new AppError('invalid_input',what+' 주소에 사용자 정보를 넣을 수 없습니다',422);
 if(url.search||url.hash)throw new AppError('invalid_input',what+' 주소에 쿼리나 #을 넣을 수 없습니다',422);
 const host=url.hostname.replace(/^\[|\]$/g,'');
 const loopback=host==='localhost'||host==='127.0.0.1'||host==='::1';
 if(url.protocol==='https:')return url;
 if(url.protocol==='http:'&&allowInsecureLoopback&&loopback)return url;
 throw new AppError('invalid_input',what+' 주소는 https:// 이어야 합니다',422);
}
export const joinUrl=(base:string,path:string)=>base.replace(/\/+$/,'')+'/'+path.replace(/^\/+/,'');
/** Literal IP or null: cloud APIs return addresses as text and a malformed one must never become an SSH target. */
export const ipOrNull=(value:unknown)=>typeof value==='string'&&isIP(value)?value:null;
export const lastSegment=(value:unknown)=>typeof value==='string'?value.split('/').pop()??'':'';
export const delay=(ms:number)=>new Promise<void>(resolve=>setTimeout(resolve,ms));

/* ---------- Minimal XML reader (EC2 Query API responses) ---------- */
export interface XmlNode {name:string;children:XmlNode[];text:string}
const entity=(text:string)=>text.replace(/&(#x[0-9a-fA-F]+|#\d+|lt|gt|amp|quot|apos);/g,(_,code:string)=>code==='lt'?'<':code==='gt'?'>':code==='amp'?'&':code==='quot'?'"':code==='apos'?"'":String.fromCodePoint(code[1]==='x'?parseInt(code.slice(2),16):Number(code.slice(1))));
/** Parses element structure and text; attributes, namespaces prefixes and processing instructions are ignored. */
export function parseXml(text:string):XmlNode{
 const root:XmlNode={name:'#root',children:[],text:''},stack=[root];
 const token=/<!\[CDATA\[([\s\S]*?)\]\]>|<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!DOCTYPE[^>]*>|<(\/?)([A-Za-z_][\w:.-]*)((?:\s+[^\s=>/]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>|([^<]+)/g;
 let match:RegExpExecArray|null;
 while((match=token.exec(text))){
  const top=stack[stack.length-1]!;
  if(match[1]!==undefined){top.text+=match[1];continue;}
  if(match[6]!==undefined){top.text+=entity(match[6]);continue;}
  if(!match[3])continue;
  const name=match[3].includes(':')?match[3].split(':').pop()!:match[3];
  if(match[2]==='/'){if(stack.length>1&&top.name===name)stack.pop();continue;}
  const node:XmlNode={name,children:[],text:''};top.children.push(node);
  if(match[5]!=='/')stack.push(node);
 }
 return root;
}
export const xmlChild=(node:XmlNode|undefined,name:string)=>node?.children.find(child=>child.name===name);
export const xmlChildren=(node:XmlNode|undefined,name:string)=>node?.children.filter(child=>child.name===name)??[];
export function xmlPath(node:XmlNode|undefined,...path:string[]):XmlNode|undefined{let current=node;for(const name of path)current=xmlChild(current,name);return current;}
export const xmlText=(node:XmlNode|undefined,...path:string[])=>{const found=xmlPath(node,...path);return found?found.text.trim():'';};
/** EC2 "set" lists: <reservationSet><item>…</item></reservationSet>. */
export const xmlItems=(node:XmlNode|undefined,...path:string[])=>xmlChildren(xmlPath(node,...path),'item');
export function findXml(node:XmlNode,name:string):XmlNode|undefined{if(node.name===name)return node;for(const child of node.children){const found=findXml(child,name);if(found)return found;}return undefined;}

/* ---------- Host keys from the console ---------- */
export interface ConsoleHostKeys {
 /** Full public host keys (from the KEYS block), with their SHA256 fingerprints. */
 keys:{type:string;key:string;fingerprint:string}[];
 /** Fingerprints from the FINGERPRINTS block and of the full keys. */
 fingerprints:{type:string;fingerprint:string}[];
}
const fingerprintType:Record<string,string>={ED25519:'ssh-ed25519',ECDSA:'ecdsa-sha2-nistp256',RSA:'ssh-rsa'};
/**
 * Reads the newest "-----BEGIN SSH HOST KEY FINGERPRINTS-----" / "-----BEGIN SSH HOST KEY KEYS-----" blocks cloud-init writes to the console.
 * Lines may carry prefixes (ec2:, timestamps, cloud-init[pid]:). DSA keys and anything malformed are ignored. Console text is untrusted:
 * it can only ever narrow the keys AgentOS accepts (the live ssh-keyscan must present the same key).
 */
export function parseConsoleHostKeys(console:string):ConsoleHostKeys{
 const lines=console.replace(/\r/g,'').split('\n');
 const lastBlock=(name:string)=>{
  let start=-1,end=-1;
  for(let index=0;index<lines.length;index++){if(lines[index]!.includes('-----BEGIN SSH HOST KEY '+name+'-----'))start=index;}
  if(start<0)return [];
  for(let index=start+1;index<lines.length;index++)if(lines[index]!.includes('-----END SSH HOST KEY '+name+'-----')){end=index;break;}
  return end<0?[]:lines.slice(start+1,end);
 };
 const keys:ConsoleHostKeys['keys']=[];
 for(const line of lastBlock('KEYS')){
  const match=/(ssh-ed25519|ecdsa-sha2-nistp256|ecdsa-sha2-nistp384|ecdsa-sha2-nistp521|ssh-rsa)\s+([A-Za-z0-9+/]{40,8192}={0,2})(?:\s|$)/.exec(line);
  if(match&&SshHostKeyType.safeParse(match[1]).success)keys.push({type:match[1]!,key:match[2]!,fingerprint:sshFingerprint(match[2]!)});
 }
 const fingerprints:ConsoleHostKeys['fingerprints']=keys.map(key=>({type:key.type,fingerprint:key.fingerprint}));
 for(const line of lastBlock('FINGERPRINTS')){
  const match=/\d+\s+(SHA256:[A-Za-z0-9+/]{43})\s.*\((ED25519|ECDSA|RSA)\)\s*$/.exec(line);
  if(match&&!fingerprints.some(item=>item.fingerprint===match[1]))fingerprints.push({type:fingerprintType[match[2]!]!,fingerprint:match[1]!});
 }
 return {keys,fingerprints};
}
const preference=['ssh-ed25519','ecdsa-sha2-nistp256','ecdsa-sha2-nistp384','ecdsa-sha2-nistp521','ssh-rsa'];
/** Console fingerprints the live server also presents, strongest key type first. */
export function matchingFingerprints(console:ConsoleHostKeys,live:{type:string;fingerprint:string}[]){
 const liveSet=new Set(live.map(item=>item.fingerprint));
 return console.fingerprints.filter(item=>liveSet.has(item.fingerprint)).sort((a,b)=>preference.indexOf(a.type)-preference.indexOf(b.type));
}

/** Login user of common official images; owners can override it. */
export function guessLoginUser(image:string):string{
 const text=image.toLowerCase();
 if(text.includes('ubuntu'))return 'ubuntu';
 if(text.includes('debian'))return 'admin';
 if(text.includes('amzn')||text.includes('amazon')||text.includes('al2023')||text.includes('rhel')||text.includes('fedora')||text.includes('centos')||text.includes('rocky')||text.includes('alma'))return 'ec2-user';
 return 'ubuntu';
}

/** Private (RFC 1918) or shared/CGNAT (100.64/10, VPN overlays) IPv4: an address a NAT or VPN may hide behind. Loopback and link-local are not. */
export function isPrivateV4(ip:string):boolean{
 if(isIP(ip)!==4)return false;
 const [a,b]=ip.split('.').map(Number) as [number,number];
 return a===10||a===172&&b>=16&&b<=31||a===192&&b===168||a===100&&b>=64&&b<=127;
}
/**
 * The local address this host would use to reach `host` (UDP connect sends nothing; the kernel only picks the route and the source).
 * Behind NAT or a VPN the address the cloud sees can differ: this is only a candidate. null: unknown.
 */
export function localRouteSource(host:string,timeoutMs=2000):Promise<string|null>{
 return new Promise(resolve=>{
  const socket=createSocket('udp4');let done=false;
  const finish=(value:string|null)=>{if(done)return;done=true;clearTimeout(timer);try{socket.close();}catch{/* closed */}resolve(value);};
  const timer=setTimeout(()=>finish(null),timeoutMs);
  socket.once('error',()=>finish(null));
  try{socket.connect(9,host,()=>{try{const address=socket.address().address;finish(isIP(address)===4&&address!=='0.0.0.0'?address:null);}catch{finish(null);}});}catch{finish(null);}
 });
}
