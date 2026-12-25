import Fastify from 'fastify';
import {createElement} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {QueryClient,QueryClientProvider} from '@tanstack/react-query';
import {describe,expect,it} from 'vitest';
import {NextInputService,nextInputLimits,parseSuggestions,registerNextInputRoutes,nextInputSettingRows,type NextInputHost} from '../../apps/control/src/next-input.ts';
import {NextInputSuggestions,tabFills} from '../../apps/web/src/next-input-suggestions.tsx';
import {agentRoutePolicy as routePolicy} from '../../apps/control/src/agent-route-policy.ts';

const sid='11111111-1111-4111-8111-111111111111';
type Run={role:string;parentRunId:string|null;state:string;prompt:string;finalText:string|null};
const done=(prompt:string,finalText:string|null):Run=>({role:'main',parentRunId:null,state:'succeeded',prompt,finalText});
function setup(runs:Run[],options:{channel?:string;reply?:string|null;seq?:number}={}){
 const state={runs,seq:options.seq??5,calls:[] as string[],reply:options.reply===undefined?'{"items":[{"text":"다음 단계로 진행해 줘","kind":"next"},{"text":"결과를 검증해 줘","kind":"verify"},{"text":"왜 그렇게 했는지 알려 줘","kind":"ask"}]}':options.reply,clock:1_000_000};
 const agent={detail:async()=>({session:{channel:options.channel??'console',parentSessionId:null},runs:state.runs,lastSeq:state.seq}),status:async()=>({config:{}}),options:{models:{}}} as unknown as NextInputHost;
 const values=new Map<string,string>();
 const store={get:async(name:string)=>values.get(name),set:async(name:string,value:string)=>{values.set(name,value);}};
 const service=new NextInputService({agent,store,now:()=>state.clock,home:'/Users/owner',light:async(_host,_system,content)=>{state.calls.push(content);return state.reply===null?{text:'',model:null,problem:'no model'}:{text:state.reply,model:'haiku',problem:null};}});
 return {state,service,store};
}

describe('next input suggestions (server)',()=>{
 it('asks the small model and returns three clean items',async()=>{
  const {service,state}=setup([done('빌드해 줘','빌드했습니다.')]);
  const result=await service.suggestNextInputs(sid);
  expect(result.items.map(item=>item.kind)).toEqual(['next','verify','ask']);
  expect(result.model).toBe('haiku');expect(result.generatedAt).toBeTruthy();
  expect(state.calls[0]).toContain('USER: 빌드해 줘');expect(state.calls[0]).toContain('ASSISTANT');
 });
 it('clips to 60 characters, drops duplicates and suggestions that contain secrets',()=>{
  const long='가'.repeat(100);
  const items=parseSuggestions('```json\n'+JSON.stringify({items:[{text:long,kind:'next'},{text:long},{text:'키는 sk-ant-api03-fake0abcdefghijklmnopqrstuvwxyz012345 입니다',kind:'ask'},{text:'확인해 줘',kind:'weird'},'질문 있어'].concat([{text:'넷째'}]as never)})+'\n```');
  expect(items).toHaveLength(3);
  expect([...items[0]!.text].length).toBeLessThanOrEqual(60);
  expect(items.map(item=>item.text)).toEqual([items[0]!.text,'확인해 줘','질문 있어']);
  expect(items[1]!.kind).toBe('verify');
  expect(parseSuggestions('not json')).toEqual([]);
 });
 it('redacts secrets and tool-free context before the model sees it, within ~4k characters',async()=>{
  const key='sk-ant-api03-fake0abcdefghijklmnopqrstuvwxyz012345';
  const {service,state}=setup([done('이 키로 해줘 '+key+' password=hunter2hunter2','x'.repeat(9000)),done('/Users/owner/code 확인','y'.repeat(9000))]);
  await service.suggestNextInputs(sid);
  const sent=state.calls[0]!;
  expect(sent).not.toContain(key);expect(sent).not.toContain('hunter2');expect(sent).not.toContain('/Users/owner/');
  expect(sent.length).toBeLessThanOrEqual(4000);
 });
 it('caches by last event id and keeps a one-minute cooldown per session',async()=>{
  const {service,state}=setup([done('a','b')]);
  const first=await service.suggestNextInputs(sid);
  expect(await service.suggestNextInputs(sid)).toBe(first);
  expect(state.calls).toHaveLength(1);
  state.seq=6;
  expect((await service.suggestNextInputs(sid)).items).toEqual(first.items);// cooldown: the old answer, no call
  expect(state.calls).toHaveLength(1);
  state.clock+=61_000;
  await service.suggestNextInputs(sid);
  expect(state.calls).toHaveLength(2);
 });
 it('bounds retained sessions without evicting live cooldowns',async()=>{
  const {service,state}=setup([done('a','b')]),limit=nextInputLimits.cacheSessions;
  for(let i=0;i<limit;i++)await service.suggestNextInputs('s'+i);
  expect((await service.suggestNextInputs('overflow')).items).toEqual([]);expect(state.calls).toHaveLength(limit);
  state.clock+=61000;await service.suggestNextInputs('overflow');await service.suggestNextInputs('s1');expect(state.calls).toHaveLength(limit+1);
  await service.suggestNextInputs('s0');expect(state.calls).toHaveLength(limit+2);
 });
 it('runs one model call at a time',async()=>{
  const {service,state}=setup([done('a','b')]);
  let release=()=>{};
  const slow=new NextInputService({agent:{detail:async()=>({session:{channel:'console',parentSessionId:null},runs:state.runs,lastSeq:1})} as never,store:{get:async()=>undefined,set:async()=>{}},light:()=>new Promise(resolve=>{release=()=>resolve({text:state.reply!,model:'haiku',problem:null});})});
  const one=slow.suggestNextInputs(sid);
  await new Promise(resolve=>setTimeout(resolve,5));
  expect((await slow.suggestNextInputs('22222222-2222-4222-8222-222222222222')).items).toEqual([]);
  release();expect((await one).items).toHaveLength(3);
  void service;
 });
 it('is empty while a run is going, for an empty conversation, without a small model, off, or for chat-channel sessions',async()=>{
  expect((await setup([{...done('a',null),state:'running'}]).service.suggestNextInputs(sid)).items).toEqual([]);
  expect((await setup([]).service.suggestNextInputs(sid)).items).toEqual([]);
  const none=setup([done('a','b')],{reply:null});
  expect(await none.service.suggestNextInputs(sid)).toEqual({items:[],model:null,generatedAt:null});
  expect((await setup([done('a','b')],{channel:'discord'}).service.suggestNextInputs(sid)).items).toEqual([]);
  const off=setup([done('a','b')]);
  await nextInputSettingRows(off.store)[0]!.write(false);
  expect(await nextInputSettingRows(off.store)[0]!.read()).toBe(false);
  expect((await off.service.suggestNextInputs(sid)).items).toEqual([]);expect(off.state.calls).toHaveLength(0);
 });
 it('the setting row is owner only, on by default, and the route is denied to agents',async()=>{
  const {store}=setup([]);
  const row=nextInputSettingRows(store)[0]!;
  expect(row.key).toBe('agent.suggestions');expect(row.who).toBe('owner');expect(await row.read()).toBe(true);
  expect(()=>row.parse('maybe')).toThrow();
  expect(routePolicy('GET','/api/native-agent/sessions/:id/suggestions')).toBe('deny');
 });
 it('the route serves the owner and rejects guests',async()=>{
  const {service}=setup([done('a','b')]);
  const app=Fastify();
  const kinds:Record<string,{kind:string;delegated:boolean}|null>={owner:{kind:'owner',delegated:false},member:{kind:'member',delegated:false},delegated:{kind:'owner',delegated:true}};
  registerNextInputRoutes(app,{service,auth:{ownerPrincipal:async headers=>{const principal=kinds[headers.get('x-who')??''];if(!principal)throw Object.assign(new Error('no'),{statusCode:401});return principal as never;}}});
  const url='/api/native-agent/sessions/'+sid+'/suggestions';
  const ok=await app.inject({method:'GET',url,headers:{'x-who':'owner'}});
  expect(ok.statusCode).toBe(200);expect(ok.json().items).toHaveLength(3);expect(ok.headers['cache-control']).toBe('no-store');
  expect((await app.inject({method:'GET',url,headers:{'x-who':'member'}})).statusCode).toBe(403);
  expect((await app.inject({method:'GET',url,headers:{'x-who':'delegated'}})).statusCode).toBe(403);
  expect((await app.inject({method:'GET',url})).statusCode).toBeGreaterThanOrEqual(401);
  await app.close();
 });
});

describe('NextInputSuggestions (web)',()=>{
 const items=[{text:'다음 단계로 진행해 줘',kind:'next'},{text:'결과를 검증해 줘',kind:'verify'},{text:'왜 그랬는지 알려 줘',kind:'ask'}];
 const render=(props:{busy:boolean;draft:string})=>{
  const client=new QueryClient();client.setQueryData(['next-input',sid,0],{items,model:'haiku',generatedAt:null});
  return renderToStaticMarkup(createElement(QueryClientProvider,{client},createElement(NextInputSuggestions,{sessionId:sid,onPick:()=>{},...props})));
 };
 it('shows three chips and the Tab hint when the input is empty and idle',()=>{
  const html=render({busy:false,draft:''});
  expect(html.match(/next-input-chip/g)).toHaveLength(3);expect(html).toContain('다음 단계로 진행해 줘');expect(html).toContain('Tab');
 });
 it('shows nothing while running or when something is typed',()=>{
  expect(render({busy:true,draft:''})).toBe('');
  expect(render({busy:false,draft:'안녕'})).toBe('');
 });
 it('Tab fills only from an empty text field without modifiers',()=>{
  const key={key:'Tab',shiftKey:false,altKey:false,ctrlKey:false,metaKey:false};
  expect(tabFills(key,{tagName:'TEXTAREA',value:''},true)).toBe(true);
  expect(tabFills(key,{tagName:'TEXTAREA',value:'a'},true)).toBe(false);
  expect(tabFills({...key,shiftKey:true},{tagName:'TEXTAREA',value:''},true)).toBe(false);
  expect(tabFills(key,{tagName:'BUTTON'},true)).toBe(false);
  expect(tabFills(key,{tagName:'TEXTAREA',value:''},false)).toBe(false);
 });
});
