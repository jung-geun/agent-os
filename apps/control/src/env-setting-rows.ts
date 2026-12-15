import type {SettingRow} from './settings-rows-common.ts';

/*
 * 실행 환경 (웹 제어판 "실행 환경"의 읽기 전용 값) as catalogue rows `env.*`, so every surface shows what the web shows. They cannot be
 * changed: `permit` refuses every change (the value comes from the installation, not from a setting).
 */
export interface EnvInfo{platform:string;home:string;origin:string;edition?:string|undefined;installMethod?:string|undefined}
const refuse='읽기 전용입니다(설치·실행 환경에서 정해지는 값이라 설정으로 바꿀 수 없습니다).';
export function envSettingRows(info:()=>EnvInfo):SettingRow[]{
 const row=(field:keyof EnvInfo,text:string):SettingRow=>({
  key:'env.'+field,group:'실행 환경',description:text+' (읽기 전용)',values:'읽기 전용',who:'owner',
  read:async()=>info()[field]??null,
  parse:input=>input,
  permit:()=>refuse,
  write:async()=>{throw new Error(refuse);},
 });
 return [row('platform','운영체제·아키텍처'),row('home','AgentOS 데이터 루트'),row('origin','콘솔 origin(주소)'),row('edition','에디션(macOS 네이티브 / Linux 네이티브 / AgentOS OS)'),row('installMethod','설치 방식(source / package)')];
}
