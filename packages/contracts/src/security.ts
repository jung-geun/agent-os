import { createHash, timingSafeEqual } from 'node:crypto';
import { AppError, type Principal } from './index.ts';
export function canonical(value: unknown): string { if(value === null || typeof value !== 'object') return JSON.stringify(value); if(Array.isArray(value)) return '['+value.map(canonical).join(',')+']'; return '{'+Object.keys(value).sort().filter(k=>(value as Record<string,unknown>)[k]!==undefined).map(k=>JSON.stringify(k)+':'+canonical((value as Record<string,unknown>)[k])).join(',')+'}'; }
export const sha256 = (value:string|Buffer) => createHash('sha256').update(value).digest('hex');
export const payloadHash = (value:unknown) => sha256(canonical(value));
export function constantTimeEqual(a:string,b:string): boolean { const x=Buffer.from(a),y=Buffer.from(b);return x.length===y.length && timingSafeEqual(x,y); }
export function requireOwner(p:Principal):void { if(p.kind!=='owner') throw new AppError('forbidden','Owner access required',403); }
export function requirePermission(p:Principal,permission:string):void {if(p.kind!=='owner'&&!p.permissions.includes(permission)) throw new AppError('forbidden','Permission denied: '+permission,403);}
export function normalizeVaultPath(value:string):string { const path=value.replaceAll('\\','/').normalize('NFC');if(path.startsWith('/')||path.split('/').some(v=>v==='..'||v==='.'||v==='')||path.includes('\0'))throw new AppError('invalid_input','Invalid vault relative path');return path; }
// Only the owner reads every path. Agents and external clients read exactly their granted prefixes; no grant means nothing.
export function canReadPath(p:Principal,path:string):boolean {if(p.kind==='owner')return true;return p.permissions.includes('knowledge:read')&&p.prefixes.some(prefix=>path===prefix.replace(/\/$/,'')||path.startsWith(prefix.endsWith('/')?prefix:prefix+'/'));}
