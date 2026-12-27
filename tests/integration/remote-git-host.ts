import {spawn} from 'node:child_process';
import {mkdir,writeFile} from 'node:fs/promises';
import {createServer,type IncomingMessage,type Server,type ServerResponse} from 'node:http';
import {join} from 'node:path';

/*
 * A fake GitHub (/api/v3) and GitLab (/api/v4) in this process: bare repositories on this disk behind `git http-backend` and a
 * Basic-auth check, and the few REST calls remote-git-provider.ts makes. Nothing talks to a real host; the token is a made-up string.
 * It refuses like a careless host would: the token is quoted back, so a test sees whether it is repeated.
 */
export const FAKE_VALUE=['fake','0123456789abcdef','TARSUS'].join('-');
interface FakeRepo {id:number;archived:boolean;hidden:boolean;protectedBranches:Set<string>}
interface FakePull {number:number;repository:string;base:string;branch:string;title:string;body:string}
export class FakeGitHost{
 readonly repos=new Map<string,FakeRepo>();readonly pulls:FakePull[]=[];readonly calls:string[]=[];readonly pushes:string[]=[];
 origin='';
 /** Every API call answers with this status. */apiStatus:number|null=null;
 /** The next PR/MR POST answers with this status, once. */failPost:number|null=null;
 /** Every git request answers with this status. */gitStatus:number|null=null;
 /** The pack of a clone starts and never ends. */stall=false;
 /** Requests that are stalled now. */stalled=0;
 private server:Server|undefined;private readonly srv:string;
 constructor(private readonly root:string){this.srv=join(root,'srv');}
 git=(cwd:string,args:string[],env:Record<string,string>={})=>new Promise<{status:number|null;stdout:string;stderr:string}>(done=>{
  const child=spawn('git',args,{cwd,env:{PATH:process.env.PATH??'/usr/bin:/bin',HOME:this.root,GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null',LANG:'C',GIT_AUTHOR_NAME:'Fake',GIT_AUTHOR_EMAIL:'fake@example.invalid',GIT_COMMITTER_NAME:'Fake',GIT_COMMITTER_EMAIL:'fake@example.invalid',...env},stdio:['ignore','pipe','pipe']});
  let stdout='',stderr='';child.stdout.on('data',(b:Buffer)=>{stdout+=b;});child.stderr.on('data',(b:Buffer)=>{stderr+=b;});
  child.once('close',status=>done({status,stdout,stderr}));
 });
 must=async(cwd:string,args:string[],env:Record<string,string>={})=>{const out=await this.git(cwd,args,env);if(out.status!==0)throw new Error('git '+args.join(' ')+': '+out.stderr);return out.stdout.trim();};
 bare(path:string){return join(this.srv,path+'.git');}
 commit=async(dir:string,file:string,text:string,message:string)=>{await writeFile(join(dir,file),text);await this.must(dir,['add','-A']);await this.must(dir,['commit','--quiet','-m',message]);return this.must(dir,['rev-parse','HEAD']);};
 tip=async(path:string,branch:string)=>{const out=await this.git(this.bare(path),['rev-parse','--verify','--quiet','refs/heads/'+branch]);return out.status===0?out.stdout.trim():null;};
 async start():Promise<this>{
  const seed=join(this.root,'seed');await mkdir(seed,{recursive:true});await mkdir(this.srv,{recursive:true});
  await this.must(seed,['init','--quiet','-b','main']);
  for(const n of [1,2,3])await this.commit(seed,'a.txt','line '+n+'\n','seed '+n);
  this.server=createServer((request,response)=>void this.answer(request,response).catch(error=>{response.writeHead(500);response.end(String(error));}));
  await new Promise<void>(done=>this.server!.listen(0,'127.0.0.1',()=>done()));
  this.origin='http://127.0.0.1:'+(this.server.address() as {port:number}).port;return this;
 }
 async close(){this.server?.closeAllConnections();await new Promise(done=>this.server?this.server.close(done):done(null));}
 async add(path:string,over:Partial<FakeRepo>={},real=true){
  this.repos.set(path,{id:100+this.repos.size,archived:false,hidden:false,protectedBranches:new Set(),...over});
  if(!real)return;
  await mkdir(join(this.srv,path,'..'),{recursive:true});await this.must(this.srv,['init','--bare','--quiet','-b','main',path+'.git']);
  await this.must(this.bare(path),['config','http.receivepack','true']);await this.must(join(this.root,'seed'),['push','--quiet',this.bare(path),'main','main:develop']);
 }
 private async heads(path:string){return (await this.must(this.bare(path),['for-each-ref','--format=%(refname:lstrip=2) %(objectname)','refs/heads'])).split('\n').filter(Boolean).map(line=>{const [name,sha]=line.split(' ') as [string,string];return {name,sha,protected:this.repos.get(path)!.protectedBranches.has(name)};});}

 private async answer(request:IncomingMessage,response:ServerResponse){
  const url=new URL(request.url??'/','http://fake'),raw=(request.url??'/').split('?')[0]!;
  if(raw.startsWith('/api/'))return this.api(request,response,raw.startsWith('/api/v4/')?'gitlab':'github',raw.slice(8),url);
  const auth=String(request.headers.authorization??''),basic=(user:string)=>'Basic '+Buffer.from(user+':'+FAKE_VALUE).toString('base64');
  if(this.gitStatus||(auth!==basic('oauth2')&&auth!==basic('x-access-token'))){request.resume();response.writeHead(this.gitStatus??401,{'www-authenticate':'Basic realm="fake"'});response.end('no '+FAKE_VALUE);return;}
  let sentBody:Buffer|null=null;
  if(this.stall&&raw.endsWith('/git-upload-pack')){
   // The refs are told as always; the pack begins and never ends.
   const chunks:Buffer[]=[];for await(const chunk of request)chunks.push(chunk as Buffer);
   sentBody=Buffer.concat(chunks);
   if(sentBody.includes('command=fetch')){this.stalled++;response.once('close',()=>{this.stalled--;});response.writeHead(200,{'content-type':'application/x-git-upload-pack-result'});response.write('000dpackfile\n');return;}
  }
  if(raw.endsWith('/git-receive-pack'))this.pushes.push(raw);
  const child=spawn('git',['http-backend'],{env:{PATH:process.env.PATH??'/usr/bin:/bin',GIT_PROJECT_ROOT:this.srv,GIT_HTTP_EXPORT_ALL:'1',PATH_INFO:decodeURIComponent(url.pathname),REQUEST_METHOD:request.method??'GET',QUERY_STRING:url.search.slice(1),
   CONTENT_TYPE:String(request.headers['content-type']??''),REMOTE_USER:'fake',REMOTE_ADDR:'127.0.0.1',...request.headers['git-protocol']?{GIT_PROTOCOL:String(request.headers['git-protocol'])}:{},...request.headers['content-encoding']?{HTTP_CONTENT_ENCODING:String(request.headers['content-encoding'])}:{}}});
  child.stdin.on('error',()=>{});if(sentBody)child.stdin.end(sentBody);else request.pipe(child.stdin);
  let head=Buffer.alloc(0),sent=false;
  child.stdout.on('data',(chunk:Buffer)=>{
   if(sent){response.write(chunk);return;}
   head=Buffer.concat([head,chunk]);const end=head.indexOf('\r\n\r\n');if(end<0)return;
   let status=200;const headers:Record<string,string>={};
   for(const line of head.subarray(0,end).toString().split('\r\n')){const at=line.indexOf(':'),name=line.slice(0,at).trim().toLowerCase(),value=line.slice(at+1).trim();if(name==='status')status=Number(value.split(' ')[0]);else headers[name]=value;}
   response.writeHead(status,headers);sent=true;response.write(head.subarray(end+4));
  });
  child.stdout.on('end',()=>response.end());
 }
 private async api(request:IncomingMessage,response:ServerResponse,kind:'gitlab'|'github',path:string,url:URL){
  const chunks:Buffer[]=[];for await(const chunk of request)chunks.push(chunk as Buffer);
  const body=JSON.parse(Buffer.concat(chunks).toString()||'{}') as Record<string,string>,method=request.method??'GET',gitlab=kind==='gitlab';
  const send=(status:number,value:unknown)=>{response.writeHead(status,{'content-type':'application/json'});response.end(JSON.stringify(value));};
  this.calls.push(method+' '+kind+' '+path);
  if(request.headers.authorization!=='Bearer '+FAKE_VALUE||this.apiStatus===401)return send(401,{message:'Bad token '+FAKE_VALUE});
  if(this.apiStatus)return send(this.apiStatus,{message:'boom '+FAKE_VALUE});
  const seg=path.split('/').filter(Boolean).map(decodeURIComponent),query=url.searchParams;
  const paged=<T>(items:T[])=>{const size=Number(query.get('per_page')),page=Number(query.get('page')??1);return items.slice((page-1)*size,page*size);};
  const repo=([name,item]:[string,FakeRepo])=>gitlab?{id:item.id,path_with_namespace:name,default_branch:'main',visibility:'private',archived:item.archived}:{full_name:name,default_branch:'main',private:true,archived:item.archived};
  const branch=(item:{name:string;sha:string;protected:boolean})=>({name:item.name,commit:gitlab?{id:item.sha}:{sha:item.sha},protected:item.protected});
  const pull=(item:FakePull)=>gitlab?{iid:item.number,web_url:this.origin+'/'+item.repository+'/-/merge_requests/'+item.number,source_branch:item.branch,target_branch:item.base,source_project_id:1,target_project_id:1}
   :{number:item.number,html_url:this.origin+'/'+item.repository+'/pull/'+item.number,head:{ref:item.branch,repo:{full_name:item.repository}},base:{ref:item.base}};
  const listed=[...this.repos].filter(([,item])=>!item.hidden);
  if(gitlab&&seg[0]==='projects'&&seg.length===1)return send(200,paged(listed.filter(([name])=>name.includes(query.get('search')??''))).map(repo));
  if(!gitlab&&seg[0]==='user'&&seg[1]==='repos')return send(200,paged(listed).map(repo));
  const name=gitlab?seg[1]!:seg[1]+'/'+seg[2],item=this.repos.get(name),rest=gitlab?seg[2]==='repository'?seg.slice(3):seg.slice(2):seg.slice(3);
  if(!item||!['projects','repos'].includes(seg[0]!))return send(404,{message:'Not Found'});
  if(!rest.length)return send(200,repo([name,item]));
  if(rest[0]==='branches'){
   const all=await this.heads(name);
   if(rest.length===1)return send(200,paged(all.filter(entry=>entry.name.includes(query.get('search')??''))).map(branch));
   const one=all.find(entry=>entry.name===rest.slice(1).join('/'));return one?send(200,branch(one)):send(404,{message:'Branch not found'});
  }
  if(rest[0]==='pulls'||rest[0]==='merge_requests'){
   if(method==='GET')return send(200,this.pulls.filter(entry=>entry.repository===name).map(pull));
   if(this.failPost){const status=this.failPost;this.failPost=null;return send(status,{message:'cannot '+FAKE_VALUE});}
   const made:FakePull={number:this.pulls.length+1,repository:name,base:(gitlab?body.target_branch:body.base)!,branch:(gitlab?body.source_branch:body.head)!,title:body.title!,body:(gitlab?body.description:body.body)!};
   if(this.pulls.some(entry=>entry.repository===name&&entry.base===made.base&&entry.branch===made.branch))return send(gitlab?409:422,{message:'already exists'});
   if(!await this.tip(name,made.branch))return send(422,{message:'head invalid'});
   this.pulls.push(made);return send(201,pull(made));
  }
  return send(404,{message:'Not Found'});
 }
}
