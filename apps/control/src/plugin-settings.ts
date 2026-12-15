import {z} from 'zod';
import {AppError} from '@agent-os/contracts';
import {pluginEnabledKey,pluginSettingKey,type PluginManifest,type PluginSettingDecl} from '@agent-os/contracts/plugin';
import type {PrivateStore} from './config.ts';

/*
 * Plugin setting values and catalog rows (docs/plugins.md §5.4, work unit W2). Values live in PrivateStore `plugin.<id>.settings.json`
 * (one JSON object, relative key → value) and are always validated against the manifest declaration: a stored value that no longer fits
 * (manifest changed) reads as the default. The rows below are only collected here; I1 turns them into agentos-settings.ts Setting rows.
 */
export const pluginSettingsName=(id:string)=>'plugin.'+id+'.settings.json';

/** Parses one input against a declaration (strings from chat/CLI are accepted for booleans and numbers); throws AppError 422. */
export function parsePluginSettingValue(decl:PluginSettingDecl,input:unknown):unknown{
 const bad=(message:string):never=>{throw new AppError('invalid_input',decl.key+': '+message,422);};
 switch(decl.type){
  case 'boolean':{
   if(typeof input==='boolean')return input;
   if(input==='true')return true;if(input==='false')return false;
   return bad('true 또는 false여야 합니다.');
  }
  case 'integer':case 'number':{
   const value=typeof input==='string'&&input.trim()!==''?Number(input):input;
   if(typeof value!=='number'||!Number.isFinite(value))return bad('숫자여야 합니다.');
   if(decl.type==='integer'&&!Number.isInteger(value))return bad('정수여야 합니다.');
   if(decl.min!==undefined&&value<decl.min)return bad(decl.min+' 이상이어야 합니다.');
   if(decl.max!==undefined&&value>decl.max)return bad(decl.max+' 이하여야 합니다.');
   return value;
  }
  case 'string':{
   if(typeof input!=='string')return bad('문자열이어야 합니다.');
   const max=decl.maxLength??4000;if(input.length>max)return bad(max+'자 이하여야 합니다.');
   if(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(input))return bad('제어 문자는 쓸 수 없습니다.');
   return input;
  }
  case 'enum':{
   if(typeof input!=='string'||!decl.values.includes(input))return bad(decl.values.join(' | ')+' 중 하나여야 합니다.');
   return input;
  }
 }
}
/** Human description of the allowed values (the catalog's `values` column). */
export function pluginSettingValues(decl:PluginSettingDecl):string{
 switch(decl.type){
  case 'boolean':return 'true | false';
  case 'integer':case 'number':return decl.min!==undefined||decl.max!==undefined?(decl.min??'-∞')+' ~ '+(decl.max??'∞'):decl.type==='integer'?'정수':'숫자';
  case 'string':return '문자열 (최대 '+(decl.maxLength??4000)+'자)';
  case 'enum':return decl.values.join(' | ');
 }
}

const Stored=z.record(z.string(),z.unknown());
export class PluginSettingsStore {
 private queue:Promise<unknown>=Promise.resolve();
 constructor(private readonly store:Pick<PrivateStore,'get'|'set'>){}
 private async raw(id:string):Promise<Record<string,unknown>>{
  const text=await this.store.get(pluginSettingsName(id));if(text===undefined)return {};
  try{const parsed=Stored.safeParse(JSON.parse(text));return parsed.success?parsed.data:{};}catch{return {};}
 }
 /** The value of a declared setting: the stored one when it still fits the declaration, else the default. */
 async read(manifest:PluginManifest,key:string):Promise<unknown>{
  const decl=manifest.settings.find(s=>s.key===key);if(!decl)throw new AppError('invalid_input','플러그인 '+manifest.id+'에 선언되지 않은 설정입니다: '+key,422);
  const values=await this.raw(manifest.id);
  if(!Object.prototype.hasOwnProperty.call(values,key))return decl.default;
  try{return parsePluginSettingValue(decl,values[key]);}catch{return decl.default;}
 }
 async write(manifest:PluginManifest,key:string,input:unknown):Promise<unknown>{
  const decl=manifest.settings.find(s=>s.key===key);if(!decl)throw new AppError('invalid_input','플러그인 '+manifest.id+'에 선언되지 않은 설정입니다: '+key,422);
  const value=parsePluginSettingValue(decl,input);
  const run=this.queue.then(async()=>{const values=await this.raw(manifest.id);values[key]=value;await this.store.set(pluginSettingsName(manifest.id),JSON.stringify(values)+'\n');return value;});
  this.queue=run.catch(()=>undefined);
  return run;
 }
}

/**
 * A catalog row of a plugin (I1 maps it 1:1 onto agentos-settings.ts `Setting`: key, group, description, values, who, read, parse, write;
 * level confirm/approval → risk). `legacy` rows keep a migrated plugin's old key (manifest legacy.settingKeys).
 */
export interface PluginSettingRow {
 pluginId:string;key:string;group:string;description:string;values:string;who:'manager'|'owner';level:'normal'|'confirm'|'approval';legacy:boolean;
 read():Promise<unknown>;parse(input:unknown):unknown;write(value:unknown,changedBy:string):Promise<void>;
}
export function pluginSettingGroup(manifest:Pick<PluginManifest,'name'>):string{return '플러그인 · '+manifest.name;}
export function pluginEnabledRow(manifest:PluginManifest,io:{read():Promise<boolean>;write(enabled:boolean,changedBy:string):Promise<void>}):PluginSettingRow{
 return {pluginId:manifest.id,key:pluginEnabledKey(manifest.id),group:pluginSettingGroup(manifest),description:'플러그인 "'+manifest.name+'" 켜기/끄기. 끄면 이 플러그인의 앱·도구·설정이 사라지고 라우트는 404로 닫힙니다(데이터는 남습니다).',
  values:'true | false',who:'owner',level:'confirm',legacy:false,read:io.read,
  parse:input=>{if(typeof input==='boolean')return input;if(input==='true')return true;if(input==='false')return false;throw new AppError('invalid_input','true 또는 false여야 합니다.',422);},
  write:async(value,changedBy)=>io.write(value as boolean,changedBy)};
}
export function pluginSettingRowsOf(manifest:PluginManifest,settings:PluginSettingsStore,changed:(key:string,value:unknown)=>void):PluginSettingRow[]{
 const legacy=new Set(manifest.legacy.settingKeys);
 return manifest.settings.map(decl=>({
  pluginId:manifest.id,key:legacy.has(decl.key)?decl.key:pluginSettingKey(manifest.id,decl.key),group:pluginSettingGroup(manifest),
  description:decl.description??decl.key,values:pluginSettingValues(decl),who:decl.who,level:decl.level,legacy:legacy.has(decl.key),
  read:()=>settings.read(manifest,decl.key),parse:input=>parsePluginSettingValue(decl,input),
  write:async(value:unknown)=>{const stored=await settings.write(manifest,decl.key,value);changed(decl.key,stored);}
 }));
}
