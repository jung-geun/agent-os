import {AppError} from '@agent-os/contracts';
import type {NativeDiscordStatus} from '@agent-os/contracts/native-agent';
import type {NativeGoogleChatStatus,NativeSlackStatus,NativeTelegramStatus} from '@agent-os/contracts/native-chat-channels';
import {credentialKindOf,remoteChannelLabels,remoteChannels,type RemoteChannel,type RemoteCredentialItem,type RemoteCredentialPayload,type RemoteImportItem} from '@agent-os/contracts/remote-clone';
import {parseGoogleChatKey} from './google-chat-auth.ts';
import type {GitSourceService} from './git-sources.ts';
import type {McpServerService} from './mcp-servers.ts';
import type {ModelConnectionService} from './model-connections.ts';
import {secretRefKind,type SecretRefKind} from './secret-ref.ts';

/*
 * The credentials `agentos remote clone` may carry, kind by kind (docs/remote.md has the map of where each is stored):
 *   model    private/model-providers/<id>/connection.json (+ service-account.json)     packages/providers ProviderCatalogRuntime
 *   git      private/git-sources{,-secrets,-oauth}.json, git-sources-keys/, -known/     GitSourceService
 *   mcp      private/mcp-servers.json, mcp-oauth.json                                   McpServerService, McpOAuth
 *   channel  private/native-{discord,telegram}-token, native-slack-*-token, native-google-chat-key   the channel services
 * An allow-list: whatever else lies in the private folder (auth-secret, cli-owner-token, bridge token, database passwords, encryption
 * keys, login accounts, issued API tokens …) has no reader here. Each kind is read and written by the service that owns its files, so
 * their format, permissions and the running service stay consistent. What is here already is never changed.
 */
interface ChannelService<Status>{status():Status;update(input:unknown):Promise<unknown>}
export interface CloneCredentialDeps {
 models:Pick<ModelConnectionService,'runtime'>;
 git:Pick<GitSourceService,'list'|'portable'|'restorePortable'>;
 mcp:Pick<McpServerService,'configured'|'oauth'|'restoreClone'>;
 channels:{discord:ChannelService<NativeDiscordStatus>;telegram:ChannelService<NativeTelegramStatus>;slack:ChannelService<NativeSlackStatus>;googlechat:ChannelService<NativeGoogleChatStatus>};
 store:{get(name:string):Promise<string|undefined>};
}
/** Secret name → file of each messenger. The names are also the fields its `update` takes. */
const channelFiles:Record<RemoteChannel,Record<string,string>>={
 discord:{token:'native-discord-token'},telegram:{token:'native-telegram-token'},
 slack:{botToken:'native-slack-bot-token',appToken:'native-slack-app-token'},googlechat:{serviceAccountKey:'native-google-chat-key'},
};
const rotatingNote='로그인 갱신 토큰이 바뀌는 방식입니다. 두 곳에서 함께 쓰면 한쪽 로그인이 풀릴 수 있습니다.';
const refNames:Record<SecretRefKind,string>={env:'환경 변수(env:)',file:'파일(file:)',keychain:'키체인(keychain:)',op:'1Password(op://)'};
const referenceNote=(kinds:readonly SecretRefKind[])=>'값은 AgentOS 밖에 있어 참조만 옮깁니다: '+kinds.map(kind=>refNames[kind]).join(', ')+'. 받는 컴퓨터에 같은 값을 따로 준비하세요.';
/** Every reference in a value, by kind. */
function references(value:unknown,found=new Set<SecretRefKind>()):SecretRefKind[]{
 if(typeof value==='string'){const kind=secretRefKind(value);if(kind)found.add(kind);}
 else if(value&&typeof value==='object')for(const item of Object.values(value))references(item,found);
 return [...found];
}
const text=(value:string,max:number)=>value.replace(/\s+/g,' ').trim().slice(0,max);
/** Fixed words for a failure: a store's own message only when it is one of ours. */
const reason=(error:unknown)=>error instanceof AppError?error.message:error instanceof Error&&error.name==='ProviderServiceError'?error.message:'형식이 맞지 않거나 저장하지 못했습니다.';

export class CloneCredentials{
 constructor(private readonly deps:CloneCredentialDeps){}

 async list():Promise<RemoteCredentialItem[]>{
  const items:RemoteCredentialItem[]=[];
  const add=(item:Omit<RemoteCredentialItem,'kind'|'references'|'notes'|'refused'>&{references?:SecretRefKind[];notes?:string[];refused?:string|null})=>{
   const refs=item.references??[];
   items.push({...item,kind:credentialKindOf(item.id),label:text(item.label,300),detail:text(item.detail,400),references:refs,refused:item.refused??null,
    notes:[...item.rotating?[rotatingNote]:[],...refs.length?[referenceNote(refs)]:[],...item.notes??[]]});
  };
  for(const connection of await this.deps.models.runtime.connections()){
   const id='model:'+connection.id;
   if(connection.status!=='configured'){add({id,label:connection.label,detail:connection.providerId+' · 끊김',rotating:false,refused:'끊긴 연결입니다.'});continue;}
   try{
    const row=await this.deps.models.runtime.portable(connection.id),types=new Set(row.profiles.map(profile=>profile.credential.type));
    add({id,label:connection.label,detail:connection.providerId+' · '+(types.has('oauth')?'구독 로그인(OAuth)':types.has('token')?'토큰':row.serviceAccount?'서비스 계정':types.has('api_key')||row.route?.apiKey?'API 키':row.methodId==='no-auth'?'인증 없음':row.methodId),
     rotating:types.has('oauth')||row.serviceAccount?.type==='authorized_user',references:references([row.profiles,row.route?.apiKey,row.environment])});
   }catch(error){add({id,label:connection.label,detail:connection.providerId,rotating:false,refused:text(reason(error),300)});}
  }
  for(const source of (await this.deps.git.list()).items)add({id:'git:'+source.id,label:source.name,detail:source.kindLabel+' · '+source.host+' · '+(source.method==='token'?source.oauth?'브라우저 로그인':'토큰':'SSH 키'),
   rotating:!!source.oauth?.refreshable,references:source.tokenRef?[source.tokenRef]:[],refused:source.method==='token'&&!source.hasToken?'저장된 토큰이 없습니다.':null,
   notes:[...source.ssh?.keySource==='path'?['SSH 개인 키는 그 컴퓨터의 파일이라 경로만 옮깁니다: 받는 컴퓨터의 같은 경로에 키를 준비하세요.']:[],...source.caBundle?['CA 인증서 파일은 경로만 옮깁니다.']:[]]});
  for(const server of this.deps.mcp.configured()){
   const login=this.deps.mcp.oauth.login(server),remote=server.transport!=='stdio';
   add({id:'mcp:'+server.id,label:server.label?server.name+' ('+server.label+')':server.name,detail:remote?server.url:'명령 '+server.command,rotating:!!login&&!login.own&&login.rotating,
    references:references(remote?server.headers:server.env),
    notes:['꺼진 상태로 가져옵니다. 확인한 뒤 켜세요.',...login?.own?['소유자의 OAuth 클라이언트로 한 로그인은 옮기지 않습니다. 받는 컴퓨터에서 다시 로그인하세요.']:[],...remote?[]:['명령과 경로는 그대로 옮깁니다. 받는 컴퓨터에 같은 프로그램이 있어야 합니다.']]});
  }
  for(const channel of remoteChannels){
   const secrets=await this.channelSecrets(channel);
   if(secrets)add({id:'channel:'+channel,label:remoteChannelLabels[channel],detail:'봇 인증 정보',rotating:false,notes:['꺼진 상태로 가져오고 허용 사용자·채널은 옮기지 않습니다. 같은 봇을 두 곳에서 켜면 서로 메시지를 가로챕니다.']});
  }
  return items;
 }
 private async channelSecrets(channel:RemoteChannel):Promise<Record<string,string>|null>{
  const found:Record<string,string>={};
  for(const [name,file] of Object.entries(channelFiles[channel])){const value=(await this.deps.store.get(file))?.trim();if(!value)return null;found[name]=value;}
  return found;
 }

 /** One credential with its value. Only inside Control, on its way into the sealed stream. */
 async read(id:string):Promise<RemoteCredentialPayload>{
  const kind=credentialKindOf(id),ref=id.slice(kind.length+1);
  if(kind==='model')return {kind,id,connection:await this.deps.models.runtime.portable(ref)};
  if(kind==='git')return {kind,id,source:{...await this.deps.git.portable(ref)}};
  if(kind==='mcp'){
   const server=this.deps.mcp.configured().find(item=>item.id===ref);
   if(!server)throw new AppError('not_found','MCP 서버가 없습니다: '+ref,404);
   const login=this.deps.mcp.oauth.login(server);
   return {kind,id,server:{...server},oauth:login&&!login.own?login.entry:null};
  }
  const channel=remoteChannels.find(name=>name===ref),secrets=channel&&await this.channelSecrets(channel);
  if(!channel||!secrets)throw new AppError('not_found','복제할 수 있는 인증 정보가 아닙니다: '+id,404);
  return {kind:'channel',id,channel,secrets};
 }

 /** Saves one credential that is not here yet. Never throws: the outcome says what happened, in words without the value. */
 async write(item:RemoteCredentialPayload):Promise<RemoteImportItem>{
  const done=(label:string,localId:string,created:boolean,notes:string[]=[]):RemoteImportItem=>({id:item.id,label:text(label,300),outcome:created?'created':'skipped',localId,notes:created?notes:['이미 있어 그대로 두었습니다.']});
  try{
   if(item.kind==='model'){
    const {id,created}=await this.deps.models.runtime.restorePortable(item.connection,{assertCurrent:async()=>undefined}),refs=references(item.connection);
    return done((await this.deps.models.runtime.getConnection(id)).label,'model:'+id,created,refs.length?[referenceNote(refs)]:[]);
   }
   if(item.kind==='git'){
    const {id,created}=await this.deps.git.restorePortable(item.source),view=(await this.deps.git.list()).items.find(source=>source.id===id);
    return done(view?.name??id,'git:'+id,created,[...view?.tokenRef?[referenceNote([view.tokenRef])]:[],...view?.ssh?.keySource==='path'?['SSH 개인 키 파일을 준비하세요: '+view.ssh.keyPath]:[],...view?.problem?['아직 쓸 수 없습니다: '+view.problem]:[]]);
   }
   if(item.kind==='mcp'){
    const {id,name,created}=await this.deps.mcp.restoreClone(item.server,item.oauth),refs=references([item.server.env,item.server.headers]);
    return done(name,'mcp:'+id,created,['꺼진 상태로 저장했습니다. MCP 서버 설정에서 확인한 뒤 켜세요.',...refs.length?[referenceNote(refs)]:[],...item.server.oauth===true&&!item.oauth?['로그인은 옮기지 않았습니다. 다시 로그인하세요.']:[]]);
   }
   const label=remoteChannelLabels[item.channel],id='channel:'+item.channel;
   // Any of its secrets here already means a messenger the owner set up: all of it stays.
   for(const file of Object.values(channelFiles[item.channel]))if((await this.deps.store.get(file))?.trim())return done(label,id,false);
   await this.saveChannel(item.channel,item.secrets);
   return done(label,id,true,['꺼진 상태로 저장했습니다. 허용 사용자를 정하고, 원격 서버에서 같은 봇을 끈 뒤 켜세요.']);
  }catch(error){return {id:item.id,label:item.id,outcome:'failed',localId:null,notes:[text(reason(error),400)]};}
 }
 /** The lists and options here stay as they are; only the secret is added, switched off. */
 private async saveChannel(channel:RemoteChannel,given:Record<string,string>){
  const names=Object.keys(channelFiles[channel]);
  if(Object.keys(given).length!==names.length||names.some(name=>!given[name]))throw new AppError('invalid_input','메신저 인증 정보의 형식이 맞지 않습니다.',422);
  const service=this.deps.channels[channel];
  if(channel==='googlechat'){
   if(!parseGoogleChatKey(given.serviceAccountKey!))throw new AppError('invalid_input','서비스 계정 키의 형식이 맞지 않습니다.',422);
   const {appType,projectNumber,audience,allowedUserIds,managerUserIds,allowedSpaces}=this.deps.channels.googlechat.status();
   await service.update({enabled:false,appType,projectNumber,audience,allowedUserIds,managerUserIds,allowedSpaces,...given});return;
  }
  await service.update({enabled:false,allowedUserIds:service.status().allowedUserIds,...given});
 }
}
