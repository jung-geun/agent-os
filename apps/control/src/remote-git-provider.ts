import {AppError} from '@agent-os/contracts';
import type {RemoteGitErrorCode,RemoteGitProvider} from '@agent-os/contracts/remote-git-workspace';
import {replyFields as record,type GitHttp,type GitHttpReply} from './git-sources-http.ts';

/*
 * The GitHub and GitLab REST calls behind "GitHub·GitLab에서 열기" and "PR 만들기" (remote-git-workspace.ts): repositories and branches
 * to choose from, and pull/merge requests. One client is made per operation with the token of a registered Git 소스 and thrown away.
 * It goes through gitHttp: the source's API address only, no redirect followed. No message built here holds a header or the token:
 * the host's own words are masked before they are put in an error. There is no call that merges, closes or deletes anything.
 */

export interface ProviderRepo {path:string;/** GitLab's numeric project id (GitHub: null). */id:number|null;defaultBranch:string|null;private:boolean;archived:boolean}
export interface ProviderBranch {name:string;sha:string|null;protected:boolean}
export interface ProviderRequest {number:number;url:string}
export interface RequestRef {repository:string;base:string;branch:string}
export interface ProviderPage<T> {items:T[];nextPage:number|null}
export interface RemoteGitClient {
 repositories(query:string|undefined,page:number):Promise<ProviderPage<ProviderRepo>>;
 /** Null when it does not exist or the token cannot see it. */
 repository(path:string):Promise<ProviderRepo|null>;
 branches(path:string,query:string|undefined,page:number):Promise<ProviderPage<ProviderBranch>>;
 branch(path:string,name:string):Promise<ProviderBranch|null>;
 /** The open request from `branch` to `base` of the same repository. */
 findRequest(ref:RequestRef):Promise<ProviderRequest|null>;
 createRequest(ref:RequestRef&{title:string;body:string}):Promise<ProviderRequest>;
}
export interface RemoteGitClientOptions {provider:RemoteGitProvider;/** No trailing slash. */apiBase:string;token:string;caBundle:string|null;http:GitHttp}

const pageSize=50;
export const remoteGitError=(code:RemoteGitErrorCode,message:string,status:number,retryable=false)=>new AppError(code,message,status,retryable);
const list=(value:unknown):Record<string,unknown>[]=>Array.isArray(value)?value.map(record):[];
const text=(value:unknown):string|null=>typeof value==='string'&&value?value:null;
const same=(a:string|null,b:string)=>a!==null&&a.toLowerCase()===b.toLowerCase();
export const noRepository=(path:string)=>remoteGitError('repository_not_found','저장소가 없거나 등록된 토큰으로는 볼 수 없습니다: '+path,404);
/** The page of a request, which the owner opens: a web address, whatever the host answered. */
const webPage=(value:unknown)=>typeof value==='string'&&/^https?:\/\//i.test(value)?value:null;
const segments=(path:string)=>path.split('/').map(encodeURIComponent).join('/');

abstract class Client{
 constructor(protected readonly options:RemoteGitClientOptions){}
 protected abstract readonly headers:Record<string,string>;
 protected mask(value:string){const {token}=this.options;return token.length>=6?value.split(token).join('[secret]'):value;}
 /** What the host said, short and without the token. */
 protected said(reply:GitHttpReply){
  const body=record(reply.body),message=body.message??body.error,errors=list(body.errors).map(item=>text(item.message)).filter(Boolean).join(', ');
  return this.mask([typeof message==='string'?message:message===undefined?'':JSON.stringify(message),errors].filter(Boolean).join(': ')).slice(0,200);
 }
 /** One call. `expect` lists the statuses the caller explains itself; every other failure is an error here. */
 protected async call(method:'GET'|'POST',path:string,body?:unknown,expect:readonly number[]=[]):Promise<GitHttpReply>{
  let reply:GitHttpReply;
  try{
   reply=await this.options.http(this.options.apiBase+path,{method,caBundle:this.options.caBundle,
    headers:{accept:'application/json',...body===undefined?{}:{'content-type':'application/json'},...this.headers},...body===undefined?{}:{body:JSON.stringify(body)}});
  }catch(error){
   throw remoteGitError('network_error','호스트에 연결하지 못했습니다: '+this.mask(error instanceof Error?error.message:'알 수 없는 오류').slice(0,200),503,true);
  }
  const {status}=reply;
  if(expect.includes(status))return reply;
  if(status>=200&&status<300){
   if(reply.body===null)throw remoteGitError('provider_error','호스트의 응답을 읽을 수 없습니다.',502);
   return reply;
  }
  const said=this.said(reply),tail=' (HTTP '+status+(said?': '+said:'')+')';
  if(status===401)throw remoteGitError('auth_failed','호스트가 등록된 토큰을 거부했습니다'+tail+'. 설정 › 실행 › Git 소스에서 만료와 권한을 확인하세요.',502);
  if(status===429||(status===403&&(reply.headers['x-ratelimit-remaining']==='0'||reply.headers['retry-after']!==undefined)))throw remoteGitError('provider_error','호스트의 호출 한도에 걸렸습니다'+tail+'. 잠시 뒤 다시 시도하세요.',503,true);
  if(status===403)throw remoteGitError('permission_denied','등록된 토큰에 이 작업의 권한이 없습니다'+tail+'. '+(this.options.provider==='gitlab'?'GitLab 토큰에는 api 권한이 필요합니다.':'GitHub 토큰에는 저장소와 Pull requests 권한이 필요합니다.'),403);
  if(status>=300&&status<400)throw remoteGitError('provider_error','호스트가 다른 주소로 보냈습니다'+tail+'. 토큰은 등록된 주소로만 보냅니다.',502);
  throw remoteGitError('provider_error','호스트가 요청을 처리하지 못했습니다'+tail,502,status>=500);
 }
 protected page<T>(count:number,page:number,items:T[]):ProviderPage<T>{return {items,nextPage:count>=pageSize?page+1:null};}
 protected paging(page:number){return 'per_page='+pageSize+'&page='+page;}
}

class GitHubClient extends Client implements RemoteGitClient{
 protected readonly headers={authorization:'Bearer '+this.options.token,accept:'application/vnd.github+json','x-github-api-version':'2022-11-28'};
 private repo(value:unknown):ProviderRepo{const body=record(value);return {path:text(body.full_name)??'',id:null,defaultBranch:text(body.default_branch),private:body.private===true,archived:body.archived===true};}
 private branchOf(value:unknown):ProviderBranch{const body=record(value);return {name:text(body.name)??'',sha:text(record(body.commit).sha),protected:body.protected===true};}
 /** GitHub cannot search the repositories a token reaches: the list is read and the words are matched here. */
 async repositories(query:string|undefined,page:number){
  const all=list((await this.call('GET','/user/repos?'+this.paging(page)+'&sort=updated&affiliation=owner,collaborator,organization_member')).body),want=query?.toLowerCase();
  return this.page(all.length,page,all.map(item=>this.repo(item)).filter(item=>item.path&&(!want||item.path.toLowerCase().includes(want))));
 }
 async repository(path:string){const reply=await this.call('GET','/repos/'+segments(path),undefined,[404]);return reply.status===404?null:this.repo(reply.body);}
 async branches(path:string,query:string|undefined,page:number){
  const reply=await this.call('GET','/repos/'+segments(path)+'/branches?'+this.paging(page),undefined,[404]);
  if(reply.status===404)throw noRepository(path);
  const all=list(reply.body),want=query?.toLowerCase();
  return this.page(all.length,page,all.map(item=>this.branchOf(item)).filter(item=>item.name&&(!want||item.name.toLowerCase().includes(want))));
 }
 async branch(path:string,name:string){
  const reply=await this.call('GET','/repos/'+segments(path)+'/branches/'+encodeURIComponent(name),undefined,[404]);
  return reply.status===404?null:this.branchOf(reply.body);
 }
 private pull(value:unknown):ProviderRequest|null{const body=record(value),url=webPage(body.html_url);return typeof body.number==='number'&&url?{number:body.number,url}:null;}
 async findRequest({repository,base,branch}:RequestRef){
  const reply=await this.call('GET','/repos/'+segments(repository)+'/pulls?state=open&per_page=20&head='+encodeURIComponent(repository.split('/')[0]+':'+branch)+'&base='+encodeURIComponent(base));
  for(const item of list(reply.body)){
   // The filter is the host's; the answer is checked again so that another branch's (or a fork's) request is never taken for this one.
   const head=record(item.head);
   if(head.ref===branch&&record(item.base).ref===base&&same(text(record(head.repo).full_name),repository)){const found=this.pull(item);if(found)return found;}
  }
  return null;
 }
 async createRequest({repository,base,branch,title,body}:RequestRef&{title:string;body:string}){
  const reply=await this.call('POST','/repos/'+segments(repository)+'/pulls',{title,body,head:branch,base},[404,422]);
  if(reply.status===404)throw remoteGitError('permission_denied','등록된 토큰에 이 저장소의 PR을 만들 권한이 없습니다: '+repository,403);
  if(reply.status===422)throw remoteGitError('provider_error','호스트가 PR을 만들지 않았습니다 (HTTP 422: '+this.said(reply)+')',502);
  const made=this.pull(reply.body);
  if(!made)throw remoteGitError('provider_error','호스트가 만든 PR의 번호를 알려 주지 않았습니다.',502);
  return made;
 }
}

class GitLabClient extends Client implements RemoteGitClient{
 // A browser sign-in's token is an OAuth token, which GitLab takes only as Bearer; access tokens work the same way.
 protected readonly headers={authorization:'Bearer '+this.options.token};
 private repo(value:unknown):ProviderRepo{const body=record(value);return {path:text(body.path_with_namespace)??'',id:typeof body.id==='number'?body.id:null,defaultBranch:text(body.default_branch),private:body.visibility!=='public',archived:body.archived===true};}
 private branchOf(value:unknown):ProviderBranch{const body=record(value);return {name:text(body.name)??'',sha:text(record(body.commit).id),protected:body.protected===true};}
 private project(path:string){return '/projects/'+encodeURIComponent(path);}
 async repositories(query:string|undefined,page:number){
  const all=list((await this.call('GET','/projects?membership=true&order_by=last_activity_at&'+this.paging(page)+(query?'&search_namespaces=true&search='+encodeURIComponent(query):''))).body);
  return this.page(all.length,page,all.map(item=>this.repo(item)).filter(item=>item.path));
 }
 async repository(path:string){const reply=await this.call('GET',this.project(path),undefined,[404]);return reply.status===404?null:this.repo(reply.body);}
 async branches(path:string,query:string|undefined,page:number){
  const reply=await this.call('GET',this.project(path)+'/repository/branches?'+this.paging(page)+(query?'&search='+encodeURIComponent(query):''),undefined,[404]);
  if(reply.status===404)throw noRepository(path);
  const all=list(reply.body);
  return this.page(all.length,page,all.map(item=>this.branchOf(item)).filter(item=>item.name));
 }
 async branch(path:string,name:string){
  const reply=await this.call('GET',this.project(path)+'/repository/branches/'+encodeURIComponent(name),undefined,[404]);
  return reply.status===404?null:this.branchOf(reply.body);
 }
 private merge(value:unknown):ProviderRequest|null{const body=record(value),url=webPage(body.web_url);return typeof body.iid==='number'&&url?{number:body.iid,url}:null;}
 async findRequest({repository,base,branch}:RequestRef){
  const reply=await this.call('GET',this.project(repository)+'/merge_requests?state=opened&per_page=20&source_branch='+encodeURIComponent(branch)+'&target_branch='+encodeURIComponent(base));
  for(const item of list(reply.body)){
   // The same project on both sides: a fork's request with an equal branch name is not this one.
   if(item.source_branch===branch&&item.target_branch===base&&item.source_project_id===item.target_project_id){const found=this.merge(item);if(found)return found;}
  }
  return null;
 }
 async createRequest({repository,base,branch,title,body}:RequestRef&{title:string;body:string}){
  const reply=await this.call('POST',this.project(repository)+'/merge_requests',{source_branch:branch,target_branch:base,title,description:body},[404,409,422]);
  if(reply.status===404)throw remoteGitError('permission_denied','등록된 토큰에 이 저장소의 MR을 만들 권한이 없습니다: '+repository,403);
  if(reply.status>=300)throw remoteGitError('provider_error','호스트가 MR을 만들지 않았습니다 (HTTP '+reply.status+': '+this.said(reply)+')',502);
  const made=this.merge(reply.body);
  if(!made)throw remoteGitError('provider_error','호스트가 만든 MR의 번호를 알려 주지 않았습니다.',502);
  return made;
 }
}
export const remoteGitClient=(options:RemoteGitClientOptions):RemoteGitClient=>options.provider==='github'?new GitHubClient(options):new GitLabClient(options);
