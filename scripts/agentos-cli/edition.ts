import {editionLabel,editionProfiles,type BootcStatus,type EditionCapabilities,type EditionInfo} from '@agent-os/contracts/edition';
import {bootcStatus,bootcSummary,currentEditionInfo} from '../../apps/control/src/edition.ts';
import {pad,textWidth} from './text.ts';

/*
 * `agentos edition [--json]`: which AgentOS edition this machine runs (docs/editions.md) and what that edition has.
 * Only reads: the detection files, /etc/os-release and, on AgentOS OS, `bootc status`.
 */

export interface EditionReport {
 edition:EditionInfo;
 label:string;
 summary:string;
 updateHint:string;
 capabilities:EditionCapabilities;
 /** AgentOS OS only: the read-only bootc status. */
 bootc:BootcStatus|null;
}

export async function editionReport(options:{info?:EditionInfo;bootc?:()=>Promise<BootcStatus>}={}):Promise<EditionReport>{
 const info=options.info??currentEditionInfo(),profile=editionProfiles[info.edition];
 const bootc=info.edition==='os'?await (options.bootc??(()=>bootcStatus()))().catch(()=>null):null;
 // The Docker image runs as the Linux native edition but is updated by replacing the image.
 const updateHint=info.installMethod==='container'?'Docker 이미지: 새 태그로 이미지 교체 (docker pull 후 같은 /data 볼륨으로 컨테이너 다시 만들기)':profile.updateHint;
 return {edition:info,label:editionLabel(info)+(info.installMethod==='container'?' · Docker 이미지':''),summary:profile.summary,updateHint,capabilities:profile.capabilities,bootc};
}

const sourceText:Record<EditionInfo['source'],string>={env:'환경변수 AGENTOS_EDITION',platform:'운영체제 (macOS)',marker:'/usr/lib/agentos/edition',default:'Linux 기본값 (이미지 표시 파일 없음)'};
const yes=(value:boolean)=>value?'예':'아니요';
/** Capability rows in display order: label and the value as words. */
export function capabilityRows(c:EditionCapabilities):[string,string][]{
 return [
  ['로그인 시 자동 시작 (LaunchAgent)',yes(c.launchAgent)],
  ['systemd 사용자 유닛',yes(c.systemdUser)],
  ['systemd 시스템 서비스',yes(c.systemdSystem)],
  ['macOS VM 컴퓨터 (VZ)',yes(c.vzComputers)],
  ['Linux 컴퓨터 (Docker)',yes(c.dockerComputers)],
  ['Linux 테스트 VM 호스트 (agentos vm)',yes(c.linuxVmHost)],
  ['샌드박스 gateway (OpenShell)',yes(c.sandboxGateway)],
  ['exec 격리',c.execIsolation],
  ['비밀 저장소',({'macos-keychain':'macOS 키체인','secret-service':'Secret Service (secret-tool)'} as const)[c.keychain]],
  ['업데이트 방식',c.selfUpgrade==='image'?'이미지 (bootc)':'소스 자체 업그레이드'],
  ['릴리스 태그 자동 적용',yes(c.releaseWatcher)],
  ['읽기 전용 시스템 (/usr)',yes(c.readOnlySystem)],
  ['데스크톱',({'macos-app':'Mac 앱 (apps/desktop-mac)',any:'아무 데스크톱·브라우저 또는 헤드리스',kiosk:'키오스크 세션 (greetd + cage + Chromium)'} as const)[c.desktopShell]],
  ['브라우저 엔진',({'google-chrome':'Google Chrome','chrome-or-chromium':'Chrome 또는 Chromium',chromium:'Chromium'} as const)[c.browser]],
  ['시스템 음성',({'macos-say':'macOS say','espeak-ng-or-piper':'espeak-ng / piper'} as const)[c.voice]],
  ['PDF',c.pdf==='pdfkit'?'PDFKit':'poppler'],
  ['Docker',c.docker==='builtin'?'이미지에 포함':'선택'],
 ];
}

export function renderEdition(report:EditionReport):string[]{
 const {edition:info}=report;
 const lines=['에디션: '+report.label,'  '+report.summary,'판별: '+sourceText[info.source]+(info.bootc?' · bootc 부팅 (/run/ostree-booted)':'')+(info.variantId?' · VARIANT_ID='+info.variantId:''),'업데이트: '+report.updateHint];
 if(report.bootc)lines.push('이미지 상태: '+bootcSummary(report.bootc));
 lines.push('','능력:');
 const rows=capabilityRows(report.capabilities),width=Math.max(...rows.map(([label])=>textWidth(label)));
 // Terminal columns, not characters: Hangul is two columns wide.
 for(const [label,value] of rows)lines.push('  '+pad(label,width)+'  '+value);
 return lines;
}

export async function editionCommand(command:{json:boolean},io:{out:(text:string)=>void},options:Parameters<typeof editionReport>[0]={}):Promise<number>{
 const report=await editionReport(options);
 io.out(command.json?JSON.stringify(report,null,2):renderEdition(report).join('\n'));
 return 0;
}
