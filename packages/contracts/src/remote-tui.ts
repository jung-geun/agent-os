import {z} from 'zod';

export const remoteTuiPrefix='aos_tui_';
export const RemoteTuiToken=z.string().regex(/^aos_tui_[A-Za-z0-9_-]{43}$/);
export const remoteTuiProjectsPath='/api/remote-tui/projects';
export const remoteTuiHistoryPath=remoteTuiProjectsPath+'/:projectId/shared/:sessionId';
export const RemoteTuiIds=z.object({projectId:z.uuid(),sessionId:z.uuid()});
export const SharedProjectList=z.object({projects:z.array(z.object({id:z.uuid(),name:z.string(),conversations:z.array(z.object({id:z.uuid(),title:z.string()}))}))});
export const SharedProjectHistory=z.object({title:z.string(),messages:z.array(z.object({role:z.enum(['user','assistant']),text:z.string()}))});
export const loopbackHostname=(name:string)=>['localhost','127.0.0.1','[::1]'].includes(name);
