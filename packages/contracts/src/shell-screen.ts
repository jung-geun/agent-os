import {z} from 'zod';
import {ComputerAction,DesktopFrame} from './desktop.ts';

/** Agent-authenticated AgentOS browser surface; never the owner's current DOM. */
export const ScreenAction=ComputerAction;
export type ScreenAction=z.infer<typeof ScreenAction>;
export const ScreenViewportSize=z.object({width:z.number().int().min(320).max(3840),height:z.number().int().min(240).max(2160)}).strict()
 .refine(value=>value.width*value.height<=8294400,'Viewport exceeds the pixel limit');
export const ScreenViewerInput=ScreenViewportSize.safeExtend({clientId:z.uuid(),visible:z.boolean(),focused:z.boolean()}).strict();
export type ScreenViewerInput=z.infer<typeof ScreenViewerInput>;
export const ScreenViewerRemove=z.object({clientId:z.uuid()}).strict();
export const ScreenViewport=ScreenViewportSize.safeExtend({source:z.enum(['default','owner']),clientId:z.uuid().nullable()}).strict();
export type ScreenViewport=z.infer<typeof ScreenViewport>;
const counter=z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
export const ScreenReceipt=z.object({
 id:z.uuid(),action:z.enum(['screenshot','move','click','type','key','scroll','drag']),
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
