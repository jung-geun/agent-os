/*
 * Ollama connections (2026-12-20, owner: "ollama 기반의 api 연결도 지원하게 해. 공식 ollama cloud 연결과 local ollama server 를 api 로
 * 연결하는걸 지원하게 해"): the parts every side shares — Control (apps/control/src/ollama-connections.ts), the settings screen
 * (apps/web/src/ollama-connect.tsx) and the CLI (scripts/agentos-cli/ollama-connect.ts). No Node imports: the browser bundles it.
 *
 * Two kinds:
 *   cloud  the hosted service at https://ollama.com, an API key as `Authorization: Bearer` (provider id `ollama-cloud`)
 *   local  an Ollama server on this computer or the LAN, default http://127.0.0.1:11434, no authentication; a reverse proxy in
 *          front of it may want a Bearer token (provider id `ollama`)
 * Both speak Ollama's own API (`/api/version`, `/api/tags`, `/api/show`, `/api/ps`, `/api/chat`), which the pinned provider worker
 * (packages/providers, the bundled OpenClaw `ollama` plugin) already streams. The cloud address and paths are the ones that plugin
 * uses; AgentOS has not called the hosted service with a real key (docs/ollama.md says so).
 *
 * The address rule below is only for these connections: a model server on loopback or a private address is the normal case here,
 * while every other outgoing request of AgentOS refuses them (native-web-guard.ts). Link-local and cloud metadata addresses stay
 * refused for Ollama too, and no redirect is followed.
 */

export const OLLAMA_LOCAL_URL='http://127.0.0.1:11434';
export const OLLAMA_CLOUD_URL='https://ollama.com';
export const OLLAMA_DEFAULT_PORT=11434;
export const ollamaProviderIds=['ollama','ollama-cloud'] as const;
export type OllamaProviderId=typeof ollamaProviderIds[number];
export type OllamaKind='cloud'|'local';
/** A model list read from the server is reused this long; "새로고침" reads it again at once. */
export const ollamaCacheMs=5*60_000;
/** The first request to a local model waits for it to be loaded into memory: its own, longer limit. */
export const ollamaFirstCallTimeoutMs=5*60_000;
/** Requests to one server at a time (the provider runtime already runs one stream per connection; probes share this bound). */
export const ollamaConcurrency=2;
/** Local models run with at most this context unless the model sets more (the provider plugin's cap for local servers). */
export const ollamaLocalContextCap=32_768;

export const isOllamaProvider=(providerId:string|null|undefined):providerId is OllamaProviderId=>providerId==='ollama'||providerId==='ollama-cloud';
export const ollamaKindOf=(providerId:string|null|undefined):OllamaKind|null=>providerId==='ollama-cloud'?'cloud':providerId==='ollama'?'local':null;

// ---- addresses ----
export type OllamaAddressClass='loopback'|'private'|'public'|'link-local'|'metadata'|'unspecified'|'multicast'|'reserved'|'invalid';
type V4=[number,number,number,number];
function parseV4(text:string):V4|null{
 const parts=text.split('.');
 if(parts.length!==4||!parts.every(part=>/^(0|[1-9]\d{0,2})$/.test(part)))return null;
 const numbers=parts.map(Number);
 return numbers.every(part=>part<=255)?numbers as V4:null;
}
function classifyV4([a,b,c,d]:V4):OllamaAddressClass{
 // Cloud metadata services: AWS/GCP/Azure/DigitalOcean 169.254.169.254, AWS ECS 169.254.170.2, Alibaba 100.100.100.200, Oracle 192.0.0.192.
 if(a===169&&b===254&&(c===169&&d===254||c===170&&d===2)||a===100&&b===100&&c===100&&d===200||a===192&&b===0&&c===0&&d===192)return 'metadata';
 if(a===0)return 'unspecified';
 if(a===127)return 'loopback';
 if(a===169&&b===254)return 'link-local';
 // RFC 1918 and the carrier-grade NAT range (100.64/10: Tailscale and other overlay networks put LAN-like hosts there).
 if(a===10||a===172&&b>=16&&b<=31||a===192&&b===168||a===100&&b>=64&&b<=127)return 'private';
 if(a>=224&&a<=239)return 'multicast';
 // 240/4, the IETF protocol block, the documentation ranges and the benchmarking range are nobody's model server.
 if(a>=240||a===192&&b===0&&(c===0||c===2)||a===198&&(b===18||b===19)||a===198&&b===51&&c===100||a===203&&b===0&&c===113)return 'reserved';
 return 'public';
}
/** Eight 16-bit groups of an IPv6 literal (no brackets, no zone), or null. */
function parseV6(input:string):number[]|null{
 let text=input.toLowerCase();
 if(text.includes('%'))return null;
 const dotted=/:(\d+\.\d+\.\d+\.\d+)$/.exec(text);
 if(dotted){const v4=parseV4(dotted[1]!);if(!v4)return null;text=text.slice(0,dotted.index)+':'+((v4[0]<<8)|v4[1]).toString(16)+':'+((v4[2]<<8)|v4[3]).toString(16);}
 const halves=text.split('::');
 if(halves.length>2)return null;
 const groups=(part:string)=>part===''?[]:part.split(':');
 const front=groups(halves[0]!),back=halves.length===2?groups(halves[1]!):[];
 if(halves.length===1&&front.length!==8||halves.length===2&&front.length+back.length>7)return null;
 const all=[...front,...Array<string>(halves.length===2?8-front.length-back.length:0).fill('0'),...back];
 if(all.length!==8||!all.every(part=>/^[0-9a-f]{1,4}$/.test(part)))return null;
 return all.map(part=>parseInt(part,16));
}
/** What kind of address an IP literal is (brackets around IPv6 accepted). */
export function classifyOllamaAddress(address:string):OllamaAddressClass{
 const text=address.trim().replace(/^\[|\]$/g,'');
 const v4=parseV4(text);
 if(v4)return classifyV4(v4);
 const v6=parseV6(text);
 if(!v6)return 'invalid';
 const [g0,g1,g2,g3,g4,g5,g6,g7]=v6 as [number,number,number,number,number,number,number,number];
 const embedded=():OllamaAddressClass=>classifyV4([g6>>8,g6&255,g7>>8,g7&255]);
 if(v6.every(group=>group===0))return 'unspecified';
 if(v6.slice(0,7).every(group=>group===0)&&g7===1)return 'loopback';
 // IPv4-mapped (::ffff:a.b.c.d), IPv4-compatible (::a.b.c.d) and NAT64 (64:ff9b::/96) carry an IPv4 address: judged as that address.
 if(g0===0&&g1===0&&g2===0&&g3===0&&g4===0&&(g5===0xffff||g5===0)||g0===0x64&&g1===0xff9b&&g2===0&&g3===0&&g4===0&&g5===0)return embedded();
 // AWS IMDS over IPv6.
 if(g0===0xfd00&&g1===0xec2&&g2===0&&g3===0&&g4===0&&g5===0&&g6===0&&g7===0x254)return 'metadata';
 if((g0&0xffc0)===0xfe80)return 'link-local';
 if((g0&0xfe00)===0xfc00)return 'private';
 if((g0&0xff00)===0xff00)return 'multicast';
 if((g0&0xffc0)===0xfec0||g0===0x2001&&g1===0xdb8)return 'reserved';
 return 'public';
}
/** An Ollama connection may reach loopback, private and public addresses; never link-local, metadata, unspecified, multicast or reserved ones. */
export const ollamaAddressAllowed=(address:string):boolean=>['loopback','private','public'].includes(classifyOllamaAddress(address));
/** Host names that are a cloud metadata service whatever they resolve to. */
const metadataHosts=new Set(['metadata','metadata.google.internal','metadata.goog','instance-data','instance-data.ec2.internal','metadata.azure.internal','metadata.tencentyun.com','metadata.platformequinix.com']);
export const ollamaAddressWords:Record<OllamaAddressClass,string>={loopback:'이 컴퓨터(루프백)',private:'사설 네트워크(LAN)',public:'공인 주소','link-local':'링크 로컬 주소',metadata:'클라우드 메타데이터 주소',unspecified:'지정되지 않은 주소(0.0.0.0)',multicast:'멀티캐스트 주소',reserved:'예약된 주소',invalid:'올바르지 않은 주소'};

export type OllamaUrlResult={ok:true;url:string;origin:string;host:string;/** The class of an IP literal host; a name is resolved and checked by Control. */literal:OllamaAddressClass|null}|{ok:false;code:'ollama_url_invalid'|'ollama_address_denied';message:string};
/**
 * The base address of an Ollama server from what the owner typed: `192.168.0.20` → `http://192.168.0.20:11434`, a trailing `/`,
 * `/v1`, `/api` or `/api/tags` removed (the connection speaks the native API from the base address). http/https only, no user
 * information, query or fragment. A literal address that may not be contacted is refused here, before any request.
 */
export function normalizeOllamaUrl(raw:string):OllamaUrlResult{
 const invalid=(message:string):OllamaUrlResult=>({ok:false,code:'ollama_url_invalid',message});
 let text=String(raw??'').trim();
 if(!text)return invalid('Ollama 서버 주소를 입력하세요 (예: '+OLLAMA_LOCAL_URL+').');
 if(text.length>2048)return invalid('주소가 너무 깁니다.');
 const bare=!/^[a-z][a-z0-9+.-]*:\/\//i.test(text);
 if(bare)text='http://'+text;
 let url:URL;
 try{url=new URL(text);}catch{return invalid('올바른 주소가 아닙니다. 예: '+OLLAMA_LOCAL_URL+' 또는 http://192.168.0.20:11434');}
 if(url.protocol!=='http:'&&url.protocol!=='https:')return invalid('http 또는 https 주소만 쓸 수 있습니다.');
 if(url.username||url.password)return invalid('주소에 사용자 정보(user:password@)를 넣을 수 없습니다. 토큰은 토큰 칸에 입력하세요.');
 if(url.search||url.hash)return invalid('주소에 ?나 #을 넣을 수 없습니다.');
 if(!url.hostname)return invalid('호스트가 없습니다.');
 // A bare host without a port means the Ollama port, not port 80.
 if(bare&&!url.port)url.port=String(OLLAMA_DEFAULT_PORT);
 const path=url.pathname.replace(/\/+$/,'').replace(/\/(?:v1|api(?:\/(?:tags|chat|show|version|ps|generate))?)$/i,'');
 url.pathname=path||'/';
 const host=url.hostname.toLowerCase().replace(/\.$/,''),bareHost=host.replace(/^\[|\]$/g,'');
 if(metadataHosts.has(bareHost))return {ok:false,code:'ollama_address_denied',message:'이 주소는 연결할 수 없습니다: 클라우드 메타데이터 서비스('+bareHost+')입니다.'};
 const kind=classifyOllamaAddress(bareHost);
 const literal=kind==='invalid'?null:kind;
 // Something that looks numeric but is no canonical address (0x7f.1, 2130706433, 127.1) is refused instead of being resolved.
 if(literal===null&&/^[0-9a-fx.:]+$/i.test(bareHost)&&!/[g-wyz]/i.test(bareHost))return invalid('IP 주소 형식이 올바르지 않습니다: '+bareHost);
 if(literal&&!ollamaAddressAllowed(bareHost))return {ok:false,code:'ollama_address_denied',message:'이 주소는 연결할 수 없습니다: '+ollamaAddressWords[literal]+' ('+bareHost+'). 루프백·사설(LAN)·공인 주소만 허용합니다.'};
 const base=url.origin+(url.pathname==='/'?'':url.pathname);
 return {ok:true,url:base,origin:url.origin,host:bareHost,literal};
}
/** Whether a normalized address is this computer (the "로컬 Ollama가 실행 중이 아닙니다" wording, and a 0-cost local label). */
export function ollamaIsLoopback(url:string):boolean{
 try{const host=new URL(url).hostname.toLowerCase().replace(/^\[|\]$/g,'');return host==='localhost'||host.endsWith('.localhost')||classifyOllamaAddress(host)==='loopback';}catch{return false;}
}

// ---- models ----
/** One row of `/api/tags`. */
export interface OllamaTag {name?:unknown;model?:unknown;modified_at?:unknown;size?:unknown;digest?:unknown;details?:{family?:unknown;parameter_size?:unknown;quantization_level?:unknown;format?:unknown}|null;capabilities?:unknown;remote_host?:unknown;remote_model?:unknown}
/** The answer of `/api/show` for one model. */
export interface OllamaShow {capabilities?:unknown;model_info?:Record<string,unknown>|null;parameters?:unknown;details?:OllamaTag['details']}
export interface OllamaModelInfo {
 id:string;name:string;
 /** The model's own maximum context (`*.context_length`, or its `num_ctx` parameter when larger); null when the server did not say. */
 contextWindow:number|null;
 /** `true`/`false` from `/api/show` capabilities; null when the server did not report capabilities (an old server, a failed show). */
 tools:boolean|null;vision:boolean|null;thinking:boolean|null;
 /** Not a chat model (embeddings only): listed for information, never offered to the agent. */
 embeddingOnly:boolean;
 /** Runs on Ollama's hosted service (a `:cloud` / `-cloud` tag or a remote host), also when listed by a local server. */
 cloud:boolean;
 sizeBytes?:number;parameterSize?:string;quantization?:string;family?:string;modifiedAt?:string;digest?:string;
}
const str=(value:unknown,max=200)=>typeof value==='string'&&value.trim()?value.trim().slice(0,max):undefined;
const list=(value:unknown)=>Array.isArray(value)?value.filter((item):item is string=>typeof item==='string'):undefined;
export const isOllamaCloudModelId=(id:string)=>/(?::|-)cloud$/i.test(id.trim());
/** The largest context a show answer names: the architecture's `context_length`, or a larger `num_ctx` of the Modelfile. */
export function ollamaContextOf(show:OllamaShow|null|undefined):number|null{
 let found:number|null=null;
 for(const [key,value] of Object.entries(show?.model_info??{}))if(key.endsWith('.context_length')&&typeof value==='number'&&Number.isFinite(value)&&value>0){found=Math.floor(value);break;}
 if(typeof show?.parameters==='string')for(const line of show.parameters.split(/\r?\n/)){
  const match=/^\s*num_ctx\s+(\d+)\b/.exec(line),value=match?Number(match[1]):0;
  if(value>0&&(found===null||value>found))found=value;
 }
 return found;
}
/** One model of a server as AgentOS shows it; `show` null when the model could not be inspected. */
export function ollamaModelInfo(tag:OllamaTag,show:OllamaShow|null):OllamaModelInfo|null{
 const id=str(tag.name)??str(tag.model);
 if(!id)return null;
 const capabilities=list(show?.capabilities)??list(tag.capabilities);
 const has=(name:string)=>capabilities?capabilities.includes(name):null;
 const details=show?.details??tag.details??undefined;
 const size=typeof tag.size==='number'&&Number.isFinite(tag.size)&&tag.size>0?tag.size:undefined;
 const parameterSize=str(details?.parameter_size,40),quantization=str(details?.quantization_level,40),family=str(details?.family,80),modifiedAt=str(tag.modified_at,64),digest=str(tag.digest,128);
 return {
  id,name:id,contextWindow:ollamaContextOf(show),tools:has('tools'),vision:has('vision'),thinking:has('thinking'),
  embeddingOnly:!!capabilities&&capabilities.includes('embedding')&&!capabilities.includes('completion'),
  cloud:isOllamaCloudModelId(id)||!!str(tag.remote_host)||!!str(tag.remote_model),
  ...size!==undefined?{sizeBytes:size}:{},...parameterSize?{parameterSize}:{},...quantization?{quantization}:{},...family?{family}:{},...modifiedAt?{modifiedAt}:{},...digest?{digest}:{},
 };
}
/** How a model is billed: a local model costs nothing; a hosted one is part of the Ollama subscription, whose usage AgentOS cannot read. */
export type OllamaBilling='local'|'subscription';
export const ollamaBillingOf=(kind:OllamaKind,model:Pick<OllamaModelInfo,'cloud'>):OllamaBilling=>kind==='cloud'||model.cloud?'subscription':'local';
export const ollamaBillingWords:Record<OllamaBilling,string>={local:'무료 (이 서버의 자원)',subscription:'구독형 (Ollama Cloud 사용량 — AgentOS에서 조회 불가: 알 수 없음)'};
/** The AgentOS model catalog entry of an Ollama model (the shape of ModelSpec; cost 0: local models are free, hosted ones are not billed per token). */
export function ollamaCatalogEntry(model:OllamaModelInfo,kind:OllamaKind){
 const hosted=ollamaBillingOf(kind,model)==='subscription';
 return {
  id:model.id,name:model.name,api:'ollama',provider:kind==='cloud'?'ollama-cloud':'ollama',
  contextWindow:model.contextWindow??128_000,
  // What a request may fill: a local server is capped (ollamaLocalContextCap) unless the model runs on the hosted service.
  contextTokens:hosted?model.contextWindow??128_000:Math.min(ollamaLocalContextCap,model.contextWindow??ollamaLocalContextCap),
  maxTokens:8192,reasoning:model.thinking===true,input:(model.vision?['text','image']:['text']) as ('text'|'image')[],
  cost:{input:0,output:0,cacheRead:0,cacheWrite:0},billing:hosted?'subscription' as const:'local' as const,
  tools:model.tools,
 };
}
/** The warning shown where a model without tool calling would run the agent loop. */
export const ollamaNoToolsWarning='이 모델은 도구 호출을 지원하지 않습니다 — 에이전트로 쓰면 파일·명령·검색 도구 없이 대화만 할 수 있습니다.';
export const ollamaUnknownToolsWarning='이 서버는 모델의 도구 호출 지원 여부를 알려 주지 않았습니다 — 에이전트로 쓰기 전에 연결 시험으로 확인하세요.';
export function ollamaModelWarnings(model:OllamaModelInfo):string[]{
 const out:string[]=[];
 if(model.embeddingOnly){out.push('임베딩 전용 모델이라 대화에 쓸 수 없습니다.');return out;}
 if(model.tools===false)out.push(ollamaNoToolsWarning);
 else if(model.tools===null)out.push(ollamaUnknownToolsWarning);
 if(model.contextWindow!==null&&model.contextWindow<16_384)out.push('컨텍스트가 '+model.contextWindow.toLocaleString('en-US')+' 토큰으로 작습니다 — 에이전트 지시문과 도구 설명만으로 넘칠 수 있습니다.');
 return out;
}
/** Which models came and went between two listings (ids). */
export function ollamaModelDiff(before:readonly string[],after:readonly string[]):{added:string[];missing:string[]}{
 const old=new Set(before),now=new Set(after);
 return {added:[...now].filter(id=>!old.has(id)),missing:[...old].filter(id=>!now.has(id))};
}
export function ollamaSize(bytes:number|undefined):string{
 if(!bytes||bytes<=0)return '';
 return bytes>=1e9?(bytes/1e9).toFixed(bytes>=1e10?0:1)+' GB':Math.max(1,Math.round(bytes/1e6))+' MB';
}

// ---- failures of a probe ----
export type OllamaFailureCode='ollama_url_invalid'|'ollama_address_denied'|'ollama_refused'|'ollama_timeout'|'ollama_dns'|'ollama_unreachable'|'ollama_auth'|'ollama_not_ollama'|'ollama_redirect'|'ollama_tls'|'ollama_server_error'|'ollama_no_models'|'ollama_bad_response'|'ollama_error';
export interface OllamaFailure {code:OllamaFailureCode;message:string;/** What to do next, one line. */hint:string}
/**
 * Why a server could not be reached or used, in the owner's language. `error` is a Node error code (ECONNREFUSED …) or one of the
 * words Control's probe uses (timeout, redirect, denied, bad_response); `status` an HTTP status.
 */
export function ollamaFailure(kind:OllamaKind,input:{error?:string|undefined;status?:number|undefined;url?:string|undefined;token?:boolean|undefined}):OllamaFailure{
 const local=kind==='local',own=local&&!!input.url&&ollamaIsLoopback(input.url),where=input.url?' ('+input.url+')':'';
 const error=(input.error??'').toUpperCase(),status=input.status;
 const fail=(code:OllamaFailureCode,message:string,hint:string):OllamaFailure=>({code,message,hint});
 if(status===401||status===403)return local
  ?fail('ollama_auth','서버가 인증을 요구하거나 토큰을 거부했습니다 (HTTP '+status+').',input.token?'Bearer 토큰이 맞는지, 프록시가 이 토큰을 받는지 확인하세요.':'Ollama 앞에 프록시가 있다면 Bearer 토큰을 입력하세요. Ollama 자체는 인증이 없습니다.')
  :fail('ollama_auth','Ollama Cloud가 API 키를 거부했습니다 (HTTP '+status+').','ollama.com › Settings › Keys에서 키를 새로 만들어 다시 입력하세요.');
 if(status===404)return fail('ollama_not_ollama','이 주소는 Ollama 서버가 아닌 것 같습니다 (/api/tags 없음, HTTP 404)'+where+'.','주소 끝에 /v1이나 다른 경로를 붙이지 말고 서버의 기본 주소(예: '+OLLAMA_LOCAL_URL+')를 입력하세요.');
 if(status!==undefined&&status>=500)return fail('ollama_server_error','Ollama 서버가 오류를 돌려줬습니다 (HTTP '+status+').','서버 로그를 확인하고 잠시 뒤 다시 시도하세요.');
 if(status!==undefined&&status>=400)return fail('ollama_bad_response','서버가 요청을 거부했습니다 (HTTP '+status+').','주소가 Ollama 서버의 기본 주소인지 확인하세요.');
 if(error.includes('ECONNREFUSED'))return own
  ?fail('ollama_refused','로컬 Ollama가 실행 중이 아닙니다'+where+'.','터미널에서 `ollama serve`를 실행하거나 Ollama 앱을 켠 뒤 다시 확인하세요.')
  :fail('ollama_refused','그 주소에서 Ollama가 연결을 받지 않습니다 (연결 거부)'+where+'.','서버에서 Ollama가 켜져 있는지, LAN에 열려 있는지(`OLLAMA_HOST=0.0.0.0 ollama serve`), 포트(기본 '+OLLAMA_DEFAULT_PORT+')와 방화벽을 확인하세요.');
 if(error.includes('TIMEOUT')||error.includes('ETIMEDOUT'))return fail('ollama_timeout','서버가 제때 답하지 않았습니다 (시간 초과)'+where+'.',own?'Ollama가 멈춰 있지 않은지 확인하세요 (`ollama ps`).':'주소·포트가 맞는지, 같은 네트워크인지, 방화벽이 막지 않는지 확인하세요.');
 if(error.includes('ENOTFOUND')||error.includes('EAI_AGAIN'))return fail('ollama_dns','호스트 이름을 찾지 못했습니다'+where+'.','이름 철자를 확인하거나 IP 주소로 입력하세요.');
 if(error.includes('EHOSTUNREACH')||error.includes('ENETUNREACH')||error.includes('EHOSTDOWN'))return fail('ollama_unreachable','그 주소로 가는 길이 없습니다'+where+'.','서버가 켜져 있고 같은 네트워크(또는 VPN)에 있는지 확인하세요.');
 if(error.includes('REDIRECT'))return fail('ollama_redirect','서버가 다른 주소로 넘기려 했습니다 (리다이렉트). 보안상 따라가지 않습니다.','최종 주소를 직접 입력하세요 (http → https 전환이면 https 주소).');
 if(error.includes('DENIED'))return fail('ollama_address_denied','이 주소는 연결할 수 없습니다 (링크 로컬·클라우드 메타데이터·예약 주소).','루프백(127.0.0.1)·사설(LAN)·공인 주소의 Ollama 서버만 연결할 수 있습니다.');
 if(error.includes('CERT')||error.includes('TLS')||error.includes('SSL')||error.includes('SELF_SIGNED'))return fail('ollama_tls','TLS 인증서를 확인하지 못했습니다'+where+'.','인증서가 유효한 https 주소를 쓰거나, 신뢰할 수 있는 내부망이면 http 주소로 연결하세요.');
 if(error.includes('ECONNRESET')||error.includes('EPIPE')||error.includes('SOCKET'))return fail('ollama_unreachable','서버가 연결을 끊었습니다'+where+'.','주소가 Ollama 포트인지 확인하세요 (http/https 혼동일 수 있습니다).');
 if(error.includes('NO_MODELS'))return fail('ollama_no_models',local?'서버는 켜져 있지만 받은 모델이 없습니다.':'이 계정에서 쓸 수 있는 모델이 없습니다.',local?'서버에서 모델을 받으세요: `ollama pull qwen3:8b` (도구 호출이 되는 모델을 고르세요).':'ollama.com에서 계정 상태를 확인하세요.');
 if(error.includes('BAD_RESPONSE'))return fail('ollama_bad_response','Ollama의 응답 형식이 아닙니다 (/api/tags)'+where+'.','주소가 Ollama 서버의 기본 주소인지 확인하세요. OpenAI 호환 서버라면 프로바이더 추가의 로컬 탭에서 해당 서버 종류를 고르세요.');
 return fail('ollama_error','서버에 연결하지 못했습니다'+where+'.','주소와 서버 상태를 확인하고 다시 시도하세요.');
}

// ---- what Control answers ----
export interface OllamaProbeModel extends OllamaModelInfo {billing:OllamaBilling;warnings:string[]}
export interface OllamaProbeResult {
 ok:boolean;kind:OllamaKind;url:string;checkedAt:string;
 /** The server answered at all (also with an error status). */
 reachable:boolean;
 version?:string;
 models:OllamaProbeModel[];
 /** Chat models, i.e. without embedding-only ones. */
 modelCount:number;
 /** Models in memory now (`/api/ps`): a model that is not loaded makes the first request wait for loading. */
 loaded?:string[];
 /** `ms` of the listing, for the screen. */
 ms?:number;
 failure?:OllamaFailure;
}
export const ollamaTiers=['light','standard','heavy','frontier'] as const;
export type OllamaTier=typeof ollamaTiers[number];
export interface OllamaConnectionStatus extends OllamaProbeResult {
 connectionId:string;providerId:OllamaProviderId;
 /** Read from the server now, or the cached listing of `checkedAt` (at most ollamaCacheMs old). */
 cached:boolean;
 /** Models AgentOS listed before that the server no longer has, with when that was first seen. */
 missing:{id:string;since:string}[];
 /** Models the server has that AgentOS's stored list does not (press 새로고침 to add them). */
 unlisted:string[];
 /** Tiers the owner put a model in (agent.subagentModels lists): model id → tiers. */
 assigned:Record<string,OllamaTier[]>;
 /** The model background small-model jobs use first, when the owner switched that on for this connection. */
 backgroundModel:string|null;
}
/** The entry of agent.subagentModels that names a model of an Ollama connection exactly: `ollama/qwen3:8b`, `ollama-cloud/kimi-k2.6`. */
export const ollamaTierEntry=(providerId:string,model:string)=>providerId+'/'+model;
