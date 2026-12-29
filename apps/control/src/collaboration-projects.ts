import {AppError} from '@agent-os/contracts';
import type {Database,Sql} from '@agent-os/db';
import type {FastifyInstance,FastifyReply} from 'fastify';
import {z} from 'zod';
import type {CollaborationAccounts} from './collaboration-accounts.ts';
import {memberSessionLive} from './collaboration-accounts.ts';
import {memberAccess} from './collaboration-routes.ts';
import {sharedText,type NativeShares} from './native-share.ts';
import {requestHeaders} from './settings.ts';
import {safety} from './safety-runtime.ts';

const gone=()=>new AppError('not_found','공유 프로젝트 또는 대화를 찾을 수 없습니다.',404);
const ids=z.object({projectId:z.uuid(),sessionId:z.uuid()});
const projectId=z.object({projectId:z.uuid()});
const memberIds=projectId.extend({memberId:z.uuid()});
export const collaborationNoStore=(reply:FastifyReply)=>reply.header('cache-control','no-store');
export type ProjectReader=(sql:Sql)=>Promise<string>;

export class CollaborationProjects {
 constructor(private readonly db:Database,private readonly shares:Pick<NativeShares,'memberHistory'>,private readonly secrets:()=>readonly string[]=()=>safety.knownSecrets()){}
 async members(id:string){
  return this.db.readSnapshot(async sql=>{
   if(!(await sql`SELECT 1 FROM projects WHERE id=${id}`).length)throw gone();
   const rows=await sql`SELECT member_id,role FROM collaboration_project_members WHERE project_id=${id} ORDER BY member_id`;
   return {members:rows.map(row=>({memberId:String(row.member_id),role:String(row.role)}))};
  });
 }
 async setMember(id:string,member:string,input:unknown){
  const {role}=z.object({role:z.literal('viewer')}).strict().parse(input);
  await this.db.tx(async sql=>{
   if(!(await sql`SELECT 1 FROM projects WHERE id=${id} AND state<>'archived'`).length)throw gone();
   if(!(await sql`SELECT 1 FROM collaboration_members WHERE user_id=${member} AND enabled`).length)throw new AppError('not_found','활성 멤버를 찾을 수 없습니다.',404);
   await sql`INSERT INTO collaboration_project_members(project_id,member_id,role) VALUES(${id},${member},${role}) ON CONFLICT(project_id,member_id) DO UPDATE SET role=excluded.role`;
  });
  return {memberId:member,role};
 }
 async removeMember(id:string,member:string){
  await this.db.sql`DELETE FROM collaboration_project_members WHERE project_id=${id} AND member_id=${member}`;
  return {revoked:true};
 }
 async candidates(project:string){
  const rows=await this.db.sql`SELECT s.id,s.title,g.session_id IS NOT NULL AS shared FROM native_sessions s
   LEFT JOIN project_sessions ps ON ps.session_id=s.id
   LEFT JOIN collaboration_project_shares g ON g.project_id=${project} AND g.session_id=s.id
   WHERE COALESCE(ps.project_id,s.project_id)=${project} AND s.parent_session_id IS NULL
   ORDER BY s.updated_at DESC,s.id`;
  return {conversations:rows.map(row=>({id:String(row.id),title:String(row.title),shared:Boolean(row.shared)}))};
 }
 async setShare(project:string,session:string,input:unknown){
  const {shared}=z.object({shared:z.boolean()}).strict().parse(input);
  if(!shared){
   await this.db.sql`DELETE FROM collaboration_project_shares WHERE project_id=${project} AND session_id=${session}`;
  }else await this.db.tx(async sql=>{
   if(!(await sql`SELECT 1 FROM native_sessions s LEFT JOIN project_sessions ps ON ps.session_id=s.id JOIN projects p ON p.id=COALESCE(ps.project_id,s.project_id) WHERE p.id=${project} AND p.state<>'archived' AND s.id=${session} AND s.parent_session_id IS NULL`).length)throw gone();
   await sql`INSERT INTO collaboration_project_shares(project_id,session_id) VALUES(${project},${session}) ON CONFLICT(session_id) DO UPDATE SET project_id=excluded.project_id`;
  });
  return {shared};
 }
 async list(reader:ProjectReader){
  return this.db.readSnapshot(async sql=>{
   const member=await reader(sql);
   const rows=await sql`SELECT p.id AS project_id,p.name,s.id AS session_id,s.title
    FROM collaboration_project_members m JOIN projects p ON p.id=m.project_id
    LEFT JOIN collaboration_project_shares g ON g.project_id=p.id
    LEFT JOIN project_sessions ps ON ps.session_id=g.session_id
    LEFT JOIN native_sessions s ON s.id=g.session_id AND COALESCE(ps.project_id,s.project_id)=p.id AND s.parent_session_id IS NULL
    WHERE m.member_id=${member} AND m.role='viewer' AND p.state<>'archived'
    ORDER BY p.name,p.id,s.updated_at DESC,s.id`;
   const secrets=this.secrets(),projects=new Map<string,{id:string;name:string;conversations:{id:string;title:string}[]}>();
   for(const row of rows){
    const id=String(row.project_id),project=projects.get(id)??{id,name:sharedText(String(row.name),secrets),conversations:[]};
    if(row.session_id!=null)project.conversations.push({id:String(row.session_id),title:sharedText(String(row.title),secrets)});
    projects.set(id,project);
   }
   return {projects:[...projects.values()]};
  });
 }
 async view(reader:ProjectReader,project:string,session:string){
  return this.db.readSnapshot(async sql=>{
   const member=await reader(sql);
   const grant=await sql`SELECT 1 FROM collaboration_project_members m JOIN projects p ON p.id=m.project_id
    JOIN collaboration_project_shares g ON g.project_id=p.id
    LEFT JOIN project_sessions ps ON ps.session_id=g.session_id
    JOIN native_sessions s ON s.id=g.session_id AND COALESCE(ps.project_id,s.project_id)=p.id
    WHERE m.member_id=${member} AND m.role='viewer' AND p.id=${project} AND p.state<>'archived' AND s.id=${session} AND s.parent_session_id IS NULL`;
   if(!grant.length)throw gone();
   return this.shares.memberHistory(sql,session,{rows:4096,bytes:2*1024*1024});
  });
 }
}

type ProjectRouteAuth={members:Pick<CollaborationAccounts,'session'>;ownerPrincipal(headers:Headers):Promise<unknown>;requireOwnerMutation(headers:Headers):Promise<unknown>};
export function registerCollaborationProjectRoutes(app:FastifyInstance,auth:ProjectRouteAuth,projects:CollaborationProjects){
 const membership='/api/collaboration/projects/:projectId/members';
 const sharing='/api/collaboration/projects/:projectId/shares';
 app.get(membership,async(request,reply)=>{
  collaborationNoStore(reply);await auth.ownerPrincipal(requestHeaders(request));return projects.members(projectId.parse(request.params).projectId);
 });
 app.put(membership+'/:memberId',async(request,reply)=>{
  collaborationNoStore(reply);await auth.requireOwnerMutation(requestHeaders(request));const input=memberIds.parse(request.params);return projects.setMember(input.projectId,input.memberId,request.body);
 });
 app.delete(membership+'/:memberId',async(request,reply)=>{
  collaborationNoStore(reply);await auth.requireOwnerMutation(requestHeaders(request));const input=memberIds.parse(request.params);return projects.removeMember(input.projectId,input.memberId);
 });
 app.get(sharing,async(request,reply)=>{
  collaborationNoStore(reply);await auth.ownerPrincipal(requestHeaders(request));return projects.candidates(projectId.parse(request.params).projectId);
 });
 app.put(sharing+'/:sessionId',async(request,reply)=>{
  collaborationNoStore(reply);await auth.requireOwnerMutation(requestHeaders(request));const input=ids.parse(request.params);return projects.setShare(input.projectId,input.sessionId,request.body);
 });
 const reader=async(headers:Headers):Promise<ProjectReader>=>{
  const session=await auth.members.session(headers);
  return async sql=>{
   if(!await memberSessionLive(sql,session.userId,session.sessionId))throw new AppError('unauthorized','멤버로 다시 로그인하세요.',401);
   return session.userId;
  };
 };
 app.get('/api/member/projects',memberAccess,async(request,reply)=>{
  collaborationNoStore(reply);return projects.list(await reader(requestHeaders(request)));
 });
 app.get('/api/member/projects/:projectId/shared/:sessionId',memberAccess,async(request,reply)=>{
  collaborationNoStore(reply);const read=await reader(requestHeaders(request)),input=ids.parse(request.params);return projects.view(read,input.projectId,input.sessionId);
 });
}
