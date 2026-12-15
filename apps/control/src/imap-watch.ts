import {connect as tlsConnect,type ConnectionOptions} from 'node:tls';
import type {Duplex} from 'node:stream';
import {emailLimits} from '@agent-os/contracts/automation';

/*
 * A minimal IMAP4rev1 client for the email automation trigger (no dependency, node:tls only). It does exactly this:
 *   LOGIN → EXAMINE (read-only SELECT: no flag and no \Recent change) → UID SEARCH UID <last+1>:* → UID FETCH with BODY.PEEK
 *   (headers + the first 8 KB of the text) → LOGOUT.
 * BODY.PEEK never sets \Seen, so a mail is never marked as read. Already processed mail is told apart by UID: the caller keeps
 * {uidValidity,lastUid} and gets the new state back. The first check of a mailbox only records the position (UIDNEXT-1): mail that was
 * there before is not delivered. Literals ({n}) are parsed byte exactly; every command has a timeout; nothing here logs the password.
 * The mail text is untrusted data: this module only decodes it (RFC 2047 words, quoted-printable, base64, one level of multipart).
 */
export interface ImapOptions {
 host:string;port:number;user:string;password:string;folder:string;
 /** Per command and for the greeting (default 30 s). */
 timeoutMs?:number|undefined;
 /** Most mails fetched per check (default 20); the rest is taken at the next check. */
 maxMessages?:number|undefined;
 /** Extra TLS options (tests pass a self-signed `ca`); certificates are always verified. */
 tls?:Pick<ConnectionOptions,'ca'>|undefined;
 /** Replaces the TLS connection (tests, proxies): must return a connected, secure duplex. */
 connect?:((options:{host:string;port:number;timeoutMs:number})=>Promise<Duplex>)|undefined;
}
export interface MailboxState {uidValidity?:number|undefined;lastUid?:number|undefined}
export interface MailSummary {uid:number;from:string;subject:string;date:string;messageId:string;snippet:string}
export interface MailCheck {uidValidity:number;lastUid:number;messages:MailSummary[];/** The mailbox was seen for the first time (or its UIDVALIDITY changed): nothing was delivered. */baseline:boolean}
export class ImapError extends Error {constructor(message:string,readonly kind:'network'|'auth'|'protocol'|'timeout'='protocol'){super(message);this.name='ImapError';}}

interface Response {tag:string;text:string;literals:Buffer[]}
const mark=(index:number)=>'\u0001L'+index+'\u0001';

/** Splits the server's byte stream into responses, folding {n} literals in (the text carries a marker where a literal was). */
export class ResponseParser {
 private buffer=Buffer.alloc(0);
 push(chunk:Buffer){this.buffer=Buffer.concat([this.buffer,chunk]);}
 /** The next complete response, or null while more bytes are needed. */
 next():Response|null{
  let offset=0,text='';const literals:Buffer[]=[];
  for(;;){
   const end=this.buffer.indexOf('\r\n',offset);
   if(end<0)return null;
   const line=this.buffer.subarray(offset,end).toString('utf8'),literal=/\{(\d+)\+?\}$/.exec(line);
   if(!literal){
    text+=line;this.buffer=this.buffer.subarray(end+2);
    const space=text.indexOf(' ');
    return {tag:space<0?text:text.slice(0,space),text:space<0?'':text.slice(space+1),literals};
   }
   const size=Number(literal[1]);
   if(!Number.isSafeInteger(size)||size>16*1024*1024)throw new ImapError('서버가 너무 큰 리터럴을 보냈습니다.');
   if(this.buffer.length<end+2+size)return null;
   literals.push(Buffer.from(this.buffer.subarray(end+2,end+2+size)));
   text+=line.slice(0,literal.index)+mark(literals.length-1);
   offset=end+2+size;
  }
 }
}

const quote=(value:string)=>{
 if(/[\r\n\u0000-\u001f\u007f]/.test(value)||/[^\u0020-\u007e]/.test(value))throw new ImapError('이 사용자 이름·비밀번호·폴더에는 ASCII가 아닌 문자나 제어 문자가 있어 지원하지 않습니다.');
 return '"'+value.replace(/[\\"]/g,'\\$&')+'"';
};

async function openSocket(options:ImapOptions,timeoutMs:number):Promise<Duplex>{
 if(options.connect)return options.connect({host:options.host,port:options.port,timeoutMs});
 return new Promise((resolve,reject)=>{
  const socket=tlsConnect({host:options.host,port:options.port,servername:options.host,minVersion:'TLSv1.2',rejectUnauthorized:true,...options.tls});
  const timer=setTimeout(()=>{socket.destroy();reject(new ImapError('서버에 연결하지 못했습니다 (시간 초과).','timeout'));},timeoutMs);
  socket.once('secureConnect',()=>{clearTimeout(timer);resolve(socket);});
  socket.once('error',error=>{clearTimeout(timer);reject(new ImapError('서버에 연결하지 못했습니다: '+((error as NodeJS.ErrnoException).code??error.message),'network'));});
 });
}

class Session {
 private readonly parser=new ResponseParser();
 private queue:Response[]=[];
 private waiter:{resolve:(response:Response)=>void;reject:(error:Error)=>void}|undefined;
 private failure:Error|undefined;
 private tagNumber=0;
 constructor(private readonly socket:Duplex,private readonly timeoutMs:number){
  socket.on('data',(chunk:Buffer)=>{
   try{this.parser.push(chunk);for(let next=this.parser.next();next;next=this.parser.next())this.deliver(next);}
   catch(error){this.fail(error instanceof Error?error:new ImapError('응답을 읽지 못했습니다.'));}
  });
  socket.on('error',error=>this.fail(new ImapError('연결 오류: '+((error as NodeJS.ErrnoException).code??error.message),'network')));
  socket.on('close',()=>this.fail(new ImapError('서버가 연결을 닫았습니다.','network')));
 }
 private deliver(response:Response){if(this.waiter){const waiter=this.waiter;this.waiter=undefined;waiter.resolve(response);}else this.queue.push(response);}
 private fail(error:Error){this.failure??=error;if(this.waiter){const waiter=this.waiter;this.waiter=undefined;waiter.reject(this.failure);}}
 private read():Promise<Response>{
  const queued=this.queue.shift();
  if(queued)return Promise.resolve(queued);
  if(this.failure)return Promise.reject(this.failure);
  return new Promise((resolve,reject)=>{
   const timer=setTimeout(()=>{this.waiter=undefined;const error=new ImapError('서버가 제때 응답하지 않았습니다.','timeout');this.failure??=error;this.socket.destroy();reject(error);},this.timeoutMs);
   this.waiter={resolve:response=>{clearTimeout(timer);resolve(response);},reject:error=>{clearTimeout(timer);reject(error);}};
  });
 }
 async greeting(){const response=await this.read();if(response.tag!=='*'||!/^OK\b/i.test(response.text))throw new ImapError('서버가 연결을 받아들이지 않았습니다.');}
 /** Sends one command and returns its untagged responses; a NO/BAD becomes an error. */
 async command(text:string,kind:'auth'|'protocol'='protocol'):Promise<Response[]>{
  const tag='A'+String(++this.tagNumber).padStart(3,'0'),untagged:Response[]=[];
  await new Promise<void>((resolve,reject)=>this.socket.write(tag+' '+text+'\r\n',error=>error?reject(new ImapError('명령을 보내지 못했습니다.','network')):resolve()));
  for(;;){
   const response=await this.read();
   if(response.tag===tag){
    const status=/^(OK|NO|BAD)\b/i.exec(response.text)?.[1]?.toUpperCase();
    if(status==='OK')return untagged;
    throw new ImapError((kind==='auth'?'로그인에 실패했습니다: ':'서버가 명령을 거부했습니다: ')+response.text.slice(0,200).replace(/\u0001L\d+\u0001/g,''),kind);
   }
   if(response.tag==='*')untagged.push(response);
  }
 }
 close(){this.socket.destroy();}
}

// ---- decoding ----
const unfold=(text:string)=>text.replace(/\r?\n[ \t]+/g,' ');
export function parseHeaders(raw:string):Map<string,string>{
 const out=new Map<string,string>();
 for(const line of unfold(raw).split(/\r?\n/)){
  const colon=line.indexOf(':');
  if(colon<1)continue;
  const name=line.slice(0,colon).trim().toLowerCase();
  if(!out.has(name))out.set(name,line.slice(colon+1).trim());
 }
 return out;
}
function decodeBytes(bytes:Buffer,charset:string|undefined){
 try{return new TextDecoder((charset??'utf-8').trim().replace(/^"|"$/g,'').toLowerCase()||'utf-8').decode(bytes);}
 catch{return bytes.toString('utf8');}
}
function qpBytes(text:string,header=false){
 const input=(header?text.replace(/_/g,' '):text).replace(/=\r?\n/g,'');
 const bytes:number[]=[];
 for(let index=0;index<input.length;index++){
  const code=input.charCodeAt(index);
  if(code===61&&/^[0-9A-Fa-f]{2}$/.test(input.slice(index+1,index+3))){bytes.push(parseInt(input.slice(index+1,index+3),16));index+=2;}
  else bytes.push(code&255);
 }
 return Buffer.from(bytes);
}
// Padding is stripped with the other non-alphabet characters; Node decodes unpadded base64, and a lone trailing sextet (length%4===1) carries no whole byte.
const base64Bytes=(text:string)=>{const clean=text.replace(/[^A-Za-z0-9+/]/g,'');return Buffer.from(clean.length%4===1?clean.slice(0,-1):clean,'base64');};
/** RFC 2047 encoded words ("=?utf-8?B?...?=") in a header value. */
export function decodeWords(value:string):string{
 return value.replace(/(=\?[^?]+\?[bBqQ]\?[^?]*\?=)\s+(?==\?[^?]+\?[bBqQ]\?[^?]*\?=)/g,'$1').replace(/=\?([^?]+)\?([bBqQ])\?([^?]*)\?=/g,(_match,charset:string,mode:string,data:string)=>
  decodeBytes(mode.toLowerCase()==='b'?base64Bytes(data):qpBytes(data,true),charset.split('*')[0]));
}
const paramOf=(header:string|undefined,name:string)=>header?new RegExp('(?:^|;)\\s*'+name+'\\s*=\\s*(?:"([^"]*)"|([^\\s;]*))','i').exec(header)?.slice(1,3).find(Boolean):undefined;
const stripHtml=(html:string)=>html.replace(/<(script|style)[\s\S]*?<\/\1>/gi,' ').replace(/<br\s*\/?>|<\/(p|div|li|tr|h\d)>/gi,'\n').replace(/<[^>]*>/g,' ').replace(/&nbsp;/g,' ').replace(/&lt;/g,'<').replace(/&gt;/g,'>').replace(/&quot;/g,'"').replace(/&#39;/g,"'").replace(/&amp;/g,'&');
/** The readable text of a mail body (a binary/latin1 string). Multipart: the first text/plain part, else the first text/html part (tags removed). */
export function bodyText(headers:Map<string,string>,body:string,depth=0):string{
 const type=(headers.get('content-type')??'text/plain').split(';')[0]!.trim().toLowerCase();
 if(type.startsWith('multipart/')){
  const boundary=paramOf(headers.get('content-type'),'boundary');
  if(!boundary||depth>3)return '';
  const parts=body.split('--'+boundary).slice(1).map(part=>part.replace(/^\r?\n/,'')).filter(part=>!part.startsWith('--'));
  const texts:{type:string;text:string}[]=[];
  for(const part of parts){
   const split=/\r?\n\r?\n/.exec(part),head=parseHeaders(split?part.slice(0,split.index):part),inner=split?part.slice(split.index+split[0].length):'';
   const innerType=(head.get('content-type')??'text/plain').split(';')[0]!.trim().toLowerCase();
   if(/^attachment/i.test(head.get('content-disposition')??''))continue;
   if(innerType.startsWith('multipart/')||innerType==='text/plain'||innerType==='text/html')texts.push({type:innerType,text:bodyText(head,inner,depth+1)});
  }
  return (texts.find(item=>item.type==='text/plain'&&item.text.trim())??texts.find(item=>item.text.trim()))?.text??'';
 }
 if(!type.startsWith('text/'))return '';
 const encoding=(headers.get('content-transfer-encoding')??'').trim().toLowerCase();
 const bytes=encoding==='base64'?base64Bytes(body):encoding==='quoted-printable'?qpBytes(body):Buffer.from(body,'latin1');
 const text=decodeBytes(bytes,paramOf(headers.get('content-type'),'charset'));
 return type==='text/html'?stripHtml(text):text;
}
const tidy=(text:string,max:number)=>text.replace(/\r\n?/g,'\n').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g,'').replace(/[ \t]+\n/g,'\n').replace(/\n{3,}/g,'\n\n').trim().slice(0,max);

/** One FETCH answer (header literal + text literal) as a mail summary. */
export function summarize(uid:number,header:Buffer,body:Buffer|undefined):MailSummary{
 const headers=parseHeaders(header.toString('utf8'));
 const read=(name:string,max:number)=>tidy(decodeWords(headers.get(name)??''),max).replace(/\s+/g,' ');
 const date=headers.get('date')??'',parsed=Date.parse(date);
 return {uid,from:read('from',300),subject:read('subject',500),date:Number.isFinite(parsed)?new Date(parsed).toISOString():date.slice(0,100),messageId:(headers.get('message-id')??'').slice(0,300),snippet:tidy(bodyText(headers,body?body.toString('latin1'):''),emailLimits.snippetChars)};
}

const number=(text:string,name:string)=>{const match=new RegExp('\\['+name+' (\\d+)\\]','i').exec(text);return match?Number(match[1]):undefined;};
/**
 * One check of a mailbox. Never throws for "no mail"; throws ImapError (kind network/auth/timeout/protocol) when the server cannot be
 * used. The returned state is what to keep for the next check.
 */
export async function checkMailbox(options:ImapOptions,state:MailboxState={}):Promise<MailCheck>{
 const timeoutMs=options.timeoutMs??30_000,limit=options.maxMessages??20;
 const socket=await openSocket(options,timeoutMs);
 const session=new Session(socket,timeoutMs);
 try{
  await session.greeting();
  await session.command('LOGIN '+quote(options.user)+' '+quote(options.password),'auth');
  const selected=await session.command('EXAMINE '+quote(options.folder));
  const joined=selected.map(item=>item.text).join('\n');
  const uidValidity=number(joined,'UIDVALIDITY');
  if(uidValidity===undefined)throw new ImapError('서버가 UIDVALIDITY를 알려주지 않았습니다.');
  let uidNext=number(joined,'UIDNEXT');
  if(uidNext===undefined){
   const all=await session.command('UID SEARCH ALL'),ids=all.flatMap(item=>/^SEARCH\b(.*)$/i.exec(item.text)?.[1]?.trim().split(/\s+/).map(Number)??[]).filter(Number.isFinite);
   uidNext=(ids.length?Math.max(...ids):0)+1;
  }
  if(state.uidValidity!==uidValidity||state.lastUid===undefined){
   await session.command('LOGOUT').catch(()=>undefined);
   return {uidValidity,lastUid:Math.max(0,uidNext-1),messages:[],baseline:true};
  }
  const found=await session.command('UID SEARCH UID '+(state.lastUid+1)+':*');
  const uids=[...new Set(found.flatMap(item=>/^SEARCH\b(.*)$/i.exec(item.text)?.[1]?.trim().split(/\s+/).map(Number)??[]).filter(uid=>Number.isInteger(uid)&&uid>state.lastUid!))].sort((a,b)=>a-b).slice(0,limit);
  const messages:MailSummary[]=[];
  let lastUid=state.lastUid;
  for(const uid of uids){
   let answer:Response[];
   try{answer=await session.command('UID FETCH '+uid+' (UID BODY.PEEK[HEADER.FIELDS (FROM SUBJECT DATE MESSAGE-ID CONTENT-TYPE CONTENT-TRANSFER-ENCODING)] BODY.PEEK[TEXT]<0.'+emailLimits.snippetChars+'>)');}
   catch(error){if(error instanceof ImapError&&error.kind==='protocol'){lastUid=uid;continue;}throw error;}
   const fetched=answer.find(item=>/^\d+ FETCH\b/i.test(item.text)&&Number(/\bUID (\d+)/i.exec(item.text)?.[1])===uid);
   lastUid=uid;
   if(!fetched)continue;
   const sections=new Map<string,Buffer>();
   for(const match of fetched.text.matchAll(/BODY\[([^\]]*)\](?:<\d+>)? \u0001L(\d+)\u0001/g)){const literal=fetched.literals[Number(match[2])];if(literal)sections.set(match[1]!.split(' ')[0]!.toUpperCase(),literal);}
   messages.push(summarize(uid,sections.get('HEADER.FIELDS')??Buffer.alloc(0),sections.get('TEXT')));
  }
  await session.command('LOGOUT').catch(()=>undefined);
  return {uidValidity,lastUid,messages,baseline:false};
 }finally{session.close();}
}

/** The wait before the next check after `failures` failed ones in a row: the interval, doubled each time, at most one hour (but never below the interval). */
export const backoffMs=(intervalMs:number,failures:number)=>failures<=0?intervalMs:Math.max(intervalMs,Math.min(3_600_000,intervalMs*2**Math.min(failures,10)));
