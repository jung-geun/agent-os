import {existsSync} from 'node:fs';
import {rm,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import type {InstallMethod} from '@agent-os/contracts/edition';
import {devMarkerFile,devMode,type DevModeResult} from '../../apps/control/src/dev-mode.ts';

/*
 * `agentos dev status|enable|disable`: shows whether development mode (docs/plugins.md §7.1) is on and why, and creates / removes the
 * developer marker `<installRoot>/.agentos-dev`. enable/disable work on source installs only. `devEnabled` is the stored dev.enabled
 * (read by the caller; undefined when never set).
 */

export interface DevCommandContext {
 installRoot:string;
 env:NodeJS.ProcessEnv;
 installMethod:InstallMethod;
 edition?:string;
 devEnabled?:boolean|undefined;
 out:(line:string)=>void;
}
export type DevAction='status'|'enable'|'disable';

export function devStatusReport(context:Omit<DevCommandContext,'out'>):DevModeResult&{text:string}{
 const result=devMode({installRoot:context.installRoot,env:context.env,installMethod:context.installMethod,edition:context.edition,settings:{enabled:context.devEnabled}});
 return {...result,text:'개발 모드: '+(result.active?'켜짐':'꺼짐')+'\n'+result.reasons.map(reason=>'- '+reason).join('\n')};
}

/** Returns the exit code. */
export async function runDevCommand(action:DevAction,context:DevCommandContext):Promise<number>{
 if(action==='status'){context.out(devStatusReport(context).text);return 0;}
 if(context.installMethod!=='source'||context.edition==='os'){
  context.out('개발자 표식은 소스 설치(git 체크아웃)에서만 만들거나 지울 수 있습니다. 이 설치는 '+(context.edition==='os'?'AgentOS OS 에디션':context.installMethod==='npm'?'npm 패키지':context.installMethod==='container'?'Docker 이미지':'소스가 아님')+'입니다. 일반 업데이트는 agentos update 를 쓰세요.');
  return 1;
 }
 const file=join(context.installRoot,devMarkerFile);
 if(action==='enable'){
  if(!existsSync(file))await writeFile(file,'AgentOS developer marker: enables agent upgrade on this source install. Remove with `agentos dev disable`.\n',{mode:0o644});
  context.out('개발자 표식을 만들었습니다: '+file+'\n서비스를 다시 시작하면 개발 기능이 켜집니다.');
  return 0;
 }
 await rm(file,{force:true});
 context.out('개발자 표식을 지웠습니다: '+file+(context.env.AGENTOS_DEV==='1'?'\n환경 변수 AGENTOS_DEV=1 이 남아 있어 개발 모드가 계속 켜집니다.':'\n서비스를 다시 시작하면 개발 기능이 꺼집니다.'));
 return 0;
}
