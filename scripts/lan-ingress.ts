import {spawn} from 'node:child_process';
import {constants} from 'node:fs';
import {chmod,lstat,mkdir,mkdtemp,open,readFile,realpath,rename,rm,unlink} from 'node:fs/promises';
import {createHash,createPrivateKey,randomBytes,X509Certificate} from 'node:crypto';
import {createServer,isIPv4} from 'node:net';
import {homedir} from 'node:os';
import {isAbsolute,join,resolve} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {parseArgs} from 'node:util';
import {setTimeout as delay} from 'node:timers/promises';

// Intentionally independent of control/service imports: this CLI never starts or stops them.
interface Options {home:string;listenIP:string;port:number;controlPort:number;binary:string}
interface OwnedProcess {version:1;pid:number;started:string;command:string;binary:string;binaryHash:string;config:string;configHash:string;home:string;source:string}
interface IngressState {state:'stopped'|'running';record?:OwnedProcess}
const source=fileURLToPath(import.meta.url);
const template=fileURLToPath(new URL('../infra/haproxy-agent-os.cfg',import.meta.url));
// The platform default home, as apps/control/src/config.ts platformDataHome (kept inline: this CLI imports nothing of Control).
const platformHome=()=>process.platform==='linux'?join(process.env.XDG_DATA_HOME&&isAbsolute(process.env.XDG_DATA_HOME)?process.env.XDG_DATA_HOME:join(homedir(),'.local','share'),'agentos'):join(homedir(),'Library/Application Support/AgentOS');
const absent=(error:unknown)=>(error as NodeJS.ErrnoException).code==='ENOENT';
const digest=(data:Uint8Array|string)=>createHash('sha256').update(data).digest('hex');
const paths=(o:Options)=>{const dir=join(o.home,'private','lan-ingress');return {dir,pki:join(dir,'pki'),config:join(dir,'haproxy.cfg'),record:join(dir,'process.json'),lock:join(dir,'operation.lock'),log:join(dir,'haproxy.log'),export:join(o.home,'runtime','lan-ingress-ca.crt')};};
const origin=(o:Options)=>'https://'+o.listenIP+(o.port===443?'':':'+o.port);

function validIP(value:string):boolean {
 if(!isIPv4(value))return false;
 const [a,b,,d]=value.split('.').map(Number);
 return (a===10||a===172&&b!==undefined&&b>=16&&b<=31||a===192&&b===168)&&d!==0&&d!==255;
}
function port(value:string|undefined,fallback:number):number {if(value!==undefined&&!/^\d+$/.test(value))throw new Error('Ports must be integers');const result=value===undefined?fallback:Number(value);if(!Number.isSafeInteger(result)||result<1024||result>65535)throw new Error('Ports must be unprivileged integers (1024–65535)');return result;}
function safePath(path:string):string {if(!isAbsolute(path)||/[\x00-\x1f\x7f'\\]/.test(path))throw new Error('Use an absolute path without control characters, quotes or backslashes');return resolve(path);}
async function options(values:Record<string,string|boolean|undefined>):Promise<Options> {
 const home=safePath(String(values.home??process.env.AGENT_OS_HOME??platformHome()));
 let saved:Record<string,string>={};
 try{
  for(const path of [home,join(home,'private'),join(home,'private','lan-ingress')])await directory(path);
  const data:unknown=JSON.parse((await privateRead(join(home,'private','lan-ingress','settings.json'))).toString());
  if(!data||typeof data!=='object'||Array.isArray(data)||Object.keys(data).some(key=>!['listenIP','port','controlPort','binary'].includes(key))||Object.values(data).some(value=>typeof value!=='string'))throw new Error('Invalid ingress settings');saved=data as Record<string,string>;
 }catch(error){if(!absent(error))throw error;}
 const listenIP=String(values['listen-ip']??saved.listenIP??'192.168.1.50');if(!validIP(listenIP))throw new Error('--listen-ip must be a specific RFC1918 IPv4 host, never a wildcard or loopback');
 const result={home,listenIP,port:port(values.port as string|undefined,Number(saved.port??8443)),controlPort:port(values['control-port'] as string|undefined,Number(saved.controlPort??4310)),binary:safePath(process.env.AGENT_OS_HAPROXY??saved.binary??'/opt/homebrew/bin/haproxy')};
 if(result.port===result.controlPort)throw new Error('Ingress and control ports must differ');return result;
}
async function directory(path:string,create=false):Promise<void> {
 if(create)await mkdir(path,{recursive:true,mode:0o700});
 const info=await lstat(path);if(!info.isDirectory()||info.isSymbolicLink()||info.uid!==process.getuid?.()||await realpath(path)!==resolve(path))throw new Error('State directories must be owner-owned real directories without symlink ancestors');
 if(create)await chmod(path,0o700);
}
async function privateRead(path:string):Promise<Buffer> {
 const file=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW);try{const info=await file.stat();if(!info.isFile()||info.uid!==process.getuid?.()||(info.mode&0o077)!==0||info.nlink!==1)throw new Error('Ingress private files must be owner-owned 0600 regular files');return await file.readFile();}finally{await file.close();}
}
async function privateWrite(path:string,data:Uint8Array|string):Promise<void> {
 const temporary=path+'.'+randomBytes(12).toString('hex');const file=await open(temporary,'wx',0o600);
 try{await file.writeFile(data);await file.sync();}finally{await file.close();}
 try{await rename(temporary,path);}catch(error){await unlink(temporary);throw error;}
}
async function command(program:string,args:string[]):Promise<{code:number;stdout:string}> {
 if(!isAbsolute(program))throw new Error('Native executable must be absolute');
 const result=Promise.withResolvers<{code:number;stdout:string}>();
 const child=spawn(program,args,{shell:false,env:{PATH:'/usr/bin:/bin',HOME:homedir(),LANG:'C'},stdio:['ignore','pipe','pipe']});let stdout='',size=0;let failure:Error|undefined;
 const timer=setTimeout(()=>{failure=new Error('Native ingress command timed out; output withheld');child.kill('SIGKILL');},30000);
 child.stdout.on('data',(chunk:Buffer)=>{size+=chunk.length;if(size<=262144)stdout+=chunk.toString();else{failure=new Error('Native ingress command exceeded output limit');child.kill('SIGKILL');}});
 // OpenSSL diagnostics and process data are never copied into caller-visible errors.
 child.stderr.on('data',()=>{});child.once('error',()=>{clearTimeout(timer);result.reject(new Error('Unable to execute native ingress command'));});
 child.once('close',code=>{clearTimeout(timer);if(failure)result.reject(failure);else result.resolve({code:code??1,stdout});});
 return result.promise;
}
async function checked(program:string,args:string[]):Promise<string> {const result=await command(program,args);if(result.code!==0)throw new Error('Native ingress command failed (exit '+result.code+'); no command output disclosed');return result.stdout;}
async function binaryIdentity(o:Options):Promise<{path:string;hash:string}> {const path=await realpath(o.binary),info=await lstat(path);if(!info.isFile()||(info.mode&0o022)!==0)throw new Error('HAProxy executable must be a regular file not writable by group or others');return {path,hash:digest(await readFile(path))};}
async function processIdentity(pid:number):Promise<{started:string;command:string;binary:string}|undefined> {
 const results=await Promise.all(['lstart=','command=','comm=','uid='].map(field=>command('/bin/ps',['-ww','-p',String(pid),'-o',field])));
 if(results.some(result=>result.code!==0))return;
 const [started,commandLine,binary,uid]=results.map(result=>result.stdout.trim());if(!started||!commandLine||!binary)return;if(Number(uid)!==process.getuid?.())throw new Error('Ingress PID is not owned by the current user');return {started,command:commandLine,binary};
}
function parseRecord(data:Buffer):OwnedProcess {
 const value:unknown=JSON.parse(data.toString());if(!value||typeof value!=='object')throw new Error('Invalid ingress process record');const record=value as OwnedProcess;
 if(record.version!==1||!Number.isSafeInteger(record.pid)||record.pid<=1||['started','command','binary','binaryHash','config','configHash','home','source'].some(key=>typeof (value as Record<string,unknown>)[key]!=='string'))throw new Error('Invalid ingress process record');return record;
}
async function inspect(o:Options):Promise<IngressState> {
 const p=paths(o);let record:OwnedProcess;try{record=parseRecord(await privateRead(p.record));}catch(error){if(absent(error))return {state:'stopped'};throw error;}
 if(record.home!==o.home||record.config!==p.config||record.source!==source)throw new Error('Ingress record belongs to another home/source; refusing process control');
 const actual=await processIdentity(record.pid);if(!actual)return {state:'stopped',record};
 const binary=await binaryIdentity(o);
 if(record.binary!==binary.path||record.binaryHash!==binary.hash||actual.binary!==record.binary||actual.started!==record.started||actual.command!==record.command||actual.command!==record.binary+' -db -f '+p.config||digest(await privateRead(p.config))!==record.configHash)throw new Error('Ingress PID, executable or dedicated config identity differs; refusing process control');
 return {state:'running',record};
}
async function locked<T>(o:Options,action:()=>Promise<T>):Promise<T> {
 const p=paths(o);await directory(o.home);await directory(join(o.home,'private'));await directory(p.dir,true);const lock=await open(p.lock,'wx',0o600).catch(()=>{throw new Error('Ingress operation lock exists; inspect the owner operation before removing its private lock');});
 try{await lock.writeFile(String(process.pid));return await action();}finally{await lock.close();await unlink(p.lock);}
}
function render(o:Options,text:string):string {
 const p=paths(o);const values:Record<string,string>={LISTEN_IP:o.listenIP,PORT:String(o.port),CONTROL_PORT:String(o.controlPort),HOST:o.listenIP+':'+o.port,TLS_PEM:"'"+join(p.pki,'server.pem')+"'"};
 return text.replace(/@@([A-Z_]+)@@/g,(_match,key:string)=>{if(values[key]===undefined)throw new Error('Unknown ingress template substitution');return values[key]!;});
}
async function validateCertificates(o:Options):Promise<{ca:X509Certificate;server:X509Certificate}> {
 const p=paths(o),ca=new X509Certificate(await privateRead(join(p.pki,'ca.crt'))),server=new X509Certificate(await privateRead(join(p.pki,'server.crt')));
 const now=Date.now();if(!ca.ca||server.ca||!server.checkIssued(ca)||!server.verify(ca.publicKey)||!ca.verify(ca.publicKey)||server.checkIP(o.listenIP)!==o.listenIP||Date.parse(ca.validTo)<=now||Date.parse(server.validTo)<=now||Date.parse(server.validFrom)>now)throw new Error('Ingress certificate is expired, untrusted or does not match the selected LAN IP; no automatic CA rotation');
 const caKey=await privateRead(join(p.pki,'ca.key')),serverKey=await privateRead(join(p.pki,'server.key')),combined=await privateRead(join(p.pki,'server.pem'));
 if(!ca.checkPrivateKey(createPrivateKey(caKey))||!server.checkPrivateKey(createPrivateKey(serverKey))||!server.checkPrivateKey(createPrivateKey(combined))||new X509Certificate(combined).fingerprint256!==server.fingerprint256)throw new Error('Ingress certificate/key mismatch');
 return {ca,server};
}
async function prepare(o:Options):Promise<void> {
 const p=paths(o),existing=await inspect(o);const rendered=render(o,await readFile(template,'utf8'));
 if(existing.state==='running'){if(digest(rendered)!==existing.record!.configHash)throw new Error('Stop the dedicated ingress before changing its configuration');await validateCertificates(o);return;}
 const stage=await mkdtemp(join(p.dir,'.prepare-'));await chmod(stage,0o700);
 try{
  let havePKI=false;try{await directory(p.pki);havePKI=true;}catch(error){if(!absent(error))throw error;}
  if(!havePKI){
   const stagedPKI=join(stage,'pki');await directory(stagedPKI,true);
   const caConfig=join(stagedPKI,'ca.cnf'),serverConfig=join(stagedPKI,'server.cnf');
   await privateWrite(caConfig,'[req]\ndistinguished_name=dn\nx509_extensions=ca_ext\nprompt=no\n[dn]\nCN=AgentOS LAN private CA\n[ca_ext]\nbasicConstraints=critical,CA:TRUE,pathlen:0\nkeyUsage=critical,keyCertSign,cRLSign\nsubjectKeyIdentifier=hash\n');
   await privateWrite(serverConfig,'[req]\ndistinguished_name=dn\nprompt=no\n[dn]\nCN=AgentOS LAN\n[server_ext]\nbasicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\nsubjectAltName=IP:'+o.listenIP+'\nauthorityKeyIdentifier=keyid,issuer\n');
   const caKey=join(stagedPKI,'ca.key'),caCert=join(stagedPKI,'ca.crt'),serverKey=join(stagedPKI,'server.key'),serverCert=join(stagedPKI,'server.crt'),csr=join(stagedPKI,'server.csr');
   // Precreate every OpenSSL output at 0600, independent of the caller's umask.
   for(const file of [caKey,caCert,serverKey,serverCert,csr])await privateWrite(file,'');
   await checked('/usr/bin/openssl',['req','-new','-x509','-newkey','rsa:3072','-nodes','-sha256','-days','3650','-config',caConfig,'-keyout',caKey,'-out',caCert]);
   await checked('/usr/bin/openssl',['req','-new','-newkey','rsa:3072','-nodes','-sha256','-config',serverConfig,'-keyout',serverKey,'-out',csr]);
   await checked('/usr/bin/openssl',['x509','-req','-sha256','-days','365','-in',csr,'-CA',caCert,'-CAkey',caKey,'-set_serial','0x'+randomBytes(16).toString('hex'),'-extfile',serverConfig,'-extensions','server_ext','-out',serverCert]);
   for(const file of [caKey,caCert,serverKey,serverCert,csr])await chmod(file,0o600);
   await privateWrite(join(stagedPKI,'server.pem'),Buffer.concat([await privateRead(serverKey),Buffer.from('\n'),await privateRead(serverCert),Buffer.from('\n'),await privateRead(caCert)]));
   await unlink(csr);await unlink(caConfig);await unlink(serverConfig);await rename(stagedPKI,p.pki);
  }
  const {ca}=await validateCertificates(o);await privateWrite(p.config,rendered);
  await directory(join(o.home,'runtime'),true);await privateWrite(p.export,ca.toString());await chmod(p.export,0o644);
  await privateWrite(join(p.dir,'settings.json'),JSON.stringify({listenIP:o.listenIP,port:String(o.port),controlPort:String(o.controlPort),binary:o.binary}));
  if(existing.record)await unlink(p.record);
 }finally{await rm(stage,{recursive:true,force:true});}
}
async function portAvailable(o:Options):Promise<void> {
 const result=Promise.withResolvers<void>(),server=createServer();server.once('error',()=>result.reject(new Error('Selected LAN address/port is unavailable; no existing listener was changed')));server.listen(o.port,o.listenIP,()=>server.close(error=>error?result.reject(error):result.resolve()));await result.promise;
}
async function assertControlConfiguration(o:Options):Promise<void> {
 const data=JSON.parse((await privateRead(join(o.home,'private','config.json'))).toString()) as {controlPort?:number;publicUrl?:string};
 if((data.controlPort??4310)!==o.controlPort||(process.env.AGENT_OS_PUBLIC_URL??data.publicUrl)!==origin(o))throw new Error('Configure control AGENT_OS_PUBLIC_URL (or private config publicUrl) to '+origin(o)+' and keep controlPort='+o.controlPort+' before starting ingress');
}
async function start(o:Options):Promise<void> {
 await prepare(o);await assertControlConfiguration(o);if((await inspect(o)).state==='running')return;
 await portAvailable(o);const p=paths(o),binary=await binaryIdentity(o);
 await checked(binary.path,['-c','-f',p.config]);
 const log=await open(p.log,constants.O_WRONLY|constants.O_APPEND|constants.O_CREAT|constants.O_NOFOLLOW,0o600);
 let pid:number|undefined;
 try{
  const info=await log.stat();if(!info.isFile()||info.uid!==process.getuid?.()||info.nlink!==1)throw new Error('Unsafe dedicated HAProxy log');await log.chmod(0o600);
  const child=spawn(binary.path,['-db','-f',p.config],{shell:false,detached:true,cwd:p.dir,env:{PATH:'/usr/bin:/bin',HOME:homedir(),LANG:'C'},stdio:['ignore',log.fd,log.fd]});
  const started=Promise.withResolvers<void>();child.once('spawn',()=>started.resolve());child.once('error',()=>started.reject(new Error('Dedicated HAProxy failed to spawn')));await started.promise;pid=child.pid;child.unref();if(!pid)throw new Error('Dedicated HAProxy has no PID');
  const identity=await processIdentity(pid);if(!identity||identity.binary!==binary.path||identity.command!==binary.path+' -db -f '+p.config)throw new Error('Dedicated HAProxy failed to retain expected process identity');
  await privateWrite(p.record,JSON.stringify({version:1,pid,started:identity.started,command:identity.command,binary:binary.path,binaryHash:binary.hash,config:p.config,configHash:digest(await privateRead(p.config)),home:o.home,source} satisfies OwnedProcess));
  await delay(200);if((await inspect(o)).state!=='running')throw new Error('Dedicated HAProxy exited; inspect private/lan-ingress/haproxy.log');
 }catch(error){
  // The captured child PID may only be signalled after matching its exact source identity.
  if(pid){const identity=await processIdentity(pid);if(identity?.binary===binary.path&&identity.command===binary.path+' -db -f '+p.config)process.kill(pid,'SIGTERM');}throw error;
 }finally{await log.close();}
}
async function stop(o:Options):Promise<void> {
 const state=await inspect(o);if(state.state==='stopped'){if(state.record)await unlink(paths(o).record);return;}
 process.kill(state.record!.pid,'SIGTERM');const deadline=Date.now()+30000;
 while(Date.now()<deadline){if((await inspect(o)).state==='stopped'){await unlink(paths(o).record);return;}await delay(100);}
 throw new Error('Dedicated HAProxy did not stop; no forced or global termination performed');
}
async function status(o:Options):Promise<unknown> {
 const p=paths(o);let state:IngressState;try{await directory(p.dir);state=await inspect(o);await privateRead(join(p.pki,'server.crt'));}catch(error){if(!absent(error))throw error;return {state:'not_prepared',url:origin(o)};}
 const certificates=await validateCertificates(o);return {state:state.state,pid:state.state==='running'?state.record!.pid:undefined,url:origin(o),caCertificate:p.export,caFingerprintSHA256:certificates.ca.fingerprint256,serverFingerprintSHA256:certificates.server.fingerprint256,trust:'Not installed in OS/browser trust. Verify fingerprints before explicitly trusting only this CA.',scope:'LAN only; not public remote-MCP readiness'};
}
export async function main(args=process.argv.slice(2)):Promise<void> {
 const {values,positionals}=parseArgs({args,strict:true,allowPositionals:true,options:{home:{type:'string'},'listen-ip':{type:'string'},port:{type:'string'},'control-port':{type:'string'},help:{type:'boolean'}}});
 if(values.help||positionals.length===0){console.log('pnpm exec tsx scripts/lan-ingress.ts <prepare|start|stop|status> [--home ABSOLUTE_PATH] [--listen-ip 192.168.1.50] [--port 8443] [--control-port 4310]\nAGENT_OS_HAPROXY: optional absolute executable path (default /opt/homebrew/bin/haproxy).\nControl stays on 127.0.0.1. Configure AGENT_OS_PUBLIC_URL to the printed HTTPS URL in the control service as well.\nCreates a private CA and one IP-SAN server certificate; never installs CA trust. Only the public CA certificate is exported under home/runtime.\nOwner bootstrap/recovery require the separate direct-loopback SSH tunnel. No existing HAProxy config/service is read or modified.\nNo LaunchAgent is installed: separate explicit owner-authorized lifecycle management is required.');return;}
 const action=positionals[0];if(positionals.length!==1||!['prepare','start','stop','status'].includes(action!))throw new Error('Expected exactly one of prepare, start, stop, status');const o=await options(values);
 if(action==='status'){console.log(JSON.stringify(await status(o),null,2));return;}
 await locked(o,async()=>{if(action==='prepare')await prepare(o);else if(action==='start')await start(o);else await stop(o);});
 console.log(JSON.stringify(await status(o),null,2));
}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href)main().catch(error=>{console.error(error instanceof Error?error.message:'LAN ingress operation failed');process.exitCode=1;});
