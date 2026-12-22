import {createServer,type IncomingMessage,type Server,type ServerResponse} from 'node:http';

export const TELEGRAM_TOKEN='123456789:AAHfakeTokenForTestsOnly_abcdefghij';
export const TELEGRAM_BOT_ID=999000111;

/** One Bot API request the fake received (method name and JSON body), with the time it arrived. */
export interface TelegramCall {method:string;body:Record<string,unknown>&{disable_notification?:boolean;reply_parameters?:{message_id:number;allow_sending_without_reply?:boolean}};at:number;/** The message id a sendMessage got. */messageId?:number}

/**
 * A local stand-in for the Telegram Bot API (https://core.telegram.org/bots/api): getUpdates long polling, the methods the channel
 * calls (sendMessage, editMessageText, setMessageReaction, answerCallbackQuery, getFile …) and file downloads. Nothing leaves the
 * machine. Tests push updates with `message()` / `click()` and read what the bot did from `calls`.
 */
export class FakeTelegram {
 readonly calls:TelegramCall[]=[];
 readonly files=new Map<string,Buffer>();
 /** Methods that fail once with this code and description (e.g. 429 with retry_after). */
 readonly failOnce=new Map<string,{code:number;description:string;retryAfter?:number}>();
 /** Methods Telegram refuses every time. */
 readonly refuse=new Map<string,{code:number;description:string}>();
 private updates:{update_id:number;[key:string]:unknown}[]=[];
 private waiting:(()=>void)[]=[];
 private nextUpdate=1;private nextMessage=1000;
 readonly http:Server;port=0;
 constructor(){this.http=createServer((request,response)=>void this.handle(request,response));}
 async listen(){await new Promise<void>(resolve=>this.http.listen(0,'127.0.0.1',resolve));this.port=(this.http.address() as {port:number}).port;}
 async close(){for(const wake of this.waiting.splice(0))wake();this.http.closeAllConnections();await new Promise(resolve=>this.http.close(resolve));}
 get apiBase(){return 'http://127.0.0.1:'+this.port;}

 push(update:Record<string,unknown>){this.updates.push({update_id:this.nextUpdate++,...update});for(const wake of this.waiting.splice(0))wake();}
 /** A message from `from` (a user id) in `chat` (default: the DM with that user). Returns its message id. */
 message(from:number,text:string|undefined,extra:Record<string,unknown>={},chat?:{id:number;type:string;title?:string}){
  const message_id=this.nextMessage++;
  this.push({message:{message_id,from:{id:from,is_bot:false,first_name:'User'+from,username:'user'+from},chat:chat??{id:from,type:'private'},date:Math.floor(Date.now()/1000),...text===undefined?{}:{text},...extra}});
  return message_id;
 }
 /** A click on an inline button of the bot's message `messageId` in `chatId`. */
 click(from:number,chatId:number,messageId:number,data:string){
  const id='cb'+this.nextUpdate;
  this.push({callback_query:{id,from:{id:from,is_bot:false,first_name:'User'+from},data,message:{message_id:messageId,chat:{id:chatId,type:chatId<0?'supergroup':'private'}}}});
  return id;
 }
 of(method:string){return this.calls.filter(call=>call.method===method);}
 sent(chatId?:number){return this.of('sendMessage').filter(call=>chatId===undefined||String(call.body.chat_id)===String(chatId));}

 private reply(response:ServerResponse,status:number,body:unknown){response.writeHead(status,{'content-type':'application/json'}).end(JSON.stringify(body));}
 private async handle(request:IncomingMessage,response:ServerResponse){
  const chunks:Buffer[]=[];for await(const chunk of request)chunks.push(chunk as Buffer);
  const url=request.url??'';
  const file=/^\/file\/bot([^/]+)\/(.+)$/.exec(url);
  if(file){
   const data=file[1]===TELEGRAM_TOKEN?this.files.get(file[2]!):undefined;
   if(!data){response.writeHead(404).end();return;}
   response.writeHead(200,{'content-type':'application/octet-stream'}).end(data);return;
  }
  const match=/^\/bot([^/]+)\/(\w+)$/.exec(url);
  if(!match||match[1]!==TELEGRAM_TOKEN){this.reply(response,match?401:404,{ok:false,error_code:match?401:404,description:match?'Unauthorized':'Not Found'});return;}
  const method=match[2]!,text=Buffer.concat(chunks).toString('utf8');
  const multipart=(request.headers['content-type']??'').startsWith('multipart/form-data;');
  const body:TelegramCall['body']=multipart?Object.fromEntries([...text.matchAll(/name="([a-z_]+)"\r\n\r\n([^\r\n]*)/g)].map(([,key,value])=>[key,key==='disable_notification'?value==='true':key==='reply_parameters'?JSON.parse(value!):value])):text?JSON.parse(text):{};
  if(method!=='getUpdates')this.calls.push({method,body,at:Date.now()});
  const failure=this.failOnce.get(method)??this.refuse.get(method);
  if(failure){
   this.failOnce.delete(method);
   const retry='retryAfter' in failure?failure.retryAfter:undefined;
   this.reply(response,failure.code,{ok:false,error_code:failure.code,description:failure.description,...retry!==undefined?{parameters:{retry_after:retry}}:{}});return;
  }
  const ok=(result:unknown)=>this.reply(response,200,{ok:true,result});
  switch(method){
   case 'getMe':ok({id:TELEGRAM_BOT_ID,is_bot:true,first_name:'AgentOS',username:'agentos_test_bot',can_read_all_group_messages:false});return;
   case 'getWebhookInfo':ok({url:'',pending_update_count:0});return;
   case 'getUpdates':{
    const offset=Number(body.offset??0),timeout=Math.min(Number(body.timeout??0),2)*1000;
    this.updates=this.updates.filter(update=>update.update_id>=offset);
    if(!this.updates.length&&timeout>0)await new Promise<void>(resolve=>{const timer=setTimeout(resolve,timeout);this.waiting.push(()=>{clearTimeout(timer);resolve();});});
    ok(this.updates.filter(update=>update.update_id>=offset));return;
   }
   case 'sendDocument':
   case 'sendMessage':{const call=this.calls[this.calls.length-1]!;call.messageId=this.nextMessage++;ok({message_id:call.messageId,chat:{id:Number(body.chat_id),type:'private'},date:0,text:body.text});return;}
   case 'editMessageText':ok({message_id:Number(body.message_id),chat:{id:Number(body.chat_id),type:'private'},date:0,text:body.text});return;
   case 'getFile':ok({file_id:body.file_id,file_path:'photos/'+String(body.file_id)+'.jpg'});return;
   case 'getChat':ok({id:Number(body.chat_id),type:'supergroup',title:'테스트 그룹'});return;
   default:ok(true);
  }
 }
}
