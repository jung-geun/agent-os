/*
 * @agent-os/sdk — a thin TypeScript client for running the AgentOS agent from programs, scripts and CI (like the Claude Agent SDK's
 * `query()` and the Codex SDK's `thread.run()`), over POST /v1/agentos/exec with an owner-issued API token (scope `agent` or
 * `both`; 설정 → API 토큰). No dependencies: only `fetch`, so it runs on Node ≥ 18, Deno, Bun and in bundlers.
 *
 *   const agentos = new AgentOS({baseUrl: 'https://agentos.example.ts.net', token: process.env.AGENTOS_API_TOKEN!});
 *   const result = await agentos.exec('README를 한 문단으로 요약해');
 *   for await (const event of agentos.stream('테스트를 돌려 봐')) console.log(event.type);
 *   const session = agentos.session();          // a conversation: the first call creates it, later calls continue it
 *   const review = await session.exec<{risk: number}>('위험도를 매겨', {outputSchema: {...}});
 *
 * The types mirror packages/contracts/src/native-exec.ts (kept here so the SDK does not depend on the monorepo); the server is the
 * judge of every value. Errors: AgentOSError for HTTP and transport failures (status, code); a run that ends badly is a result with
 * `ok: false` and its `status` (failed, cancelled, interrupted, blocked, max_turns, schema_failed) — `exec` never throws for it unless
 * `throwOnFailure` is set.
 */

export type PermissionMode='auto'|'manual'|'acceptEdits'|'plan'|'full'|'dontAsk';
export type Effort='auto'|'off'|'minimal'|'low'|'medium'|'high'|'xhigh';
export type ExecStatus='succeeded'|'failed'|'cancelled'|'interrupted'|'blocked'|'max_turns'|'schema_failed';
/** A JSON Schema object (draft 2020-12 subset the server checks: type, properties, required, items, enum, const, anyOf, $defs/$ref…). */
export type JsonSchema=Record<string,unknown>;

export interface ExecOptions {
 /** "<id>", part of a model name, or "<provider>/<id>" (as `/model` takes it); a token with an allowed-model list may only name those. */
 model?:string;
 effort?:Effort;
 /** The conversation's permission mode for this run. `full` is refused for API tokens. Without it a confirmation card ends the run as `blocked`. */
 mode?:PermissionMode;
 maxTurns?:number;
 /** Absolute folder on the AgentOS machine the agent should work in. */
 cwd?:string;
 /** The final answer must be one JSON value matching this schema (validated on the server, asked again once). */
 outputSchema?:JsonSchema;
 /** Title of a new conversation. */
 title?:string;
 /** Continue this conversation (one this token created). */
 sessionId?:string;
 /** Continue this token's last exec conversation. */
 continue?:boolean;
 /** Aborting closes the connection; the server cancels the run. */
 signal?:AbortSignal;
 /** Each event as it arrives (exec only; stream() yields them). */
 onEvent?:(event:ExecEvent)=>void;
 /** exec: throw AgentOSError when the run did not succeed (default false: the result says so). */
 throwOnFailure?:boolean;
}

export interface ExecResult<T=unknown> {
 ok:boolean;status:ExecStatus;
 /** What `agentos exec` exits with: 0 succeeded, 1 failed/cancelled, 3 blocked, 4 max_turns, 5 schema_failed. */
 exitCode:number;
 sessionId:string;runId:string|null;
 /** The final answer (for `blocked`, the question the run stopped on). */
 text:string;
 /** The validated JSON when `outputSchema` was given and the answer matched. */
 output?:T;
 /** Why the answer did not match the schema (`schema_failed`). */
 errors?:string[];
 turns:number;tokens:number;
 error:string|null;
}

export type ExecEvent=
 |{type:'started';sessionId:string;runId:string;mode:PermissionMode;model:string|null;continued:boolean}
 |{type:'text';runId:string;text:string;final:boolean}
 |{type:'tool.start';runId:string;toolCallId:string;name:string;brief:string}
 |{type:'tool.end';runId:string;toolCallId:string;name:string;ok:boolean;summary:string;durationMs:number|null}
 |{type:'turn';runId:string;turns:number;tokens:number}
 |{type:'retry';reason:'output_schema';runId:string;errors:string[]}
 |{type:'blocked';runId:string;reason:'confirmation_required'|'question';question:string}
 |({type:'result'}&ExecResult)
 |{type:'error';code:string;message:string};

export class AgentOSError extends Error {
 constructor(message:string,readonly status:number,readonly code:string,readonly result?:ExecResult){super(message);this.name='AgentOSError';}
}

export interface AgentOSOptions {
 /** Where AgentOS answers, e.g. https://agentos.example.ts.net (the /v1 API must be reachable from here; see 설정 → API 토큰 → 네트워크). */
 baseUrl:string;
 /** An API token `aos_api_…` with scope agent or both. */
 token:string;
 /** Another fetch (tests, proxies). */
 fetch?:typeof fetch;
 /** Extra request headers. */
 headers?:Record<string,string>;
}

/** An event stream that also gives the final result once it ended. */
export interface ExecStream<T=unknown> extends AsyncIterable<ExecEvent> {
 /** Resolves with the result (after the stream was read to its end, or reads it to its end when nobody iterates). */
 result:Promise<ExecResult<T>>;
}

const body=(prompt:string,options:ExecOptions)=>{
 const {signal:_signal,onEvent:_onEvent,throwOnFailure:_throw,...rest}=options;
 return JSON.stringify({prompt,...Object.fromEntries(Object.entries(rest).filter(([,value])=>value!==undefined)),stream:true});
};

export class AgentOS {
 private readonly base:string;
 constructor(private readonly options:AgentOSOptions){
  if(!options.baseUrl)throw new TypeError('baseUrl is required');
  if(!options.token)throw new TypeError('token is required');
  this.base=options.baseUrl.replace(/\/+$/,'');
 }

 /** The run's events as they happen, ending with the `result` event. */
 stream<T=unknown>(prompt:string,options:ExecOptions={}):ExecStream<T>{
  const settled=Promise.withResolvers<ExecResult<T>>();
  settled.promise.catch(()=>undefined);
  let started=false;
  const events=this.events<T>(prompt,options,settled);
  const iterator=events[Symbol.asyncIterator]();
  return {
   [Symbol.asyncIterator]:()=>{if(started)throw new Error('An ExecStream can be iterated only once.');started=true;return iterator;},
   get result(){
    if(!started){started=true;void (async()=>{try{for(let next=await iterator.next();!next.done;next=await iterator.next()){/* drain */}}catch{/* rejected through settled */}})();}
    return settled.promise;
   },
  };
 }

 /** Runs one instruction to its end. */
 async exec<T=unknown>(prompt:string,options:ExecOptions={}):Promise<ExecResult<T>>{
  const stream=this.stream<T>(prompt,options);
  for await(const event of stream)options.onEvent?.(event);
  const result=await stream.result;
  if(options.throwOnFailure&&!result.ok)throw new AgentOSError(result.error??'AgentOS run ended with '+result.status,200,result.status,result);
  return result;
 }

 /** A conversation: `id` is null until the first call created it; every later call continues it. */
 session(id?:string):Session{return new Session(this,id??null);}

 private async *events<T>(prompt:string,options:ExecOptions,settled:PromiseWithResolvers<ExecResult<T>>):AsyncGenerator<ExecEvent>{
  const fetcher=this.options.fetch??fetch;
  let response:Response;
  try{
   response=await fetcher(this.base+'/v1/agentos/exec',{method:'POST',signal:options.signal??null,body:body(prompt,options),
    headers:{...this.options.headers,authorization:'Bearer '+this.options.token,'content-type':'application/json',accept:'application/x-ndjson'}});
  }catch(error){const failure=new AgentOSError('AgentOS에 연결하지 못했습니다: '+(error instanceof Error?error.message:String(error)),0,'unreachable');settled.reject(failure);throw failure;}
  if(!response.ok){
   let message='AgentOS answered HTTP '+response.status,code='http_'+response.status;
   try{const data=await response.json() as {error?:{message?:string;code?:string|null;type?:string}};message=data.error?.message??message;code=data.error?.code??data.error?.type??code;}catch{/* not JSON */}
   const failure=new AgentOSError(message,response.status,code);settled.reject(failure);throw failure;
  }
  if(!response.body){const failure=new AgentOSError('AgentOS sent no body',response.status,'empty');settled.reject(failure);throw failure;}
  const reader=response.body.getReader(),decoder=new TextDecoder();
  let buffer='',result:ExecResult<T>|undefined,finished=false;
  const parse=(line:string):ExecEvent|undefined=>{
   if(!line.trim())return undefined;
   try{return JSON.parse(line) as ExecEvent;}catch{return undefined;}
  };
  try{
   for(;;){
    const {done,value}=await reader.read();
    if(value)buffer+=decoder.decode(value,{stream:true});
    if(done)buffer+=decoder.decode();
    for(let end=buffer.indexOf('\n');end>=0||done&&buffer;end=buffer.indexOf('\n')){
     const line=end>=0?buffer.slice(0,end):buffer;
     buffer=end>=0?buffer.slice(end+1):'';
     const event=parse(line);
     if(!event)continue;
     if(event.type==='error'){const failure=new AgentOSError(event.message,200,event.code);settled.reject(failure);throw failure;}
     if(event.type==='result'){const {type:_type,...rest}=event;result=rest as ExecResult<T>;}
     yield event;
    }
    if(done){finished=true;break;}
   }
  }catch(error){
   const failure=error instanceof AgentOSError?error:new AgentOSError(options.signal?.aborted?'aborted':'AgentOS 스트림이 끊겼습니다: '+(error instanceof Error?error.message:String(error)),0,options.signal?.aborted?'aborted':'stream_failed');
   settled.reject(failure);throw failure;
  }finally{
   // A consumer that stopped early (break): close the connection, which makes the server cancel the run.
   if(!finished&&!result){void reader.cancel().catch(()=>undefined);settled.reject(new AgentOSError('스트림을 결과 전에 닫았습니다.',0,'closed'));}
   reader.releaseLock();
  }
  if(!result){const failure=new AgentOSError('AgentOS가 결과 없이 스트림을 끝냈습니다.',0,'incomplete');settled.reject(failure);throw failure;}
  settled.resolve(result);
 }
}

/** One conversation (AgentOS session); see AgentOS.session(). */
export class Session {
 constructor(private readonly client:AgentOS,private current:string|null){}
 get id(){return this.current;}
 private options(options:ExecOptions):ExecOptions{
  if(options.sessionId||options.continue)throw new TypeError('A Session chooses its conversation itself.');
  return this.current?{...options,sessionId:this.current}:options;
 }
 private learn=(event:ExecEvent)=>{if(event.type==='started')this.current=event.sessionId;};
 async exec<T=unknown>(prompt:string,options:ExecOptions={}):Promise<ExecResult<T>>{
  const result=await this.client.exec<T>(prompt,{...this.options(options),onEvent:event=>{this.learn(event);options.onEvent?.(event);}});
  this.current=result.sessionId;
  return result;
 }
 stream<T=unknown>(prompt:string,options:ExecOptions={}):ExecStream<T>{
  const inner=this.client.stream<T>(prompt,this.options(options)),learn=this.learn,remember=(id:string)=>{this.current=id;};
  return {
   async *[Symbol.asyncIterator](){for await(const event of inner){learn(event);yield event;}},
   get result(){return inner.result.then(result=>{remember(result.sessionId);return result;});},
  };
 }
}
