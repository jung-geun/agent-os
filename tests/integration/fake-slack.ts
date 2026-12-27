import {randomUUID} from 'node:crypto';
import {createServer,type IncomingMessage,type Server,type ServerResponse} from 'node:http';
import {WebSocketServer,type WebSocket} from 'ws';

export const SLACK_BOT_TOKEN='xoxb-fake-bot-token-for-tests-only';
export const SLACK_APP_TOKEN='xapp-fake-app-token-for-tests-only';
export const SLACK_BOT_USER='U0AGENTOSBOT';
export const SLACK_TEAM='T0FAKETEAM';
export const allSlackScopes='chat:write,im:history,app_mentions:read,channels:history,reactions:write,files:read,users:read';

/** One Web API request the fake received: method, form parameters (JSON ones decoded) and the time it arrived. */
export interface SlackCall {method:string;params:Record<string,unknown>&{thread_ts?:string;reply_broadcast?:string;link_names?:string};at:number;/** The ts a chat.postMessage got. */ts?:string}

/**
 * A local stand-in for Slack (https://docs.slack.dev): the Web API methods the channel calls (auth.test, apps.connections.open,
 * chat.postMessage/update/delete/postEphemeral, reactions.add/remove, users.info, files.info), Slack-hosted file downloads
 * (Bearer bot token) and Socket Mode: apps.connections.open hands out a ws:// URL on the same server, which says `hello` and then
 * carries envelopes the tests push (events_api, interactive, slash_commands, disconnect). Envelopes the bot acknowledges are
 * recorded in `acks`. Nothing leaves the machine.
 */
export class FakeSlack {
 readonly channels=new Map<string,{name:string;is_channel?:boolean;is_group?:boolean;is_mpim?:boolean;is_archived?:boolean}>();
 readonly calls:SlackCall[]=[];
 readonly acks:{envelope_id:string;payload?:unknown}[]=[];
 readonly files=new Map<string,Buffer>();
 /** Methods that fail once (e.g. 429 with Retry-After). */
 readonly failOnce=new Map<string,{status:number;error:string;retryAfter?:number}>();
 scopes=allSlackScopes;
 /** Socket connections ever opened. */
 opened=0;
 private sockets:WebSocket[]=[];
 private nextTs=1;
 readonly http:Server;readonly wss:WebSocketServer;port=0;
 constructor(){
  this.http=createServer((request,response)=>void this.handle(request,response));
  this.wss=new WebSocketServer({server:this.http,path:'/link'});
  this.wss.on('connection',socket=>{
   this.opened++;this.sockets.push(socket);
   socket.on('message',data=>{try{this.acks.push(JSON.parse(String(data)) as {envelope_id:string});}catch{/* not JSON */}});
   socket.on('close',()=>{this.sockets=this.sockets.filter(item=>item!==socket);});
   socket.send(JSON.stringify({type:'hello',num_connections:this.sockets.length,debug_info:{host:'fake',approximate_connection_time:3600},connection_info:{app_id:'A0FAKEAPP'}}));
  });
 }
 async listen(){await new Promise<void>(resolve=>this.http.listen(0,'127.0.0.1',resolve));this.port=(this.http.address() as {port:number}).port;}
 async close(){for(const socket of this.wss.clients)socket.terminate();await new Promise(resolve=>this.wss.close(resolve));this.http.closeAllConnections();await new Promise(resolve=>this.http.close(resolve));}
 get apiBase(){return 'http://127.0.0.1:'+this.port+'/api';}
 get fileOrigin(){return 'http://127.0.0.1:'+this.port;}
 get live(){return this.sockets.filter(socket=>socket.readyState===1).length;}

 /** Sends an envelope on the newest socket; returns its envelope id. */
 envelope(type:string,payload:unknown){
  const socket=this.sockets.at(-1);
  if(!socket)throw new Error('no Socket Mode connection');
  const envelope_id=randomUUID();
  socket.send(JSON.stringify({envelope_id,type,payload,accepts_response_payload:type!=='events_api'}));
  return envelope_id;
 }
 /** An Events API event; `eventId` repeats a delivery (Slack retries unacknowledged ones). */
 event(event:Record<string,unknown>,eventId:string=randomUUID()){return this.envelope('events_api',{type:'event_callback',team_id:SLACK_TEAM,api_app_id:'A0FAKEAPP',event_id:eventId,event_time:Math.floor(Date.now()/1000),event});}
 ts(){return '1765000000.'+String(this.nextTs++).padStart(6,'0');}
 /** A message from `user` in a DM (default channel D+user) or in `channel`; returns its ts. */
 message(user:string,text:string,extra:Record<string,unknown>={}){
  const ts=this.ts();
  this.event({type:'message',channel:'D'+user.slice(1),channel_type:'im',user,text,ts,event_ts:ts,team:SLACK_TEAM,...extra});
  return ts;
 }
 /** A click on a button (block_actions) of the bot's message `ts` in `channel`. */
 click(user:string,channel:string,ts:string,actionId:string,threadTs?:string){
  return this.envelope('interactive',{type:'block_actions',user:{id:user,username:'user'},team:{id:SLACK_TEAM},channel:{id:channel},container:{type:'message',message_ts:ts,channel_id:channel,...threadTs?{thread_ts:threadTs}:{}},message:{ts,...threadTs?{thread_ts:threadTs}:{}},trigger_id:'trig',actions:[{action_id:actionId,value:actionId,type:'button',action_ts:this.ts()}]});
 }
 slash(user:string,channel:string,command:string,text:string){return this.envelope('slash_commands',{command,text,user_id:user,user_name:'user',channel_id:channel,channel_name:'x',team_id:SLACK_TEAM,trigger_id:'trig-'+randomUUID(),response_url:'http://127.0.0.1/none'});}
 disconnect(reason:string){this.sockets.at(-1)?.send(JSON.stringify({type:'disconnect',reason,debug_info:{host:'fake'}}));}
 /** Drops the newest socket without a word (a network failure). */
 drop(){this.sockets.at(-1)?.terminate();}
 of(method:string){return this.calls.filter(call=>call.method===method);}
 posted(channel?:string){return this.of('chat.postMessage').filter(call=>channel===undefined||call.params.channel===channel);}

 private reply(response:ServerResponse,status:number,body:unknown,headers:Record<string,string>={}){response.writeHead(status,{'content-type':'application/json',...headers}).end(JSON.stringify(body));}
 private async handle(request:IncomingMessage,response:ServerResponse){
  const chunks:Buffer[]=[];for await(const chunk of request)chunks.push(chunk as Buffer);
  const url=new URL(request.url??'/','http://127.0.0.1'),auth=request.headers.authorization??'';
  const file=/^\/files\/(.+)$/.exec(url.pathname);
  if(file){
   // Without the token Slack answers with a login page, not the file.
   const data=auth==='Bearer '+SLACK_BOT_TOKEN?this.files.get(file[1]!):undefined;
   if(!data){response.writeHead(200,{'content-type':'text/html'}).end('<html>login</html>');return;}
   response.writeHead(200,{'content-type':'application/octet-stream'}).end(data);return;
  }
  const match=/^\/api\/([\w.]+)$/.exec(url.pathname);
  if(!match){response.writeHead(404).end();return;}
  const method=match[1]!,form=new URLSearchParams(Buffer.concat(chunks).toString('utf8')),params:Record<string,unknown>={};
  for(const [key,value] of form){try{params[key]=/^[[{]/.test(value)?JSON.parse(value):value;}catch{params[key]=value;}}
  const wanted=method==='apps.connections.open'?SLACK_APP_TOKEN:SLACK_BOT_TOKEN;
  if(auth!=='Bearer '+wanted){
   const appUsed=auth==='Bearer '+SLACK_APP_TOKEN||auth==='Bearer '+SLACK_BOT_TOKEN;
   this.reply(response,200,{ok:false,error:appUsed?'not_allowed_token_type':'invalid_auth'});return;
  }
  const call:SlackCall={method,params,at:Date.now()};
  this.calls.push(call);
  const failure=this.failOnce.get(method);
  if(failure){this.failOnce.delete(method);this.reply(response,failure.status,{ok:false,error:failure.error},failure.retryAfter!==undefined?{'retry-after':String(failure.retryAfter)}:{});return;}
  const ok=(body:Record<string,unknown>={},headers:Record<string,string>={})=>this.reply(response,200,{ok:true,...body},headers);
  switch(method){
   case 'auth.test':ok({url:'https://fake.slack.com/',team:'테스트 워크스페이스',user:'agentos',team_id:SLACK_TEAM,user_id:SLACK_BOT_USER,bot_id:'B0FAKEBOT'},{'x-oauth-scopes':this.scopes});return;
   case 'apps.connections.open':ok({url:'ws://127.0.0.1:'+this.port+'/link?ticket='+randomUUID()});return;
   case 'conversations.info':{const channel=this.channels.get(String(params.channel));if(channel)ok({channel:{id:params.channel,is_channel:true,...channel}});else this.reply(response,200,{ok:false,error:'channel_not_found'});return;}
   case 'chat.postMessage':call.ts=this.ts();ok({channel:params.channel,ts:call.ts,message:{text:params.text,ts:call.ts}});return;
   case 'chat.update':ok({channel:params.channel,ts:params.ts,text:params.text});return;
   case 'chat.postEphemeral':ok({message_ts:this.ts()});return;
   case 'users.info':{const id=String(params.user);ok({user:{id,name:'user_'+id.toLowerCase(),real_name:'Real '+id,profile:{display_name:'User'+id,real_name:'Real '+id}}});return;}
   case 'files.info':ok({file:{id:params.file,name:'late.png',mimetype:'image/png',size:10,url_private:this.fileOrigin+'/files/late.png'}});return;
   default:ok();
  }
 }
}
