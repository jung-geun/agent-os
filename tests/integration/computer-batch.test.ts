import {describe,expect,it} from 'vitest';
import {AppError} from '@agent-os/contracts';
import {batchText,computerSpeedSettingRows,cursorPath,fitImage,imageHash,maxBatchActions,observeScreen,pruneScreenImages,prunedImageText,readComputerSpeed,runActionBatch,settledCapture,speedProfiles,userStopMessage} from '../../apps/control/src/computer-batch.ts';
import {decodePng,downscalePng,pngSize} from '../../apps/control/src/png-scale.ts';
import {makePng} from './png-fixture.ts';

const profile={...speedProfiles.fast,settleIntervalMs:5,settleMaxMs:60};

describe('computer batch',()=>{
 it('runs steps in order, handles waits itself and stops at the first failure with the step and reason',async()=>{
  const done:string[]=[];
  const outcome=await runActionBatch([{a:'click'},{a:'wait',ms:20},{a:'type'},{a:'bad'},{a:'key'}],{
   name:step=>step.a,waitMs:step=>step.ms,gapMs:0,
   perform:async step=>{if(step.a==='bad')throw new AppError('browser_command_failed','Unknown ref e9',422);done.push(step.a);},
  });
  expect(done).toEqual(['click','type']);
  expect(outcome).toMatchObject({completed:3,total:5,stopped:{index:4,action:'bad',reason:'failed',code:'browser_command_failed',message:'Unknown ref e9'}});
  expect(outcome.elapsedMs).toBeGreaterThanOrEqual(18);
  expect(batchText(outcome,null)).toMatch(/^Stopped at step 4\/5 \(bad\): Unknown ref e9 Steps 1-3 ran; later steps did not\.$/);
 });
 it('pauses for a person before the next step and during a wait, and treats an owner takeover error as theirs',async()=>{
  let active=false;const done:number[]=[];
  const outcome=await runActionBatch([1,2,3],{name:String,gapMs:0,userActive:()=>active,perform:async step=>{done.push(step);if(step===1)active=true;}});
  expect(done).toEqual([1]);expect(outcome.stopped).toMatchObject({index:2,reason:'user',message:userStopMessage});
  let waiting=false;
  const waited=await runActionBatch([{w:5000}],{name:()=>'wait',waitMs:step=>step.w,gapMs:0,userActive:()=>{const was=waiting;waiting=true;return was;},perform:async()=>{}});
  expect(waited.stopped?.reason).toBe('user');expect(waited.elapsedMs).toBeLessThan(1000);
  const taken=await runActionBatch(['click'],{name:String,gapMs:0,perform:async()=>{throw new AppError('conflict','Owner control',409);},userStop:()=>true});
  expect(taken.stopped).toMatchObject({index:1,reason:'user'});
 });
 it('propagates cancellation and fatal errors, and bounds the batch size',async()=>{
  const controller=new AbortController();
  await expect(runActionBatch([1,2],{name:String,gapMs:0,signal:controller.signal,perform:async()=>{controller.abort();throw new Error('x');}})).rejects.toThrow();
  await expect(runActionBatch([1],{name:String,gapMs:0,fatal:()=>true,perform:async()=>{throw new Error('uncertain');}})).rejects.toThrow('uncertain');
  await expect(runActionBatch(Array.from({length:maxBatchActions+1},(_,i)=>i),{name:String,gapMs:0,perform:async()=>{}})).rejects.toMatchObject({code:'invalid_input'});
  await expect(runActionBatch([],{name:String,gapMs:0,perform:async()=>{}})).rejects.toMatchObject({code:'invalid_input'});
 });
 it('waits for two equal captures, bounded, and reports an unchanged screen without an image',async()=>{
  const frames=['a','b','c','c'];let index=0;
  const settled=await settledCapture(async()=>({data:frames[Math.min(index++,frames.length-1)]!}),{intervalMs:1,maxMs:1000});
  expect(settled).toMatchObject({stable:true,captures:4,image:{data:'c'}});
  let counter=0;
  const moving=await settledCapture(async()=>({data:String(counter++)}),{intervalMs:5,maxMs:30});
  expect(moving.stable).toBe(false);expect(moving.waitedMs).toBeLessThan(200);
  const png=makePng(40,30).toString('base64');
  const first=await observeScreen(async()=>({mimeType:'image/png',data:png}),{previousHash:null,profile});
  expect(first.observation).toMatchObject({changed:true,stable:true,image:{width:40,height:30,scaled:false}});
  const again=await observeScreen(async()=>({mimeType:'image/png',data:png}),{previousHash:first.hash,profile});
  expect(again.observation.changed).toBe(false);expect(again.observation.image).toBeUndefined();
  expect(batchText(null,again.observation)).toContain('No visible change');
  expect(first.hash).toBe(imageHash(png));
 });
 it('downscales real PNGs into the image budget and keeps small or unsupported ones',()=>{
  const big=makePng(2560,1600,(x,y)=>[x%256,y%256,(x+y)%256,255]);
  const scaled=downscalePng(big,1280,800)!;
  expect(scaled).toMatchObject({width:1280,height:800});expect(pngSize(scaled.png)).toEqual({width:1280,height:800});
  // The re-encoded image decodes again, and each pixel is the average of its 2x2 source block.
  const decoded=decodePng(scaled.png)!;
  expect(decoded).toMatchObject({width:1280,height:800,channels:3});
  expect([...decoded.pixels.subarray(0,3)]).toEqual([1,1,1]);// (0,0),(1,0),(0,1),(1,1): r 0,1,0,1 → .5 rounds to 1 … g 0,0,1,1, b 0,1,1,2
  const at=(x:number,y:number)=>[...decoded.pixels.subarray((y*1280+x)*3,(y*1280+x)*3+3)];
  expect(at(100,50)).toEqual([Math.round((200+201+200+201)/4)%256,Math.round((100+100+101+101)/4),Math.round((300+301+301+302)/4)%256]);
  expect(downscalePng(makePng(100,50),1280,800)).toBeNull();
  const fitted=fitImage({mimeType:'image/png',data:big.toString('base64')});
  expect(fitted).toMatchObject({width:1280,height:800,scaled:true});expect(fitted.data.length).toBeLessThan(big.toString('base64').length);
  const odd=fitImage({mimeType:'image/png',data:makePng(3000,10).toString('base64')});
  expect(odd).toMatchObject({width:1280,scaled:true});expect(odd.height).toBeGreaterThanOrEqual(1);
 });
 it('animates the pointer only when the speed asks for it',()=>{
  expect(cursorPath({x:0,y:0},{x:100,y:50},speedProfiles.normal)).toEqual([{x:100,y:50}]);
  expect(cursorPath(null,{x:100,y:50},speedProfiles.slow)).toEqual([{x:100,y:50}]);
  const path=cursorPath({x:0,y:0},{x:100,y:50},speedProfiles.slow);
  expect(path).toHaveLength(speedProfiles.slow.moveSteps);expect(path.at(-1)).toEqual({x:100,y:50});
 });
 it('stores computer.actionSpeed in the settings store',async()=>{
  const files=new Map<string,string>(),store={get:async(name:string)=>files.get(name),set:async(name:string,value:string)=>{files.set(name,value);}};
  const [row]=computerSpeedSettingRows(store);
  expect(row!.key).toBe('computer.actionSpeed');expect(await row!.read()).toBe('normal');
  expect(()=>row!.parse('warp')).toThrow();
  await row!.write(row!.parse(' SLOW '));
  expect(await readComputerSpeed(store)).toBe('slow');expect(await row!.read()).toBe('slow');
 });
 it('drops older screen images from the model context in steps, never user photos or other tools',()=>{
  const image={type:'image',data:'x',mimeType:'image/png'};
  const shot=(index:number)=>({role:'toolResult',toolName:'browser',toolCallId:'c'+index,content:[{type:'text',text:'s'+index},image],isError:false,timestamp:index});
  const messages=[{role:'user',content:[image]},{role:'toolResult',toolName:'read_file',content:[image]},...Array.from({length:6},(_,i)=>shot(i))];
  expect(pruneScreenImages(messages)).toBe(messages);
  const seven=[...messages,shot(6)],pruned=pruneScreenImages(seven);
  const kept=(list:typeof seven)=>list.filter(message=>message.role==='toolResult'&&message.toolName==='browser').map(message=>(message.content as {type:string}[]).some(block=>block.type==='image'));
  expect(kept(pruned)).toEqual([false,false,false,false,true,true,true]);
  expect((pruned[2]!.content as {type:string;text?:string}[])[1]).toEqual({type:'text',text:prunedImageText});
  expect(pruned[0]).toBe(seven[0]);expect(pruned[1]).toBe(seven[1]);expect(pruned).toHaveLength(seven.length);
  // The cut stays put for the next three images (a stable cached prefix), then moves by four.
  expect(kept(pruneScreenImages([...seven,shot(7),shot(8),shot(9)]))).toEqual([false,false,false,false,true,true,true,true,true,true]);
  expect(kept(pruneScreenImages([...seven,shot(7),shot(8),shot(9),shot(10)]))).toEqual([...Array(8).fill(false),true,true,true]);
  expect(pruneScreenImages([{role:'toolResult',toolName:'agent_os_screen',content:Array(8).fill(image)}])[0]!.content.filter(block=>block.type==='image')).toHaveLength(4);
 });
});
