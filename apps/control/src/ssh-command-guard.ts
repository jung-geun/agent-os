import {lookup} from 'node:dns/promises';
import {isIP} from 'node:net';
import {SshAlias} from '@agent-os/contracts/remote-hosts';

/*
 * The indirect way to a switched-off SSH connection: an agent's own `ssh host`, scp, rsync, sftp or git over ssh in a command on this
 * computer. The OS sandbox of exec cannot close it for one host: a macOS sandbox profile only accepts `*` or `localhost` as a network
 * address, and denying ssh or port 22 altogether would break every other host. So commands are read before they run and refused when they
 * name a connection that is off — by its name, its address, another ~/.ssh/config alias of the same address, or an address that resolves
 * to it. This is a check of what can be seen in the command text, NOT an enforcement: a script file, a program with its own SSH client, a
 * tunnel or a computed name gets past it (docs/dev-hosts.md says so, and so does the settings page).
 */
export interface SshDestination {host:string;port:number|null}
export interface OffHost {alias:string;host:string|null;port:number|null}

const sshLike=new Set(['ssh','scp','sftp','rsync','mosh','autossh','sshfs','ssh-copy-id','git','slogin']);
const shells=new Set(['bash','sh','zsh','dash','ksh','fish','eval']);
/** ssh options that take a value (ssh(1)); scp/sftp share the ones that matter here. */
const valued:Record<string,string>={ssh:'BbcDEeFIiJLlmOoPpQRSWw',slogin:'BbcDEeFIiJLlmOoPpQRSWw',autossh:'BbcDEeFIiJLlmOoPpQRSWwM',scp:'cDFiJloPSX',sftp:'BbcDFiJloPRSsX','ssh-copy-id':'iptFo',mosh:'p',sshfs:'opF'};
const plainHost=/^[A-Za-z0-9][A-Za-z0-9._-]{0,252}$/;

/** Shell words of each simple command; quotes and backslashes are removed, separators and substitutions start a new command. */
function segments(command:string):string[][]{
 const out:string[][]=[[]];let word='',open=false,quote='';
 const end=()=>{if(open)out.at(-1)!.push(word);word='';open=false;},next=()=>{end();if(out.at(-1)!.length)out.push([]);};
 for(let i=0;i<command.length;i++){
  const char=command[i]!;
  if(quote){
   if(char===quote){quote='';continue;}
   if(quote==='"'&&char==='\\'&&/["\\$`]/.test(command[i+1]??'')){word+=command[++i];continue;}
   word+=char;continue;
  }
  if(char==='"'||char==="'"){quote=char;open=true;continue;}
  if(char==='\\'){if(command[i+1]==='\n'){i++;continue;}if(i+1<command.length){word+=command[++i];open=true;}continue;}
  if(char==='#'&&!open){while(i+1<command.length&&command[i+1]!=='\n')i++;continue;}
  if(';|&\n()`<>'.includes(char)){next();continue;}
  if(/\s/.test(char)){end();continue;}
  if(char==='$'&&command[i+1]==='('){next();i++;continue;}
  word+=char;open=true;
 }
 next();return out.filter(words=>words.length);
}
function destination(text:string,port:number|null=null):SshDestination|null{
 const url=/^(?:ssh|sftp|scp|rsync|git\+ssh|ssh\+git):\/\/(?:[^@/]*@)?(\[[^\]]+\]|[^:/]+)(?::(\d+))?/.exec(text);
 if(url)return {host:url[1]!.replace(/^\[|\]$/g,''),port:url[2]?Number(url[2]):port};
 const host=text.slice(text.lastIndexOf('@')+1).replace(/^\[|\]$/g,'');
 return plainHost.test(host)||isIP(host)?{host,port}:null;
}
/** `[user@]host:path` of scp, rsync and git, or a URL; a local path (a slash before the colon) is none. */
function remotePath(text:string,port:number|null=null):SshDestination|null{
 if(/^[a-z+]+:\/\//i.test(text))return destination(text,port);
 const match=/^((?:[^@/:\s]+@)?(?:\[[^\]]+\]|[^/:\s[\]]+)):/.exec(text);
 return match?destination(match[1]!,port):null;
}
/** Hosts a command would reach over ssh, as far as the command text shows them. */
export function sshDestinations(command:string,depth=0):SshDestination[]{
 const found:SshDestination[]=[],add=(value:SshDestination|null)=>{if(value)found.push(value);};
 const values=new Map<string,string>();
 // `h=neo; ssh $h` is still visible: assignments of the same command are filled in.
 const fill=(word:string)=>word.replace(/\$(?:\{([A-Za-z_]\w*)\}|([A-Za-z_]\w*))/g,(all,a:string,b:string)=>values.get(a??b)??all);
 for(const raw of segments(command)){
  const words=raw.map(fill);
  for(const word of words){const set=/^([A-Za-z_]\w*)=([\s\S]*)$/.exec(word);if(set){values.set(set[1]!,set[2]!);if(depth<3&&/\s/.test(set[2]!))found.push(...sshDestinations(set[2]!,depth+1));}}
  const name=(word:string)=>word.slice(word.lastIndexOf('/')+1);
  if(depth<3)for(let i=0;i<words.length;i++)if(shells.has(name(words[i]!)))for(const word of words.slice(i+1))if(/\s/.test(word))found.push(...sshDestinations(word,depth+1));
  const at=words.findIndex(word=>sshLike.has(name(word)));if(at<0)continue;
  const program=name(words[at]!),rest=words.slice(at+1);
  if(program==='git'){
   for(let i=0;i<rest.length;i++){const word=rest[i]!;if(/^(-m|--message|-F|--author|--grep|-S|-G)$/.test(word)){i++;continue;}add(remotePath(word.replace(/^[\w.-]+=(?=\S+:)/,'')));}
   continue;
  }
  const takes=valued[program]??'';let port:number|null=null;const plain:string[]=[],jumps:string[]=[];
  const option=(flag:string,value:string)=>{
   if(flag==='p'&&program!=='scp'&&program!=='sftp'||flag==='P'&&(program==='scp'||program==='sftp')){const number=Number(value);if(Number.isInteger(number))port=number;}
   else if(flag==='J')jumps.push(...value.split(','));
   else if(flag==='o'){
    const set=/^\s*(\w+)\s*[=\s]\s*(.+)$/.exec(value);if(!set)return;const key=set[1]!.toLowerCase();
    if(key==='hostname')jumps.push(set[2]!);else if(key==='proxyjump')jumps.push(...set[2]!.split(','));else if(key==='port')port=Number(set[2])||port;
    else if(key==='proxycommand'&&depth<3)found.push(...sshDestinations(set[2]!,depth+1));
   }
  };
  for(let i=0;i<rest.length;i++){
   const word=rest[i]!;
   if(word==='--'){plain.push(...rest.slice(i+1));break;}
   if(program==='rsync'&&(word==='-e'||word==='--rsh'||word.startsWith('--rsh=')||/^-[A-Za-z]*e$/.test(word))){const shell=word.startsWith('--rsh=')?word.slice(6):rest[++i]??'';const inner=/(?:^|\s)-p\s*(\d+)/.exec(shell);if(inner)port=Number(inner[1]);continue;}
   if(word.startsWith('--'))continue;
   if(word.startsWith('-')&&word.length>1&&takes){
    for(let j=1;j<word.length;j++)if(takes.includes(word[j]!)){option(word[j]!,j+1<word.length?word.slice(j+1):rest[++i]??'');break;}
    continue;
   }
   if(word.startsWith('-'))continue;
   plain.push(word);
   // Everything after ssh's destination is the remote command.
   if(program==='ssh'||program==='slogin'||program==='autossh'||program==='mosh')break;
  }
  for(const jump of jumps){const match=/^(.*?)(?::(\d+))?$/.exec(jump.trim());if(match)add(destination(match[1]!,match[2]?Number(match[2]):null));}
  if(['ssh','slogin','autossh','mosh','ssh-copy-id'].includes(program)){if(plain[0])add(destination(plain[0],port));}
  else for(const word of plain)add(remotePath(word,port)??(program==='sftp'&&word===plain[0]?destination(word,port):null));
 }
 return found;
}

export interface SshCommandGuardOptions {
 /** Connections that are off; null: the state cannot be read. */
 off():Promise<readonly OffHost[]|null>;
 /** Connections that are on: their own names and addresses stay usable even when an off entry points at the same computer. */
 on():Promise<readonly OffHost[]>;
 /** Address of a ~/.ssh/config alias from `ssh -G` (never connects). */
 effective(alias:string):Promise<{hostname:string;port:number}|null>;
 /** Addresses of a name; tests inject one. */
 resolve?(host:string):Promise<readonly string[]>;
}
const systemResolve=async(host:string)=>{
 let timer:NodeJS.Timeout|undefined;
 try{return await Promise.race([lookup(host,{all:true}).then(list=>list.map(item=>item.address)),new Promise<string[]>(done=>{timer=setTimeout(()=>done([]),1500);timer.unref();})]);}
 catch{return [];}finally{clearTimeout(timer);}
};
export class SshCommandGuard{
 constructor(private readonly options:SshCommandGuardOptions){}
 private async addresses(host:string){return isIP(host)?[host]:[host.toLowerCase(),...await (this.options.resolve??systemResolve)(host).catch(()=>[])];}
 /** Why a command may not run, or null. Reads nothing when the command names no ssh destination. */
 async refuse(command:string):Promise<string|null>{
  const targets=sshDestinations(command);if(!targets.length)return null;
  const off=await this.options.off();
  if(off===null)return 'SSH 연결의 켜짐/꺼짐 상태를 읽을 수 없어 이 컴퓨터에서 직접 하는 ssh·scp·rsync·git(ssh) 접속도 거절했습니다. 소유자에게 알리세요.';
  if(!off.length)return null;
  const blocked=(alias:string)=>'SSH 연결 "'+alias+'"은(는) 소유자가 껐습니다. ssh·scp·sftp·rsync·git으로 직접 접속하지 마세요. 필요하면 요청자에게 설정 › SSH 연결에서 켜 달라고 하세요.';
  const on=await this.options.on(),same=(a:number|null,b:number|null)=>(a??22)===(b??22);
  for(const target of targets){
   const named=off.find(item=>item.alias===target.host);if(named)return blocked(named.alias);
   if(on.some(item=>item.alias===target.host))continue;
   const resolved=SshAlias.safeParse(target.host).success?await this.options.effective(target.host).catch(()=>null):null;
   const host=resolved?.hostname||target.host,port=target.port??resolved?.port??null;
   const own=new Set(await this.addresses(host));
   const matches=async(item:OffHost)=>!!item.host&&same(item.port,port)&&(await this.addresses(item.host)).some(address=>own.has(address));
   for(const item of off)if(await matches(item)){
    // The same address is also a connection that is on: refusing it would break that one.
    let shared=false;for(const other of on)if(await matches(other)){shared=true;break;}
    if(!shared)return blocked(item.alias);
   }
  }
  return null;
 }
}
