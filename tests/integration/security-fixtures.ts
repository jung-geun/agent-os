import {createServer} from 'node:http';
import {mkdir,mkdtemp,realpath,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname,join} from 'node:path';
import {Database} from '@agent-os/db';
import {SecurityCheck,type SecurityCheckOptions} from '../../apps/control/src/security-check.ts';

/* A fake osv.dev on the loopback and a folder to check. No test of the 보안 점검 reaches the internet, a model or a real repository. */
export interface FakeVuln {id:string;aliases?:string[];summary?:string;details?:string;modified?:string;withdrawn?:string;severity?:unknown;database_specific?:unknown;affected?:unknown[];references?:unknown[]}
interface Query {package:{name:string;ecosystem:string};version:string;page_token?:string}
export async function fakeOsv(vulns:FakeVuln[],hits:Record<string,string[]>,options:{pageSize?:number}={}){
 const requests:{path:string;body:{queries:Query[]}|null}[]=[];
 let mode:'ok'|'down'|'huge'|'broken-vuln'='ok';
 const server=createServer((request,response)=>{
  const chunks:Buffer[]=[];request.on('data',(chunk:Buffer)=>chunks.push(chunk));
  request.on('end',()=>{
   const path=request.url??'',body=chunks.length?JSON.parse(Buffer.concat(chunks).toString()) as {queries:Query[]}:null;requests.push({path,body});
   const send=(status:number,value:unknown)=>{response.writeHead(status,{'content-type':'application/json'});response.end(JSON.stringify(value));};
   if(mode==='down')send(503,{});
   else if(mode==='huge')send(200,{results:[{x:'y'.repeat(200_000)}]});
   else if(path==='/v1/querybatch')send(200,{results:body!.queries.map(query=>{
    const all=hits[query.package.ecosystem+'|'+query.package.name+'|'+query.version]??[],size=options.pageSize??1000,from=Number(query.page_token??0),page=all.slice(from,from+size);
    return page.length?{vulns:page.map(id=>({id,modified:vulns.find(item=>item.id===id)?.modified??'2026-01-01T00:00:00Z'})),...from+size<all.length?{next_page_token:String(from+size)}:{}}:{};
   })});
   else{
    const vuln=vulns.find(item=>'/v1/vulns/'+item.id===decodeURIComponent(path));
    if(mode==='broken-vuln'||!vuln)send(404,{});else send(200,{modified:'2026-01-01T00:00:00Z',...vuln});
   }
  });
 });
 await new Promise<void>(done=>{server.listen(0,'127.0.0.1',done);});
 const address=server.address() as {port:number};
 return {base:'http://127.0.0.1:'+address.port,requests,mode:(value:typeof mode)=>{mode=value;},close:()=>new Promise<void>(done=>{server.closeAllConnections();server.close(()=>done());})};
}
export const ghsa=(id:string,name:string,fixed:string|null,severity:string,more:Partial<FakeVuln>={}):FakeVuln=>({
 id,summary:name+' problem',database_specific:{severity},affected:[{package:{ecosystem:'npm',name},ranges:[{type:'SEMVER',events:[{introduced:'0'},...fixed?[{fixed}]:[]]}]}],...more});
/** A package-lock.json with every package asked for by the project itself. */
export function npmLock(packages:Record<string,string>,dev:string[]=[]):string{
 const names=Object.keys(packages);
 return JSON.stringify({lockfileVersion:3,packages:{
  '':{dependencies:Object.fromEntries(names.filter(name=>!dev.includes(name)).map(name=>[name,'*'])),devDependencies:Object.fromEntries(dev.map(name=>[name,'*']))},
  ...Object.fromEntries(names.map(name=>['node_modules/'+name,{version:packages[name],...dev.includes(name)?{dev:true}:{}}])),
 }},null,1);
}

export async function securityEnv(options:Partial<SecurityCheckOptions>={}){
 const base=await realpath(await mkdtemp(join(tmpdir(),'tarsus-security-'))),root=join(base,'project'),home=join(base,'home');
 await mkdir(root);await mkdir(join(home,'private'),{recursive:true});
 const db=new Database(join(base,'state.db'));await db.migrate();
 let now=Date.parse('2026-12-26T00:00:00Z');const notices:string[]=[];
 const service=new SecurityCheck({db,home,protectedRoots:[join(home,'private')],now:()=>now,git:async()=>({code:1,stdout:'',timedOut:false,truncated:false}),notifyOwner:async text=>{notices.push(text);},...options});
 return {
  base,root,home,db,service,notices,advance:(ms:number)=>{now+=ms;},now:()=>now,
  write:async(path:string,text:string|Buffer)=>{await mkdir(dirname(join(root,path)),{recursive:true});await writeFile(join(root,path),text);},
  scan:async(id:string,trigger='test')=>(await service.scan(id,trigger)).wait,
  close:async()=>{await service.close();await db.close();await rm(base,{recursive:true,force:true});},
 };
}
