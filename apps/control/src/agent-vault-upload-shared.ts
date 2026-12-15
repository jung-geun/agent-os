import type {z} from 'zod';
import {AgentVaultUploadApply,type AgentVaultArchiveFormat,type AgentVaultUploadJob,type AgentVaultUploadPlan,type AgentVaultUploadResult,type AgentVaultConflictChoice} from '@agent-os/contracts/agent-vault';
import {agentVaultDatabaseFiles} from '@agent-os/contracts/agent-vault';
import type {Planned,Options,Operation} from './agent-vault-upload.ts';

export type DocOperation=Extract<Operation,{type:'doc'}>;
export type ApplyInput=z.output<typeof AgentVaultUploadApply>;
export interface ArchiveState {format:AgentVaultArchiveFormat;file:string;received:number;declared:number|null;extracted:boolean}
/** A note whose vault path already holds something else: what every choice needs. */
export interface ConflictInfo {
 internal:boolean;append:boolean;title:string;text:string;content:string;
 existing:{sha256:string;updated:string|null;replaceable:boolean}|null;
 alternative:{path:string;state:'missing'|'same'|'other'};uploadedDay:string|null;
}
export type Existing={state:'missing'}|{state:'present';bodyHash:string|null;sha256:string;updated:string|null;replaceable:boolean};
export interface JobEntry {job:AgentVaultUploadJob;promise:Promise<AgentVaultUploadResult>}
export type Progress=(done:number,total:number)=>void;
export interface Classified {key:string;planId:string;at:number;items:Planned[];layout:'agent-vault'|'markdown';detected:AgentVaultUploadPlan['detected'];warnings:string[];existingProjects:Set<string>}
/** A cached dry run is applied as it is for this long; after that (or with other mapping options) it is computed again. */
export const planReuseMs=30*60*1000;
export const databasePath=agentVaultDatabaseFiles[0],databaseWal=databasePath+'-wal';
export const vaultAreas=new Set(['projects','shared','user','_meta','.agent-vault']);
export const message=(error:unknown)=>(error instanceof Error?error.message:String(error));
/** The reason without its variable parts (a label in parentheses, a name after a colon), to count items by reason. */
export const reasonKey=(reason:string)=>reason.replace(/\s*\([^)]*\)/g,'').replace(/:\s.*$/s,'').trim();
export const maxConflictsShown=5000;
