import {createServer,type IncomingMessage,type Server,type ServerResponse} from 'node:http';
import {WebSocketServer,type WebSocket} from 'ws';

export const TOKEN='fake-discord-bot-token-for-tests-only-not-a-real-token';
export const BOT='999000111',OWNER='123456789',CHANNEL='4242424242',GUILD='31313131';

/** Discord's REST API and gateway as far as live replies need them: messages that can be edited, and threads. */
type OutgoingDiscord=Record<string,unknown>&{message_reference?:{message_id:string;fail_if_not_exists?:boolean};allowed_mentions?:{parse?:string[];users?:string[];replied_user?:boolean};flags?:number};

export class FakeDiscord {
 /** The typing indicators the bot sent, by channel. */
 readonly typings:{channel:string;at:number}[]=[];
 readonly requests:{method:string;path:string;body:Record<string,unknown>|undefined}[]=[];
 /** Files the bot uploaded with a message (multipart), e.g. a spoken answer. */
 readonly uploads:{channel:string;filename:string;size:number;payload:Record<string,unknown>}[]=[];
 /** What happens to messages with files: refused with a status, or `lost` — posted, but answered with a 500 as if they had failed. */
 files:number|'ok'|'lost'='ok';
 /** Flush response headers, but never finish the response body. */
 hangBodyOnce?: (method:string,path:string)=>boolean;
 hungBodiesClosed=0;
 /** Test-controlled gate between receipt of a REST request and its dispatch. */
 beforeRest?: (method:string,path:string,body:Record<string,unknown>|undefined)=>Promise<void>;
 /** Apply an edit once, but return 500 instead of acknowledging it. */
 loseEditOnce?: (content:string)=>boolean;
 /** Return a long retry_after once, without actually blocking other endpoints. */
 limitOnce?: (method:string,path:string)=>boolean;
 readonly messages=new Map<string,{channel:string;content:string;history:string[];body:OutgoingDiscord}>();
 readonly deletedTargets=new Set<string>();
 /** Threads the bot opened: `created` is the name it was opened with, `name` the name it has now (after renames); `tags` the forum tags applied to it. */
 readonly threads:{id:string;parent:string;name:string;created:string;tags?:string[]}[]=[];
 /** Changes of a channel or thread other than its name alone (applied_tags, available_tags), in order. */
 readonly channelPatches:{id:string;body:Record<string,unknown>;status:number}[]=[];
 /** Answer the creation of forum posts with 403 (the bot may not post in the forum). */
 refuseForumPosts=false;
 /** Answer changes of forum tags (available_tags) with 403 (no Manage Channels). */
 refuseTagEdits=false;
 refuseThreads=false;
 /** Threads the server lists as active (GET /guilds/{g}/threads/active), by server. */
 readonly activeThreads=new Map<string,{id:string;parent_id:string;name:string;owner_id:string;last_message_id?:string}[]>();
 /** Channels whose messages can be read back, besides the threads the bot opened. */
 readonly readable=new Set<string>();
 /** Threads archived or taken out of the archive (PATCH /channels/{id} {archived}), in order. */
 readonly archives:{id:string;archived:boolean}[]=[];
 /** Answer a request 429 with the `retry_after` (seconds) this returns, when it returns one. */
 rateLimit?:(method:string,path:string)=>number|undefined;
 /** Channels whose new messages are refused with this status (403: no permission, 404: the channel was deleted), e.g. a report route gone bad. */
 readonly refuseMessagesIn=new Map<string,number>();
 /** Answer renames of threads and posts with 403 (the bot lacks Manage Threads for a post somebody else made). */
 refuseRenames=false;
 /** Renames of a channel or thread (PATCH /channels/{id} with a name), in order, with the status each one got. */
 readonly renames:{id:string;name:string;status:number}[]=[];
 /** The next `remaining` renames are answered 429 with this `retry_after` (seconds), as Discord limits thread renames. */
 limitRenames={remaining:0,retryAfter:0.05};
 /** Reaction calls (PUT adds, DELETE removes) of the bot on messages, in order; `reactionsOn` is what each message carries now. */
 readonly reactions:{method:'PUT'|'DELETE';channel:string;message:string;emoji:string}[]=[];
 readonly reactionsOn=new Map<string,Set<string>>();
 /** Answer every reaction request with this status (403: the bot may not add reactions). */
 reactionStatus=0;
 /** Answers to interactions (clicks, menus, forms), in the order Discord received them. */
 readonly callbacks:{id:string;token:string;body:{type:number;data?:Record<string,unknown>}}[]=[];
 /** Channels and servers the bot can see, as Discord would answer for them; a thread or forum post has its `parent`, a forum its `tags`, a post the tags `applied` to it. */
 readonly channelInfo=new Map<string,{guild:string;name:string;type:number;parent?:string;owner?:string;tags?:{id:string;name:string}[];applied?:string[];overwrites?:{id:string;type:number;allow:string;deny:string}[]}>();
 /** Channels the bot asked to create (POST /guilds/{g}/channels), with the status each got (project channels and task forums). */
 readonly createdChannels:{guild:string;body:Record<string,unknown>;status:number}[]=[];
 /** Answer channel creation with 403 (no Manage Channels). */
 refuseChannelCreate=false;
 /** Answer the creation of forums with 400, as a server without the Community feature does. */
 forumsUnsupported=false;
 /** When set, creating a channel with permission overwrites that allow or deny any other bit is answered 403 (the bot lacks those permissions). */
 overwriteBits:bigint|null=null;
 readonly guildNames=new Map<string,string>();
 /** The intents of each identify, and whether the privileged Message Content intent is refused as it is until it is switched on in the portal. */
 readonly identifies:number[]=[];
 rejectContentIntent=false;
 /** Files on the CDN, by path, and the authorization header each CDN request came with (it must never carry the bot token). */
 readonly cdn=new Map<string,{type:string;data:Buffer}>();
 readonly cdnAuth:(string|undefined)[]=[];
 /** Bodies of each bulk overwrite of the bot's global commands, by application. */
 readonly commandSets:{application:string;body:unknown}[]=[];
 refuseCommands=false;
 /** PATCH /users/@me (avatar, banner, username) and PATCH /applications/@me (description) bodies, and presences sent with gateway op 3. */
 readonly userPatches:Record<string,unknown>[]=[];
 readonly applicationPatches:Record<string,unknown>[]=[];
 readonly presences:Record<string,unknown>[]=[];
 /** Statuses to answer the next profile patches with, by key ('avatar','banner','description'); 429 carries retry_after. */
 profileStatus:Partial<Record<'avatar'|'banner'|'description',number>>={};
 /** Edits of an interaction's original response and its follow-ups, as Discord received them. */
 readonly webhooks:{method:string;application:string;token:string;original:boolean;body:Record<string,unknown>}[]=[];
 /** Every edit of a bot message (PATCH /channels/{c}/messages/{m}) with its whole body (embeds and components too), in order. */
 readonly edits:{channel:string;message:string;body:Record<string,unknown>}[]=[];
 /** Bot messages deleted (DELETE /channels/{c}/messages/{m}), with the content they had; `refuseDeletes` answers 403 instead. */
 readonly deleted:{channel:string;message:string;content:string}[]=[];
 refuseDeletes=false;
 /** Users Discord knows by id (GET /users/{id}), the members of each server with their nicknames, and whether the Server Members intent is off (member search answers 403). */
 readonly userInfo=new Map<string,{username:string;global_name?:string|null;avatar?:string|null;bot?:boolean}>();
 readonly members=new Map<string,Map<string,{nick?:string|null}>>();
 refuseMembers=false;
 private socket?:WebSocket;private seq=0;private ids=5_000_000;
 readonly http:Server;readonly sockets:WebSocketServer;port=0;
 constructor(){
  this.http=createServer((request,response)=>void this.rest(request,response));
  this.sockets=new WebSocketServer({server:this.http});
  this.sockets.on('connection',socket=>{
   this.socket=socket;
   socket.send(JSON.stringify({op:10,d:{heartbeat_interval:600000}}));
   socket.on('message',raw=>{
    const frame=JSON.parse(String(raw)) as {op:number};
    if(frame.op===2){
     const intents=Number((frame as unknown as {d:{intents:number}}).d.intents);
     this.identifies.push(intents);
     if(this.rejectContentIntent&&(intents&(1<<15))){socket.close(4014);return;}
    }
    if(frame.op===2)this.send(0,'READY',{resume_gateway_url:'ws://127.0.0.1:'+this.port,session_id:'session-1',user:{id:BOT,username:'agentbot'},application:{id:BOT}});
    if(frame.op===3)this.presences.push((frame as unknown as {d:Record<string,unknown>}).d);
    if(frame.op===1)socket.send(JSON.stringify({op:11}));
   });
  });
 }
 async listen(){await new Promise<void>(resolve=>this.http.listen(0,'127.0.0.1',resolve));this.port=(this.http.address() as {port:number}).port;}
 async close(){for(const client of this.sockets.clients)client.terminate();await new Promise(resolve=>this.sockets.close(resolve));await new Promise(resolve=>this.http.close(resolve));}
 get apiBase(){return 'http://127.0.0.1:'+this.port;}
 send(op:number,type:string|null,data:unknown){this.socket?.send(JSON.stringify({op,t:type,s:op===0?++this.seq:null,d:data}));}
 message(content:string,extra:Record<string,unknown>={}){
  const id=String(Math.floor(Math.random()*1e15)+1e15);
  this.send(0,'MESSAGE_CREATE',{id,channel_id:CHANNEL,content,author:{id:OWNER},mentions:[],...extra});
  return id;
 }
 /** Puts a file on the CDN and returns the attachment object a message carries for it. */
 attach(name:string,type:string,data:Buffer){
  const path='/attachments/'+CHANNEL+'/'+(++this.ids)+'/'+encodeURIComponent(name);
  this.cdn.set(path,{type,data});
  return {id:String(this.ids),filename:name,size:data.byteLength,url:this.apiBase+path,content_type:type};
 }
 /** A click, menu choice (type 3) or submitted form (type 5) on a message the bot posted. */
 interact(type:3|5,message:string,data:Record<string,unknown>,user:string=OWNER,channel:string=CHANNEL){
  const id=String(Math.floor(Math.random()*1e15)+1e15);
  this.send(0,'INTERACTION_CREATE',{id,token:'itok-'+id,type,channel_id:channel,user:{id:user,username:'alex'},message:{id:message},data});
  return id;
 }
 /** A slash command (interaction type 2) typed by `user`, in a DM unless `extra` gives a guild_id. */
 command(name:string,options:{name:string;type?:number;value:string|number|boolean}[]=[],extra:Record<string,unknown>={},user:string=OWNER){
  const id=String(Math.floor(Math.random()*1e15)+1e15);
  this.send(0,'INTERACTION_CREATE',{id,token:'ctok-'+id,type:2,application_id:BOT,channel_id:CHANNEL,user:{id:user,username:'alex'},data:{id:'1'+id.slice(1),name,type:1,options:options.map(option=>({type:3,...option}))},...extra});
  return id;
 }
 /** Close the gateway socket so the bot reconnects (a fresh identify after an invalid session code). */
 closeSocket(code:number){this.socket?.close(code);}
 in(channel:string){return [...this.messages.values()].filter(message=>message.channel===channel);}
 private json(response:ServerResponse,status:number,value:unknown){response.writeHead(status,{'content-type':'application/json'}).end(JSON.stringify(value));}
 private async rest(request:IncomingMessage,response:ServerResponse){
  const chunks:Buffer[]=[];for await(const chunk of request)chunks.push(chunk as Buffer);
  const text=Buffer.concat(chunks).toString('utf8'),url=request.url??'',method=request.method??'GET';
  // A file upload (multipart): the JSON part is the message, and the file is recorded in `uploads`.
  const multipart=String(request.headers['content-type']??'').startsWith('multipart/');
  const payload=multipart?/name="payload_json"\r\n\r\n([\s\S]*?)\r\n--/.exec(text)?.[1]:undefined;
  if(multipart&&payload){const file=/filename="([^"]+)"/.exec(text);const channel=/^\/channels\/(\d+)\/messages$/.exec(request.url??'')?.[1];if(file&&channel)this.uploads.push({channel,filename:file[1]!,size:Buffer.concat(chunks).byteLength,payload:JSON.parse(payload) as Record<string,unknown>});}
  const body=multipart?payload?JSON.parse(payload) as Record<string,unknown>:{}:text?JSON.parse(text) as Record<string,unknown>:undefined;
  if(url.startsWith('/attachments/')&&method==='GET'){
   this.cdnAuth.push(request.headers.authorization);
   const file=this.cdn.get(url);
   if(!file){response.writeHead(404).end();return;}
   response.writeHead(200,{'content-type':file.type,'content-length':String(file.data.byteLength)}).end(file.data);return;
  }
  if(request.headers.authorization!=='Bot '+TOKEN){response.writeHead(401).end('{}');return;}
  if(url==='/gateway/bot'){this.json(response,200,{url:'ws://127.0.0.1:'+this.port});return;}
  if(url==='/users/@me'&&method==='PATCH'){
   this.requests.push({method,path:url,body});
   const key=body&&'avatar' in body?'avatar':'banner',status=this.profileStatus[key];
   if(status){this.json(response,status,status===429?{message:'You are being rate limited.',retry_after:60,global:false}:{code:50001,message:'Missing Access'});return;}
   this.userPatches.push(body!);this.json(response,200,{id:BOT,username:'agentbot'});return;
  }
  if(url==='/applications/@me'&&method==='PATCH'){
   this.requests.push({method,path:url,body});
   const status=this.profileStatus.description;
   if(status){this.json(response,status,status===429?{message:'You are being rate limited.',retry_after:60,global:false}:{code:50001,message:'Missing Access'});return;}
   this.applicationPatches.push(body!);this.json(response,200,{id:BOT});return;
  }
  if(url==='/users/@me'){this.json(response,200,{id:BOT,username:'agentbot'});return;}
  if(url==='/users/@me/guilds'){this.json(response,200,[...this.guildNames].map(([id,name])=>({id,name})));return;}
  if(url==='/users/@me/channels'){this.json(response,200,{id:'77'+OWNER});return;}
  const reaction=/^\/channels\/(\d+)\/messages\/(\d+)\/reactions\/([^/]+)\/@me$/.exec(url);
  if(reaction&&(method==='PUT'||method==='DELETE')){
   const emoji=decodeURIComponent(reaction[3]!);
   this.reactions.push({method,channel:reaction[1]!,message:reaction[2]!,emoji});
   if(this.reactionStatus){this.json(response,this.reactionStatus,{code:50013,message:'Missing Permissions'});return;}
   const set=this.reactionsOn.get(reaction[2]!)??new Set<string>();this.reactionsOn.set(reaction[2]!,set);
   if(method==='PUT')set.add(emoji);else set.delete(emoji);
   response.writeHead(204).end();return;
  }
  this.requests.push({method,path:url,body});
  if(url.startsWith('/users/@me/guilds')){this.json(response,200,[...this.guildNames].map(([id,name])=>({id,name,owner:false,permissions:'0'})));return;}
  const person=/^\/users\/(\d+)$/.exec(url);
  if(person&&method==='GET'){const user=this.userInfo.get(person[1]!);if(!user){this.json(response,404,{code:10013,message:'Unknown User'});return;}this.json(response,200,{id:person[1],discriminator:'0',...user});return;}
  const member=/^\/guilds\/(\d+)\/members\/(\d+)$/.exec(url);
  if(member&&method==='GET'){const entry=this.members.get(member[1]!)?.get(member[2]!),user=this.userInfo.get(member[2]!);if(!entry||!user){this.json(response,404,{code:10007,message:'Unknown Member'});return;}this.json(response,200,{user:{id:member[2],...user},nick:entry.nick??null,roles:[]});return;}
  const search=/^\/guilds\/(\d+)\/members\/search\?(.*)$/.exec(url);
  if(search&&method==='GET'){
   if(this.refuseMembers){this.json(response,403,{code:50001,message:'Missing Access'});return;}
   const params=new URLSearchParams(search[2]),needle=(params.get('query')??'').toLowerCase();
   const hits=[...(this.members.get(search[1]!)??[])].flatMap(([id,entry])=>{const user=this.userInfo.get(id);return user&&[user.username,user.global_name,entry.nick].some(value=>value?.toLowerCase().startsWith(needle))?[{user:{id,...user},nick:entry.nick??null,roles:[]}]:[];});
   this.json(response,200,hits.slice(0,Number(params.get('limit')??1)));return;
  }
  if(this.beforeRest)await this.beforeRest(method,url,body);
  let info=/^\/channels\/(\d+)$/.exec(url);
  // A forum's tags (available_tags): new ones get ids, as Discord gives them.
  if(info&&method==='PATCH'&&Array.isArray(body?.available_tags)){
   const channel=this.channelInfo.get(info[1]!);
   if(this.refuseTagEdits||!channel){this.channelPatches.push({id:info[1]!,body:body!,status:403});this.json(response,403,{code:50013,message:'Missing Permissions'});return;}
   channel.tags=(body.available_tags as {id?:string;name:string}[]).map(tag=>({...tag,id:tag.id??String(++this.ids),name:tag.name}));
   this.channelPatches.push({id:info[1]!,body:body!,status:200});
   this.json(response,200,{id:info[1],guild_id:channel.guild,name:channel.name,type:channel.type,available_tags:channel.tags});return;
  }
  if(info&&method==='PATCH'&&(typeof body?.name==='string'||Array.isArray(body?.applied_tags)||typeof body?.archived==='boolean')){
   const thread=this.threads.find(item=>item.id===info![1]),channel=this.channelInfo.get(info[1]!);
   const name=typeof body!.name==='string'?body!.name:undefined,tags=Array.isArray(body!.applied_tags)?body!.applied_tags as string[]:undefined;
   if(this.refuseRenames&&(name!==undefined||tags)){if(name!==undefined)this.renames.push({id:info[1]!,name,status:403});this.json(response,403,{code:50013,message:'Missing Permissions'});return;}
   if(name!==undefined&&this.limitRenames.remaining>0){this.limitRenames.remaining--;this.renames.push({id:info[1]!,name,status:429});this.json(response,429,{message:'You are being rate limited.',retry_after:this.limitRenames.retryAfter,global:false});return;}
   if(!thread&&!channel){if(name!==undefined)this.renames.push({id:info[1]!,name,status:404});this.json(response,404,{code:10003,message:'Unknown Channel'});return;}
   if(thread&&name!==undefined)thread.name=name;
   if(thread&&tags)thread.tags=tags;
   if(typeof body!.archived==='boolean')this.archives.push({id:info[1]!,archived:body!.archived});
   if(channel&&name!==undefined)channel.name=name;
   if(channel&&tags)channel.applied=tags;
   if(name!==undefined)this.renames.push({id:info[1]!,name,status:200});
   if(tags)this.channelPatches.push({id:info[1]!,body:body!,status:200});
   this.json(response,200,{id:info[1],type:11,name:thread?.name??channel?.name,...channel?.parent?{parent_id:channel.parent}:{},...tags?{applied_tags:tags}:{}});return;
  }
  if(info&&method==='GET'){const channel=this.channelInfo.get(info[1]!);if(!channel){this.json(response,404,{code:10003,message:'Unknown Channel'});return;}this.json(response,200,{id:info[1],guild_id:channel.guild,name:channel.name,type:channel.type,...channel.owner?{owner_id:channel.owner}:{},...channel.parent?{parent_id:channel.parent}:{},...channel.tags?{available_tags:channel.tags}:{},...channel.applied?{applied_tags:channel.applied}:{},...channel.overwrites?{permission_overwrites:channel.overwrites}:{}});return;}
  info=/^\/guilds\/(\d+)\/channels$/.exec(url);
  if(info&&method==='GET'){this.json(response,200,[...this.channelInfo].filter(([,channel])=>channel.guild===info![1]&&channel.type!==11).map(([id,channel])=>({id,type:channel.type,name:channel.name,guild_id:channel.guild,parent_id:channel.parent??null})));return;}
  if(info&&method==='POST'){
   const guild=info[1]!,type=Number(body?.type??0),overwrites=(body?.permission_overwrites??[]) as {id:string;type:number;allow:string;deny:string}[];
   const outside=this.overwriteBits!==null&&overwrites.some(item=>(BigInt(item.allow)|BigInt(item.deny))&~this.overwriteBits!);
   const status=this.refuseChannelCreate||outside?403:this.forumsUnsupported&&type===15?400:201;
   this.createdChannels.push({guild,body:body!,status});
   if(status!==201){this.json(response,status,status===403?{code:50013,message:'Missing Permissions'}:{code:50035,message:'Invalid Form Body'});return;}
   const id=String(++this.ids),name=String(body?.name),parent=typeof body?.parent_id==='string'?body.parent_id:undefined;
   const tags=Array.isArray(body?.available_tags)?(body.available_tags as {name:string}[]).map(tag=>({id:String(++this.ids),name:tag.name})):undefined;
   this.channelInfo.set(id,{guild,name,type,...parent?{parent}:{},...tags?{tags}:{},overwrites});
   this.json(response,201,{id,type,name,guild_id:guild,...parent?{parent_id:parent}:{},...tags?{available_tags:tags}:{},permission_overwrites:overwrites});return;
  }
  info=/^\/guilds\/(\d+)$/.exec(url);
  if(info&&method==='GET'){const name=this.guildNames.get(info[1]!);if(name===undefined){this.json(response,404,{code:10004});return;}this.json(response,200,{id:info[1],name});return;}
  const wait=this.rateLimit?.(method,url);
  if(wait!==undefined){this.json(response,429,{retry_after:wait,global:false});return;}
  const listed=/^\/guilds\/(\d+)\/threads\/active$/.exec(url);
  if(listed&&method==='GET'){this.json(response,200,{threads:(this.activeThreads.get(listed[1]!)??[]).map(item=>({...item,thread_metadata:{archived:false}})),members:[]});return;}
  // A thread's messages, newest first; `after` gives the oldest ones after it, as Discord does.
  const read=/^\/channels\/(\d+)\/messages\?(.*)$/.exec(url);
  if(read&&method==='GET'&&(this.readable.has(read[1]!)||this.threads.some(thread=>thread.id===read[1]))){
   const params=new URLSearchParams(read[2]),limit=Number(params.get('limit')??50),after=params.get('after');
   const all=[...this.messages].filter(([,message])=>message.channel===read[1]).sort(([a],[b])=>BigInt(a)<BigInt(b)?-1:1);
   const picked=after===null?all.slice(-limit):all.filter(([id])=>BigInt(id)>BigInt(after)).slice(0,limit);
   this.json(response,200,picked.reverse().map(([id,message])=>({id,channel_id:read[1],content:message.content,author:(message.body.author as {id:string}|undefined)??{id:BOT}})));return;
  }
  if(this.hangBodyOnce?.(method,url)){
   delete this.hangBodyOnce;response.once('close',()=>{this.hungBodiesClosed++;});response.writeHead(200,{'Content-Type':'application/json'});response.write('{');return;
  }
  if(this.limitOnce?.(method,url)){
   delete this.limitOnce;this.json(response,429,{retry_after:120});return;
  }
  const callback=/^\/interactions\/(\d+)\/([^/]+)\/callback$/.exec(url);
  if(callback&&method==='POST'){this.callbacks.push({id:callback[1]!,token:callback[2]!,body:body as {type:number}});response.writeHead(204).end();return;}
  const commands=/^\/applications\/(\d+)\/commands$/.exec(url);
  if(commands&&method==='PUT'){
   if(this.refuseCommands){this.json(response,403,{code:50001});return;}
   this.commandSets.push({application:commands[1]!,body});this.json(response,200,body);return;
  }
  if(multipart&&typeof this.files==='number'){this.json(response,this.files,{code:50013,message:'Missing Permissions'});return;}
  const hook=/^\/webhooks\/(\d+)\/([^/]+)(\/messages\/(?:@original|\d+))?$/.exec(url);
  if(hook&&(method==='PATCH'&&hook[3]||method==='POST'&&!hook[3])){
   this.webhooks.push({method,application:hook[1]!,token:hook[2]!,original:!!hook[3]?.endsWith('@original'),body:body!});
   this.json(response,200,{id:String(++this.ids)});return;
  }
  let match=/^\/channels\/(\d+)\/typing$/.exec(url);
  if(match){this.typings.push({channel:match[1]!,at:Date.now()});response.writeHead(204).end();return;}
  match=/^\/channels\/(\d+)\/threads$/.exec(url);
  const where=match?this.channelInfo.get(match[1]!):undefined;
  // Discord has no thread inside a thread.
  if(match&&method==='POST'&&where&&[10,11,12].includes(where.type)){this.json(response,400,{code:50024,message:'Cannot execute action on this channel type'});return;}
  // A post of a forum or media channel: created with its first message, which it must have.
  if(match&&method==='POST'&&where&&(where.type===15||where.type===16)){
   const first=body?.message as {content?:string}|undefined;
   if(this.refuseForumPosts){this.json(response,403,{code:50013,message:'Missing Permissions'});return;}
   if(!first?.content){this.json(response,400,{code:50006,message:'Cannot send an empty message'});return;}
   const id=String(++this.ids),name=String(body?.name),tags=Array.isArray(body?.applied_tags)?body!.applied_tags as string[]:[];
   this.threads.push({id,parent:match[1]!,name,created:name,tags});
   this.channelInfo.set(id,{guild:where.guild,name,type:11,parent:match[1]!,applied:tags});
   // The post's first message has the post's id.
   this.messages.set(id,{channel:id,content:first.content,history:[first.content],body:first as Record<string,unknown>});
   this.json(response,201,{id,type:11,guild_id:where.guild,parent_id:match[1],name,applied_tags:tags,message:{id,channel_id:id,content:first.content}});return;
  }
  if(match&&method==='POST'){
   if(this.refuseThreads){this.json(response,403,{code:50013,message:'Missing Permissions'});return;}
   const id=String(++this.ids);this.threads.push({id,parent:match[1]!,name:String(body?.name),created:String(body?.name)});
   // A thread of a channel the test describes: Discord says where it is and that the bot opened it.
   if(where){this.channelInfo.set(id,{guild:where.guild,name:String(body?.name),type:11,parent:match[1]!,owner:BOT});this.json(response,201,{id,type:11,name:String(body?.name),guild_id:where.guild,parent_id:match[1],owner_id:BOT});return;}
   this.json(response,201,{id,type:11});return;
  }
  match=/^\/channels\/(\d+)\/messages$/.exec(url);
  if(match&&method==='POST'){
   const refusal=this.refuseMessagesIn.get(match[1]!);
   if(refusal){this.json(response,refusal,refusal===404?{code:10003,message:'Unknown Channel'}:{code:50013,message:'Missing Permissions'});return;}
   const ref=(body as OutgoingDiscord|undefined)?.message_reference;
   if(ref&&this.deletedTargets.has(ref.message_id)&&ref.fail_if_not_exists!==false){this.json(response,400,{code:50035,message:'Unknown message reference'});return;}
   // An enforced nonce: a message sent again is the one that is there already.
   const same=body?.enforce_nonce?[...this.messages].find(([,message])=>message.channel===match![1]&&message.body.nonce===body.nonce):undefined;
   if(same){this.json(response,200,{id:same[0],channel_id:match[1],attachments:same[1].body.attachments??[]});return;}
   const id=String(++this.ids),content=String(body?.content);
   this.messages.set(id,{channel:match[1]!,content,history:[content],body:body!});
   if(multipart&&this.files==='lost'){this.json(response,500,{});return;}
   this.json(response,200,{id,channel_id:match[1],attachments:body?.attachments??[]});return;
  }
  match=/^\/channels\/(\d+)\/messages\/(\d+)$/.exec(url);
  if(match&&method==='PATCH'){
   const message=this.messages.get(match[2]!);
   if(!message||message.channel!==match[1]){this.json(response,404,{code:10008});return;}
   message.content=String(body?.content);message.history.push(message.content);this.edits.push({channel:match[1]!,message:match[2]!,body:body!});
   if(this.loseEditOnce?.(message.content)){delete this.loseEditOnce;this.json(response,500,{});return;}
   this.json(response,200,{id:match[2]});return;
  }
  if(match&&method==='DELETE'){
   const message=this.messages.get(match[2]!);
   if(!message||message.channel!==match[1]||this.refuseDeletes){this.json(response,this.refuseDeletes?403:404,{code:this.refuseDeletes?50013:10008});return;}
   this.messages.delete(match[2]!);this.deleted.push({channel:match[1]!,message:match[2]!,content:message.content});response.writeHead(204).end();return;
  }
  response.writeHead(404).end('{}');
 }
}

