import {describe,expect,it,vi} from 'vitest';
import type {PrivateStore} from '../../apps/control/src/config.ts';
import type {Interaction} from '../../apps/control/src/discord-ask.ts';
import {DiscordForms,type FormsHost} from '../../apps/control/src/discord-forms.ts';
import type {NativeAskResolution} from '../../apps/control/src/native-channel.ts';
import {confirmQuestion} from '../../apps/control/src/native-safety.ts';

/** A click on a confirmation card in Discord either reaches the agent or leaves the card open: never neither. */
const askId='q-abc123',channelId='100',user='200';
const answered:NativeAskResolution={state:'answered',askId,runId:'r',sessionId:'s',answer:'한 번 허용',by:'owner'} as NativeAskResolution;
async function setup(options:{respondFails?:boolean;deliver?:()=>boolean;confirmMs?:number;slowMs?:number}={}){
 const saved=new Map<string,string>(),notes:string[]=[],sent:string[]=[],edits:Record<string,unknown>[]=[],removed:string[]=[],delivered:string[]=[];
 let resolution:NativeAskResolution|null=null,card:Record<string,unknown>={};
 const store={get:async(name:string)=>saved.get(name)??null,setAtomic:async(name:string,body:string)=>{saved.set(name,body);}} as unknown as PrivateStore;
 const host:FormsHost={
  resolve:async()=>{if(options.slowMs)await new Promise(done=>setTimeout(done,options.slowMs));return resolution;},ready:()=>true,
  send:async(_channel,body)=>{if(body.content)sent.push(String(body.content));return '300';},
  edit:async(_channel,_message,body)=>{edits.push(body);},
  remove:async(_channel,message)=>{removed.push(message);return true;},
  respond:async(_interaction,body)=>{
   if(options.respondFails&&body.type===7)throw new Error('HTTP 404');
   if(body.type===4)notes.push(String((body.data as {content:string}).content));
  },
  allowed:()=>true,manager:()=>true,
  deliver:(_form,text)=>{if(options.deliver&&!options.deliver())return false;delivered.push(text);return true;},
  report:()=>{},now:()=>Date.now(),
 };
 const forms=new DiscordForms(store,host,{confirmMs:options.confirmMs??5_000});
 await forms.post({channelId,guild:false,runId:'r',question:confirmQuestion('exec: ls','call-1'),requester:{id:user,name:'owner'},live:true,askId,send:async body=>{card=body;return '300';}});
 const button=(card.components as {components:{custom_id:string}[]}[])[0]!.components[0]!.custom_id;
 let clicks=0;
 const click=()=>forms.interact({id:String(1_000+clicks++),token:'t',type:3,channel_id:channelId,user:{id:user,username:'owner'},data:{custom_id:button,component_type:2}} as unknown as Interaction);
 return {forms,click,notes,sent,edits,removed,delivered,saved,answer:()=>{resolution=answered;}};
}

describe('tarsus: an answer clicked in Discord is not lost',()=>{
 it('delivers the answer although Discord refuses the reply, and removes the card once the agent has it',async()=>{
  const t=await setup({respondFails:true});
  await t.click();
  expect(t.delivered).toHaveLength(1);expect(t.delivered[0]).toContain('답변: 한 번 허용');
  // Not confirmed yet: still saved, not removed, and a second click sends nothing twice.
  expect(t.removed).toEqual([]);
  await t.click();
  expect(t.delivered).toHaveLength(1);expect(t.notes.at(-1)).toContain('전달하고 있습니다');
  t.answer();
  await vi.waitFor(()=>expect(t.removed).toEqual(['300']),{timeout:4_000});
  await t.click();
  expect(t.notes.at(-1)).toContain('이미 답한');
  t.forms.stop();
 });
 it('answers Discord within its three seconds although the state of the question is slow to look up',async()=>{
  const t=await setup({slowMs:10_000}),start=Date.now();
  await t.click();
  expect(Date.now()-start).toBeLessThan(2_500);expect(t.delivered).toHaveLength(1);
  t.forms.stop();
 });
 it('keeps the card when the answer cannot be handed over; the next click works',async()=>{
  let up=false;
  const t=await setup({deliver:()=>up});
  await t.click();
  expect(t.delivered).toEqual([]);expect(t.notes.at(-1)).toContain('카드는 그대로 열려');expect(t.forms.open()).toHaveLength(1);
  up=true;
  await t.click();
  expect(t.delivered).toHaveLength(1);
  t.answer();
  await vi.waitFor(()=>expect(t.removed).toEqual(['300']),{timeout:4_000});
  t.forms.stop();
 });
 it('opens the card again when the agent never confirms, and says so',async()=>{
  const t=await setup({confirmMs:120});
  await t.click();
  expect(t.forms.open()).toHaveLength(0);
  await vi.waitFor(()=>expect(t.forms.open()).toHaveLength(1),{timeout:4_000});
  await vi.waitFor(()=>expect(t.sent.at(-1)).toContain('전달되지 않았습니다'));
  expect(t.removed).toEqual([]);expect(JSON.stringify(t.edits.at(-1))).toContain('custom_id');
  await t.click();
  expect(t.delivered).toHaveLength(2);
  t.forms.stop();
 });
});
