import {existsSync} from 'node:fs';
import {join} from 'node:path';
import {AppError} from '@agent-os/contracts';
import type {InstallMethod} from '@agent-os/contracts/edition';

/*
 * Development mode (docs/plugins.md §7.1): agent upgrade proposals (agentos_upgrade, approving/rejecting proposals, the source-dev skill)
 * exist only on a development environment. Release-tag updates of a git checkout (upgrade.autoRelease, the upgrade window's status and
 * revert) are NOT development features: the agent-update plugin runs them on every source install (docs/release.md). It needs ALL of: installMethod 'source', a developer marker (`<installRoot>/.agentos-dev`
 * or AGENTOS_DEV=1) and the setting dev.enabled (default: true when a marker exists). npm / container / os installs are never
 * development mode, marker or not.
 */

export const devMarkerFile='.agentos-dev';
export const devEnv='AGENTOS_DEV';
export const devSettingName='dev.enabled';

export interface DevModeInput {
 installRoot:string;
 env:NodeJS.ProcessEnv;
 installMethod:InstallMethod;
 /** `enabled`: the stored dev.enabled (undefined = never set). */
 settings?:{enabled?:boolean|undefined};
 /** Test seam: does a file exist (default: the real file system). */
 exists?:(path:string)=>boolean;
 /** The edition, when known: 'os' is never development mode (its /usr is read-only). */
 edition?:string;
}
export interface DevModeResult {active:boolean;reasons:string[];marker:'file'|'env'|null}

export const devMarkerOf=(input:Pick<DevModeInput,'installRoot'|'env'|'exists'>):'file'|'env'|null=>{
 if((input.exists??existsSync)(join(input.installRoot,devMarkerFile)))return 'file';
 return input.env[devEnv]?.trim()==='1'?'env':null;
};

export function devMode(input:DevModeInput):DevModeResult{
 const marker=devMarkerOf(input),reasons:string[]=[];
 if(input.edition==='os')reasons.push('AgentOS OS 에디션은 이미지로 업데이트하므로 개발 기능이 꺼져 있습니다');
 else if(input.installMethod==='npm')reasons.push('npm 설치라 개발 기능이 꺼져 있습니다');
 else if(input.installMethod==='container')reasons.push('Docker 이미지라 개발 기능이 꺼져 있습니다');
 else{
  if(!marker)reasons.push('개발자 표식이 없습니다(설치 루트의 '+devMarkerFile+' 파일 또는 환경 변수 '+devEnv+'=1). agentos dev enable 로 켤 수 있습니다');
  else if(input.settings?.enabled===false)reasons.push('설정 '+devSettingName+'가 꺼져 있습니다');
 }
 return {active:reasons.length===0,reasons:reasons.length?reasons:['소스 설치 + 개발자 표식('+(marker==='file'?devMarkerFile+' 파일':devEnv+'=1')+')'+(input.settings?.enabled===true?' + 설정 '+devSettingName+' 켜짐':'')],marker};
}

const parseBool=(input:unknown)=>{
 if(typeof input==='boolean')return input;
 const text=typeof input==='string'?input.trim().toLowerCase():'';
 if(['true','on','yes','켜기','켬','1'].includes(text))return true;
 if(['false','off','no','끄기','끔','0'].includes(text))return false;
 throw new AppError('invalid_input','true 또는 false여야 합니다.',422);
};

/** The stored dev.enabled, or undefined when never set. */
export async function readDevEnabled(store:{get(name:string):Promise<string|undefined>}):Promise<boolean|undefined>{
 const raw=await store.get(devSettingName);
 return raw==='true'?true:raw==='false'?false:undefined;
}

/**
 * Rows for agentos-settings.ts (like activitySettingRows): the parent adds `...devSettingRows(this.deps.store,{installRoot,env,installMethod})`.
 * Owner only; a change needs confirmation. `read` shows the effective value (the stored one, else "marker exists").
 */
export function devSettingRows(store:{get(name:string):Promise<string|undefined>;set(name:string,value:string):Promise<void>},context:{installRoot?:string;env?:NodeJS.ProcessEnv;exists?:(path:string)=>boolean}={}){
 const marker=()=>devMarkerOf({installRoot:context.installRoot??'/nonexistent',env:context.env??process.env,exists:context.exists});
 return [{
  key:devSettingName,group:'개발',
  description:'개발 기능(에이전트 업그레이드 제안: agentos_upgrade 도구, 제안 승인·거절, source-dev 스킬)을 쓸지. 릴리스 태그 자동 업데이트(upgrade.autoRelease)는 개발 기능이 아니어서 이 설정과 무관하게 동작합니다. 소스 설치이고 개발자 표식(.agentos-dev 파일 또는 AGENTOS_DEV=1)이 있을 때만 실제로 켜집니다. 기본은 표식이 있으면 true. 껐다 켜면 서비스를 다시 시작한 뒤 적용됩니다.',
  values:'true | false',who:'owner' as const,
  read:async()=>(await readDevEnabled(store))??marker()!==null,
  parse:parseBool,
  risk:(value:unknown,_actor:unknown,current:unknown)=>value===current?null:value===false?'개발 기능을 끄면 에이전트가 설치본을 고치는 업그레이드 도구와 제안 승인이 사라지고 진행 중인 업그레이드 제안은 적용되지 않습니다. 릴리스 태그 자동 업데이트와 업그레이드 창(상태·되돌리기)은 그대로 남습니다.':'개발 기능을 켜면 에이전트가 업그레이드를 준비·제안할 수 있게 됩니다(적용은 여전히 소유자 승인 후).',
  write:async(value:unknown)=>{await store.set(devSettingName,String(value));},
 }];
}
