import {AppError} from '@agent-os/contracts';
import {startChannel,type OpenChannel} from './sandbox-shell.ts';

/** Runs only on the remote machine. Paths and contents are data on stdin, never shell syntax or arguments to the local fs. */
const program=String.raw`
import os,sys,json,tempfile,stat
op,root,path=sys.argv[1:]
os.makedirs(root,exist_ok=True)
os.chdir(root)
p=os.path.realpath(path)
a=json.load(sys.stdin)
if op=='bytes':
 try: fd=os.open(p,os.O_RDONLY|os.O_NONBLOCK)
 except FileNotFoundError: sys.exit(44)
 with os.fdopen(fd,'rb') as f:
  info=os.fstat(f.fileno()); limit=a['limit']
  if not stat.S_ISREG(info.st_mode) or info.st_size>limit: raise ValueError('not a regular file or exceeds size limit')
  while limit>=0:
   b=f.read(min(65536,limit+1))
   if not b: break
   limit-=len(b)
   if limit<0:raise ValueError('file grew past limit')
   sys.stdout.buffer.write(b)
 sys.exit(0)
if op=='unlink':os.unlink(p);sys.exit(0)
if op=='realpath':sys.stdout.write(p);sys.exit(0)
if op=='pdf':
 import subprocess
 first=a.get('from',1);tail=['-l',str(a['to'])] if a.get('to') else []
 os.execvp('pdftotext',['pdftotext','-enc','UTF-8','-f',str(first)]+tail+[p,'-'])
if op in ('read_file','edit_file'):
 with os.fdopen(os.open(p,os.O_RDONLY|os.O_NONBLOCK),'rb') as f:
  if not stat.S_ISREG(os.fstat(f.fileno()).st_mode): raise ValueError('not a regular file')
  data=f.read(262145)
 if len(data)>262144 or b'\0' in data: raise ValueError('file exceeds 256 KiB or contains binary data')
 content=data.decode('utf8')
if op=='read_file':
 lines=content.split('\n'); start=a.get('offset',1)-1; end=min(len(lines),start+a.get('limit',2000))
 if start>=len(lines): raise ValueError('offset is past end of file')
 out='\n'.join('%5d\t%s'%(i+1,lines[i]) for i in range(start,end))
 if end<len(lines): out+='\n[... %d more lines; use offset ...]'%(len(lines)-end)
elif op in ('write_file','edit_file'):
 if op=='edit_file':
  n=content.count(a['oldText'])
  if not n or n!=1 and not a.get('replaceAll'): raise ValueError('oldText matches %d places'%n)
  content=content.replace(a['oldText'],a['newText'])
 else: content=a['content']
 data=content.encode('utf8')
 if len(data)>1048576: raise ValueError('file exceeds 1 MiB')
 parent=os.path.dirname(p);os.makedirs(parent,exist_ok=True)
 fd,tmp=tempfile.mkstemp(dir=parent)
 try:
  with os.fdopen(fd,'wb') as f:
   if os.path.exists(p): os.fchmod(f.fileno(),stat.S_IMODE(os.stat(p).st_mode))
   f.write(data)
  os.replace(tmp,p)
 finally:
  if os.path.exists(tmp): os.remove(tmp)
 out=('Wrote' if op=='write_file' else 'Edited')+' '+p
elif op=='list_dir':
 rows=[]
 def walk(d,depth):
  for e in sorted(os.scandir(d),key=lambda e:e.name):
   if len(rows)>=501:return
   sub=e.is_dir(follow_symlinks=False);rows.append(os.path.relpath(e.path,p)+('/' if sub else ''))
   if sub and depth<a.get('depth',1):walk(e.path,depth+1)
 walk(p,1);out='\n'.join(rows[:500])+ ('\n[... more entries ...]' if len(rows)>500 else '') if rows else '(empty)'
else: raise ValueError('unsupported file operation')
sys.stdout.write(out)
`;
export type SandboxFileOp='read_file'|'write_file'|'edit_file'|'list_dir'|'realpath'|'unlink'|'pdf';
async function transfer(channel:OpenChannel,root:string,path:string,op:SandboxFileOp|'bytes',args:object,signal:AbortSignal|undefined,check:()=>void,max:number){
 check();signal?.throwIfAborted();const plan=await channel(['python3','-c',program,op,root,path],false);signal?.throwIfAborted();check();
 const child=startChannel(plan),out:Buffer[]=[];let bytes=0,error='';
 const kill=()=>{child.kill();};const timer=setTimeout(kill,30000);signal?.addEventListener('abort',kill,{once:true});
 child.stdout.on('data',(b:Buffer)=>{bytes+=b.length;if(bytes<=max)out.push(b);else kill();});
 child.stderr.on('data',(b:Buffer)=>{error=(error+b.toString()).slice(-2000);});child.stdin.on('error',()=>{});
 const result=new Promise<number|null>((ok,fail)=>{child.once('error',fail);child.once('close',ok);});child.stdin.end(JSON.stringify(args));
 try{const code=await result;signal?.throwIfAborted();if(code===44&&op==='bytes')return null;if(code!==0||bytes>max)throw new AppError('sandbox_file_failed',error.trim()||'원격 파일 작업이 중단되었습니다.',502);return Buffer.concat(out);}
 finally{clearTimeout(timer);signal?.removeEventListener('abort',kill);}
}

export async function sandboxFile(channel:OpenChannel,root:string,path:string,op:SandboxFileOp,args:object,signal:AbortSignal|undefined,check:()=>void){
 return (await transfer(channel,root,path,op,args,signal,check,op==='pdf'?8*1024*1024:1024*1024))!.toString();
}
export function sandboxBytes(channel:OpenChannel,root:string,path:string,limit:number,signal:AbortSignal|undefined,check:()=>void){return transfer(channel,root,path,'bytes',{limit},signal,check,limit);}
