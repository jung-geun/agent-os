/**
 * The web side of the AgentOS macOS app (apps/desktop-mac). Inside the app the page has
 * window.webkit.messageHandlers.agentos, which accepts exactly three messages, checked again by the app:
 *  - notify {title, body?, tag?, sessionId?}: a macOS notification (a click opens `sessionId`, or fires notificationClickEvent)
 *  - badge {count}: the Dock badge (0 clears it; the app's own status count applies again after a reload)
 *  - openExternal {url}: an http/https URL in the default browser
 * Outside the app every call is a no-op that returns false, so callers can fall back to the browser's own behaviour.
 * The app also defines window.Notification for the page, so code that already uses Web Notifications works unchanged.
 */
export const nativeHandlerName='agentos';
/** Dispatched on window by the app: open this conversation (a notification or the menu bar's quick chat). detail: {sessionId}. */
export const openSessionEvent='agentos-native:open-session';
/** Dispatched on window by the app for a clicked notification it cannot route itself. detail: {tag}. */
export const notificationClickEvent='agentos-native:notification-click';
export const limits={title:200,body:1000,url:2048,badge:99_999} as const;

export interface NativeInfo {version:string;platform:'macos';bridge:number}
export interface NotifyInput {title:string;body?:string;tag?:string|null;sessionId?:string|null}
export type NativeMessage=
 |{v:1;type:'notify';title:string;body:string;tag?:string;sessionId?:string}
 |{v:1;type:'badge';count:number}
 |{v:1;type:'openExternal';url:string};

interface Handler {postMessage(message:unknown):void}
/** The part of window this module uses (a stand-in in tests). */
export interface NativeHost {
 webkit?:{messageHandlers?:Record<string,Handler|undefined>};
 agentosNative?:unknown;
 addEventListener?(type:string,listener:(event:Event)=>void):void;
 removeEventListener?(type:string,listener:(event:Event)=>void):void;
}

const tagPattern=/^[A-Za-z0-9:._-]{1,128}$/,uuidPattern=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// eslint-disable-next-line no-control-regex
const unsafeText=/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g;
const defaultHost=():NativeHost|undefined=>typeof window==='undefined'?undefined:window as unknown as NativeHost;
const handlerOf=(host:NativeHost|undefined):Handler|null=>{const handler=host?.webkit?.messageHandlers?.[nativeHandlerName];return handler&&typeof handler.postMessage==='function'?handler:null;};

/** Control characters and bidi overrides removed, trimmed, cut to `max`. */
export function cleanText(value:unknown,max:number):string{return String(value??'').replace(unsafeText,'').trim().slice(0,max).trim();}

/** The app's {version, platform} when this page runs inside it, else null. */
export function nativeShell(host:NativeHost|undefined=defaultHost()):NativeInfo|null{
 if(!handlerOf(host))return null;
 const info=host?.agentosNative as Partial<NativeInfo>|undefined;
 return info&&typeof info.version==='string'&&info.platform==='macos'?{version:info.version,platform:'macos',bridge:typeof info.bridge==='number'?info.bridge:1}:{version:'unknown',platform:'macos',bridge:1};
}
export const isNativeShell=(host:NativeHost|undefined=defaultHost())=>handlerOf(host)!==null;

export function notifyMessage(input:NotifyInput):NativeMessage|null{
 const title=cleanText(input.title,limits.title);
 if(!title)return null;
 const message:NativeMessage={v:1,type:'notify',title,body:cleanText(input.body,limits.body)};
 if(typeof input.tag==='string'&&tagPattern.test(input.tag))message.tag=input.tag;
 if(typeof input.sessionId==='string'&&uuidPattern.test(input.sessionId))message.sessionId=input.sessionId.toLowerCase();
 return message;
}
/** Whole numbers only; negative becomes 0 and very large counts are capped. */
export function badgeMessage(count:number):NativeMessage|null{
 if(typeof count!=='number'||!Number.isFinite(count))return null;
 return {v:1,type:'badge',count:Math.min(limits.badge,Math.max(0,Math.floor(count)))};
}
/** http/https with a host and no user name or password; anything else is refused. */
export function externalMessage(raw:string):NativeMessage|null{
 if(typeof raw!=='string'||raw.length>limits.url)return null;
 let url:URL;try{url=new URL(raw);}catch{return null;}
 if((url.protocol!=='http:'&&url.protocol!=='https:')||!url.hostname||url.username||url.password)return null;
 return {v:1,type:'openExternal',url:url.href};
}

function post(message:NativeMessage|null,host:NativeHost|undefined):boolean{
 const handler=handlerOf(host);
 if(!handler||!message)return false;
 try{handler.postMessage(message);return true;}catch{return false;}
}
/** A macOS notification. false outside the app or for an empty title. */
export const nativeNotify=(input:NotifyInput,host:NativeHost|undefined=defaultHost())=>post(notifyMessage(input),host);
/** The Dock badge (questions and approvals that wait). false outside the app. */
export const nativeBadge=(count:number,host:NativeHost|undefined=defaultHost())=>post(badgeMessage(count),host);
/** Opens an http/https URL in the default browser. false outside the app or for another kind of URL. */
export const nativeOpenExternal=(url:string,host:NativeHost|undefined=defaultHost())=>post(externalMessage(url),host);

/**
 * Follows the app's requests: open a conversation, a clicked notification. Returns the unsubscribe function
 * (a no-op outside the app). Malformed details are ignored.
 */
export function subscribeNativeCommands(handlers:{openSession?:(sessionId:string)=>void;notificationClick?:(tag:string|null)=>void},host:NativeHost|undefined=defaultHost()):()=>void{
 if(!handlerOf(host)||!host?.addEventListener)return ()=>{};
 const detailOf=(event:Event)=>(event as CustomEvent<unknown>).detail as Record<string,unknown>|null|undefined;
 const open=(event:Event)=>{const id=detailOf(event)?.sessionId;if(typeof id==='string'&&uuidPattern.test(id))handlers.openSession?.(id.toLowerCase());};
 const click=(event:Event)=>{const tag=detailOf(event)?.tag;handlers.notificationClick?.(typeof tag==='string'&&tagPattern.test(tag)?tag:null);};
 host.addEventListener(openSessionEvent,open);
 host.addEventListener(notificationClickEvent,click);
 return ()=>{host.removeEventListener?.(openSessionEvent,open);host.removeEventListener?.(notificationClickEvent,click);};
}
