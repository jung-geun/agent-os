import {ErrorCode,McpError} from '@modelcontextprotocol/sdk/types.js';
import type {McpFailureCode} from '@agent-os/contracts/mcp-servers';

/*
 * Why a remote MCP server could not be reached, in words the owner can act on. Node's fetch says only "fetch failed" and keeps the
 * reason in error.cause (sometimes in an AggregateError, one entry per address), and the MCP SDK puts the server's whole answer in its
 * message. Neither is shown: the text here is made from the kind of failure, the HTTP status and the host name alone, so an address's
 * path or query, headers, tokens and what a server wrote back never reach a tool result, the server list or a log.
 */
export class McpConnectionError extends Error {
 constructor(readonly code:McpFailureCode,readonly host:string,message:string,readonly status:number|null=null){super(message);this.name='McpConnectionError';}
}

const nameNotFound=new Set(['ENOTFOUND','EAI_AGAIN','EAI_NONAME','EAI_NODATA','EAI_FAIL']);
const timedOut=new Set(['ETIMEDOUT','ESOCKETTIMEDOUT','UND_ERR_CONNECT_TIMEOUT','UND_ERR_HEADERS_TIMEOUT','UND_ERR_BODY_TIMEOUT','ABORT_ERR']);
const unreachable=new Set(['EHOSTUNREACH','ENETUNREACH','EHOSTDOWN','ENETDOWN','EADDRNOTAVAIL']);
const dropped=new Set(['ECONNRESET','EPIPE','ECONNABORTED','UND_ERR_SOCKET','UND_ERR_CLOSED','UND_ERR_DESTROYED']);
const tlsCode=/^(?:ERR_TLS_|ERR_SSL_|CERT_|DEPTH_ZERO_SELF_SIGNED_CERT$|SELF_SIGNED_CERT|UNABLE_TO_|EPROTO$|HOSTNAME_MISMATCH$|INVALID_CA$|CRL_)/;
const tlsReasons:Record<string,string>={CERT_HAS_EXPIRED:'인증서 만료',DEPTH_ZERO_SELF_SIGNED_CERT:'자체 서명 인증서',SELF_SIGNED_CERT_IN_CHAIN:'자체 서명 인증서',ERR_TLS_CERT_ALTNAME_INVALID:'인증서의 이름이 주소와 다름',
 UNABLE_TO_VERIFY_LEAF_SIGNATURE:'인증서 발급자를 확인할 수 없음',UNABLE_TO_GET_ISSUER_CERT_LOCALLY:'인증서 발급자를 확인할 수 없음',CERT_NOT_YET_VALID:'인증서가 아직 유효하지 않음'};

/** An error and everything under it (cause, AggregateError.errors), nearest first; bounded, and safe on a cause that points back. */
export function errorChain(error:unknown):Error[]{
 const found:Error[]=[],queue:unknown[]=[error];
 while(queue.length&&found.length<20){
  const item=queue.shift();
  if(!(item instanceof Error)||found.includes(item))continue;
  found.push(item);
  if(item instanceof AggregateError)queue.push(...item.errors);
  queue.push(item.cause);
 }
 return found;
}
const codeOf=(error:Error)=>{const code=(error as {code?:unknown}).code;return typeof code==='string'?code:null;};
/** The HTTP status the SDK's transport errors carry as a number (StreamableHTTPError, SseError). */
const statusOf=(error:Error)=>{
 const code=(error as {code?:unknown}).code;
 return typeof code==='number'&&code>=100&&code<600&&!(error instanceof McpError)?code:null;
};
export const httpStatusOf=(error:unknown):number|null=>{for(const item of errorChain(error)){const status=statusOf(item);if(status!==null)return status;}return null;};

/** The reason of a failed connection to the server at `url`, or null when the error is the server's own answer to a request. */
export function connectionFailure(error:unknown,url:string):McpConnectionError|null{
 if(error instanceof McpConnectionError)return error;
 const host=(()=>{try{return new URL(url).host;}catch{return '원격 서버';}})();
 const say=(code:McpFailureCode,text:string,status:number|null=null)=>new McpConnectionError(code,host,host+' — '+text,status);
 const chain=errorChain(error);
 if(chain.some(item=>item.name==='UnauthorizedError'))return say('sign_in','로그인이 필요합니다. 도구·스킬 → MCP 서버에서 로그인하거나 토큰 헤더를 확인하세요.');
 const status=httpStatusOf(error);
 if(status===401)return say('sign_in','로그인이 필요합니다 (HTTP 401). 도구·스킬 → MCP 서버에서 로그인하거나 토큰 헤더를 확인하세요.',401);
 if(status===403)return say('sign_in','접근이 거부되었습니다 (HTTP 403). 계정이나 토큰의 권한을 확인하세요.',403);
 if(status!==null)return say('http_status','서버가 HTTP '+status+'(으)로 답했습니다.'+(status===404?' MCP 주소가 맞는지 확인하세요.':status===429?' 요청이 너무 많습니다. 잠시 뒤 다시 시도합니다.':status>=500?' 서버 쪽 문제입니다. 잠시 뒤 다시 시도합니다.':''),status);
 const codes=chain.map(codeOf).filter(code=>code!==null);
 if(codes.some(code=>nameNotFound.has(code)))return say('name_not_found','서버 이름을 찾을 수 없습니다 (DNS). 주소의 철자와 네트워크·VPN을 확인하세요.');
 const tls=codes.find(code=>tlsCode.test(code));
 if(tls)return say('tls','보안 연결(TLS)에 실패했습니다'+(tlsReasons[tls]?': '+tlsReasons[tls]:'')+'. 서버 인증서와 http/https를 확인하세요.');
 if(codes.includes('ECONNREFUSED'))return say('refused','연결을 거부했습니다. 서버가 켜져 있는지, 포트가 맞는지 확인하세요.');
 if(codes.some(code=>timedOut.has(code))||chain.some(item=>item.name==='TimeoutError'||item instanceof McpError&&item.code===ErrorCode.RequestTimeout))return say('timeout','시간 제한 안에 응답하지 않았습니다.');
 if(codes.some(code=>unreachable.has(code)))return say('unreachable','네트워크에서 서버까지 갈 수 없습니다. 네트워크·VPN을 확인하세요.');
 if(codes.some(code=>dropped.has(code))||error instanceof McpError&&error.code===ErrorCode.ConnectionClosed)return say('closed','연결이 도중에 끊어졌습니다.');
 if(chain.some(item=>/protocol version|invalid initialize result|Unexpected content type/i.test(item.message)||item.name==='ZodError'||item instanceof SyntaxError))return say('protocol','MCP 형식으로 답하지 않았습니다. 주소가 MCP 엔드포인트인지, 연결 방식(Streamable HTTP / SSE)이 맞는지 확인하세요.');
 // The server answered the request itself with an error: its words, not a connection problem.
 if(error instanceof McpError)return null;
 if(chain.some(item=>item.message==='fetch failed'))return say('unknown','연결하지 못했습니다.');
 return null;
}
