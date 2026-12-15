import {describe,expect,it,vi} from 'vitest';
import {badgeMessage,cleanText,externalMessage,isNativeShell,nativeBadge,nativeNotify,nativeOpenExternal,nativeShell,notificationClickEvent,notifyMessage,openSessionEvent,subscribeNativeCommands,type NativeHost} from '../../apps/web/src/native-bridge.ts';

const sessionId='9B2E3C4D-1111-4222-8333-944455556666';
/** A window of the macOS app: a message handler that records what it receives, and real event dispatch. */
function appHost(info:unknown={version:'0.1.0',platform:'macos',bridge:1}){
 const posted:unknown[]=[];
 const events=new EventTarget();
 const host:NativeHost&{dispatch(type:string,detail:unknown):void}={
  webkit:{messageHandlers:{agentos:{postMessage:message=>{posted.push(message);}}}},
  agentosNative:info,
  addEventListener:(type,listener)=>events.addEventListener(type,listener),
  removeEventListener:(type,listener)=>events.removeEventListener(type,listener),
  dispatch:(type,detail)=>events.dispatchEvent(new CustomEvent(type,{detail})),
 };
 return {host,posted};
}

describe('native bridge outside the app',()=>{
 it('is a no-op that says so',()=>{
  const browser:NativeHost={};
  expect(isNativeShell(browser)).toBe(false);
  expect(nativeShell(browser)).toBeNull();
  expect(nativeNotify({title:'완료'},browser)).toBe(false);
  expect(nativeBadge(3,browser)).toBe(false);
  expect(nativeOpenExternal('https://example.com',browser)).toBe(false);
  const handler=vi.fn();
  subscribeNativeCommands({openSession:handler},browser)();
  expect(isNativeShell(undefined)).toBe(false);
  // Under Node there is no window at all.
  expect(isNativeShell()).toBe(false);
 });
 it('ignores a handler without postMessage',()=>{
  expect(isNativeShell({webkit:{messageHandlers:{agentos:{} as never}}})).toBe(false);
 });
});

describe('native bridge inside the app',()=>{
 it('detects the app',()=>{
  expect(nativeShell(appHost().host)).toEqual({version:'0.1.0',platform:'macos',bridge:1});
  expect(nativeShell(appHost(null).host)).toEqual({version:'unknown',platform:'macos',bridge:1});
 });
 it('posts the three messages in the shape the app checks',()=>{
  const {host,posted}=appHost();
  expect(nativeNotify({title:' 질문 대기 · 배포 ',body:'진행할까요?',tag:'ask:1f0c',sessionId},host)).toBe(true);
  expect(nativeBadge(4,host)).toBe(true);
  expect(nativeOpenExternal('https://example.com/docs?a=1',host)).toBe(true);
  expect(posted).toEqual([
   {v:1,type:'notify',title:'질문 대기 · 배포',body:'진행할까요?',tag:'ask:1f0c',sessionId:sessionId.toLowerCase()},
   {v:1,type:'badge',count:4},
   {v:1,type:'openExternal',url:'https://example.com/docs?a=1'},
  ]);
 });
 it('refuses what the app would refuse, without posting',()=>{
  const {host,posted}=appHost();
  expect(nativeNotify({title:'  '},host)).toBe(false);
  expect(nativeBadge(Number.NaN,host)).toBe(false);
  for(const url of ['file:///etc/hosts','javascript:alert(1)','https://user:pw@example.com/','mailto:a@example.com','not a url','https://example.com/'+'a'.repeat(3000)])expect(nativeOpenExternal(url,host)).toBe(false);
  expect(posted).toEqual([]);
 });
 it('reports a handler that throws as not delivered',()=>{
  const host:NativeHost={webkit:{messageHandlers:{agentos:{postMessage:()=>{throw Error('gone');}}}}};
  expect(nativeBadge(1,host)).toBe(false);
 });
});

describe('message validation',()=>{
 it('cleans and bounds notification text',()=>{
  expect(cleanText('a\u202Eb\u0007c\nd',10)).toBe('abc\nd');
  expect(notifyMessage({title:'x'.repeat(250),body:'y'.repeat(1200)})).toMatchObject({title:'x'.repeat(200),body:'y'.repeat(1000)});
  expect(notifyMessage({title:'t',tag:'has space',sessionId:'../x'})).toEqual({v:1,type:'notify',title:'t',body:''});
  expect(notifyMessage({title:'t',tag:null,sessionId:null})).toEqual({v:1,type:'notify',title:'t',body:''});
 });
 it('keeps badge counts whole and in range',()=>{
  expect(badgeMessage(2.7)).toEqual({v:1,type:'badge',count:2});
  expect(badgeMessage(-3)).toEqual({v:1,type:'badge',count:0});
  expect(badgeMessage(10**9)).toEqual({v:1,type:'badge',count:99_999});
  expect(badgeMessage(Number.POSITIVE_INFINITY)).toBeNull();
 });
 it('accepts only http and https links',()=>{
  expect(externalMessage('http://example.com')).toEqual({v:1,type:'openExternal',url:'http://example.com/'});
  expect(externalMessage('ftp://example.com')).toBeNull();
 });
});

describe('commands from the app',()=>{
 it('opens conversations and routes notification clicks',()=>{
  const {host}=appHost();
  const openSession=vi.fn(),notificationClick=vi.fn();
  const stop=subscribeNativeCommands({openSession,notificationClick},host);
  host.dispatch(openSessionEvent,{sessionId});
  host.dispatch(openSessionEvent,{sessionId:'nope'});
  host.dispatch(openSessionEvent,null);
  host.dispatch(notificationClickEvent,{tag:'ask:1'});
  host.dispatch(notificationClickEvent,{tag:'<b>'});
  expect(openSession.mock.calls).toEqual([[sessionId.toLowerCase()]]);
  expect(notificationClick.mock.calls).toEqual([['ask:1'],[null]]);
  stop();
  host.dispatch(openSessionEvent,{sessionId});
  expect(openSession).toHaveBeenCalledTimes(1);
 });
});
