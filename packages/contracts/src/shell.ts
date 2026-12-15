import {z} from 'zod';
export const ShellActor=z.object({kind:z.enum(['main','subagent','owner']),id:z.string().min(1).max(1024)}).strict();
export const ShellCommandKind=z.enum(['open-app','focus','close','minimize','maximize','restore','move-resize','navigate','show-desktop','pin','unpin']);
export const ShellCommandInput=z.object({kind:ShellCommandKind,args:z.record(z.string(),z.json()).default({})}).strict();
export const ShellCommand=ShellCommandInput.extend({id:z.uuid(),actor:ShellActor,targetId:z.uuid(),createdAt:z.iso.datetime(),expiresAt:z.iso.datetime()});
export type ShellCommand=z.infer<typeof ShellCommand>;
export const ShellWindow=z.object({id:z.uuid(),app:z.string().min(1).max(100),path:z.string().max(4096),title:z.string().max(300),rectangle:z.object({x:z.number().finite(),y:z.number().finite(),width:z.number().positive().finite(),height:z.number().positive().finite()}).strict(),minimized:z.boolean(),maximized:z.boolean(),active:z.boolean(),z:z.number().int().nonnegative()}).strict();
export const ShellStateInput=z.object({clientId:z.uuid(),focused:z.boolean(),windows:z.array(ShellWindow).max(100),pins:z.array(z.string().max(100)).max(100).optional(),ack:z.object({id:z.uuid(),status:z.enum(['applied','rejected']),reason:z.string().max(500).optional()}).strict().optional()}).strict();
export type ShellStateInput=z.infer<typeof ShellStateInput>;
