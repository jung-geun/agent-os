import {z} from 'zod';
import {ComputerAction,ComputerInputText,ComputerKey,ComputerRisk,DesktopFrame} from './desktop.ts';

const coordinate=z.number().int().nonnegative().max(16383);
const stepMeta={risk:ComputerRisk.optional()};
/** One step of a batch: a ComputerAction without its frameId (the batch carries one), plus double_click and wait. */
export const ScreenStep=z.discriminatedUnion('action',[
 z.object({action:z.literal('click'),...stepMeta,x:coordinate,y:coordinate,button:z.enum(['left','middle','right']).default('left'),clicks:z.union([z.literal(1),z.literal(2)]).default(1)}).strict()
  .refine(value=>value.clicks!==2||value.button==='left','Only left-button double-click is supported'),
 z.object({action:z.literal('double_click'),...stepMeta,x:coordinate,y:coordinate}).strict(),
 z.object({action:z.literal('move'),...stepMeta,x:coordinate,y:coordinate}).strict(),
 z.object({action:z.literal('type'),...stepMeta,text:ComputerInputText}).strict(),
 z.object({action:z.literal('key'),...stepMeta,keys:z.array(ComputerKey).min(1).max(5).refine(keys=>new Set(keys).size===keys.length,'Keys must be unique')}).strict(),
 z.object({action:z.literal('scroll'),...stepMeta,x:coordinate,y:coordinate,direction:z.enum(['up','down','left','right']),amount:z.number().int().min(1).max(10)}).strict(),
 z.object({action:z.literal('drag'),...stepMeta,start:z.object({x:coordinate,y:coordinate}).strict(),x:coordinate,y:coordinate}).strict(),
 z.object({action:z.literal('wait'),ms:z.number().int().min(1).max(10000)}).strict(),
]);
export type ScreenStep=z.infer<typeof ScreenStep>;
export const maxScreenSteps=20;
/** Several steps from one observed frame, one image at the end (computer-batch.ts). */
export const ScreenBatch=z.object({action:z.literal('batch'),frameId:z.uuid(),summary:z.string().min(1).max(1000).optional(),actions:z.array(ScreenStep).min(1).max(maxScreenSteps)}).strict();
/** Agent-authenticated AgentOS browser surface; never the owner's current DOM. */
export const ScreenAction=z.discriminatedUnion('action',[...ComputerAction.options,ScreenBatch]);
export type ScreenAction=z.infer<typeof ScreenAction>;
/** How a batch ended (present only for action batch). */
export const ScreenBatchResult=z.object({
 completed:z.number().int().nonnegative().max(maxScreenSteps),total:z.number().int().min(1).max(maxScreenSteps),elapsedMs:z.number().int().nonnegative(),
 stopped:z.object({index:z.number().int().min(1).max(maxScreenSteps),action:z.string().max(40),reason:z.enum(['failed','user']),message:z.string().max(500),code:z.string().max(100).optional()}).strict().nullable(),
}).strict();
export const ScreenViewportSize=z.object({width:z.number().int().min(320).max(3840),height:z.number().int().min(240).max(2160)}).strict()
 .refine(value=>value.width*value.height<=8294400,'Viewport exceeds the pixel limit');
export const ScreenViewerInput=ScreenViewportSize.safeExtend({clientId:z.uuid(),visible:z.boolean(),focused:z.boolean()}).strict();
export type ScreenViewerInput=z.infer<typeof ScreenViewerInput>;
export const ScreenViewerRemove=z.object({clientId:z.uuid()}).strict();
export const ScreenViewport=ScreenViewportSize.safeExtend({source:z.enum(['default','owner']),clientId:z.uuid().nullable()}).strict();
export type ScreenViewport=z.infer<typeof ScreenViewport>;
const counter=z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
export const ScreenReceipt=z.object({
 id:z.uuid(),action:z.enum(['screenshot','move','click','type','key','scroll','drag','batch']),
 sourceFrameId:z.uuid().nullable(),frameId:z.uuid(),desktopId:z.uuid(),
 generation:counter,controlEpoch:counter,completedAt:z.iso.datetime(),
 outcome:z.literal('dispatched'),
}).strict();
export type ScreenReceipt=z.infer<typeof ScreenReceipt>;
export const ScreenControl=z.object({action:z.enum(['stop','takeover','allow']),expectedEpoch:counter}).strict();
export const ScreenMonitor=z.object({
 target:z.literal('isolated-agentos-browser'),mode:z.enum(['idle','agent','blocked','stopping','uncertain']),
 controlEpoch:counter,desktopId:z.uuid().nullable(),generation:counter.nullable(),
 viewport:ScreenViewport,source:z.object({kind:z.enum(['main','external']),id:z.string().min(1).max(1024)}).strict().nullable(),
 cursor:z.object({x:z.number().int().nonnegative().max(3839),y:z.number().int().nonnegative().max(2159)}).strict().nullable(),
 receipt:ScreenReceipt.nullable(),sampledAt:z.iso.datetime(),
 frame:DesktopFrame.nullable(),image:z.object({data:z.string().max(24*1024*1024),mimeType:z.literal('image/png')}).strict().nullable(),
}).strict();
export type ScreenMonitor=z.infer<typeof ScreenMonitor>;
