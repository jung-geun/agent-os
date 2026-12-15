import {z} from 'zod';

/*
 * The three AgentOS editions (docs/editions.md):
 *  - macos: native on an Apple Silicon Mac (LaunchAgent, VZ computers and the Linux VM, sandbox-exec, OpenShell gateway, keychain,
 *    apps/desktop-mac).
 *  - linux: native on a Linux distribution the owner already runs (scripts/install-linux.sh, systemd user unit, Landlock, Secret
 *    Service, optional Docker); updated by the same source self-upgrade as macOS.
 *  - os: AgentOS OS, a single-purpose Fedora bootc image (infra/os): read-only /usr, AgentOS as a system service, a kiosk session
 *    (greetd + cage + Chromium → the web desktop); updated as a whole image (`bootc upgrade` / `bootc switch`, rollback).
 *
 * Detection contract shared with the image build (apps/control/src/edition.ts implements it):
 *  AGENTOS_EDITION (macos|linux|os; development and tests; `container` = the Docker image, which runs as linux) → darwin is macos →
 *  /usr/lib/agentos/edition containing `os` is os → otherwise linux. The image also sets VARIANT_ID=agentos in /etc/os-release;
 *  /run/ostree-booted only adds "bootc" to reports.
 */
export const editions=['macos','linux','os'] as const;
export const Edition=z.enum(editions);
export type Edition=z.infer<typeof Edition>;

/** Files of the detection contract (the OS image writes them). */
export const editionMarkerPath='/usr/lib/agentos/edition';
export const imageVersionPath='/usr/lib/agentos/image-version';
export const ostreeBootedPath='/run/ostree-booted';
export const osReleasePath='/etc/os-release';
export const editionEnv='AGENTOS_EDITION';

/** How AgentOS itself is updated: `source` = the upgrade runner rewrites the install (agentos_upgrade, release tags); `image` = bootc. */
export const UpdateMethod=z.enum(['source','image']);
export type UpdateMethod=z.infer<typeof UpdateMethod>;
/**
 * How the native editions' code got onto this machine: `source` = a checkout (git or a copy, pnpm install; agentos_upgrade and the
 * release-tag watcher rewrite it), `npm` = the npm package (<home>/releases/<version> + <home>/current; updated by `agentos update`,
 * docs/install.md). Detected from the install root's manifest.json (packages/contracts/src/npm-package.ts); AGENTOS_INSTALL_METHOD
 * overrides it for tests.
 */
export const InstallMethod=z.enum(['source','npm','container']);
export type InstallMethod=z.infer<typeof InstallMethod>;
export const installMethodEnv='AGENTOS_INSTALL_METHOD';
/**
 * `container`: the Docker image (infra/docker/agentos): the npm package installed into an image, data in a volume, updated by
 * replacing the image (docker pull + recreate), never in place. The image sets AGENTOS_EDITION=container; that value is not an
 * edition of its own — the code runs as the Linux native edition (same capabilities: Docker and VM features off unless present)
 * with installMethod 'container'. Without the variable, /.dockerenv plus an npm package run in place (not from an AgentOS
 * <home>/releases tree) is a container too.
 */
export const containerEditionValue='container';

/**
 * What an edition has. Only what code branches on or reports; a feature every edition has the same way is not listed.
 * A capability is what the edition is built for, not a promise that this machine has it installed (doctor checks that).
 */
export const EditionCapabilities=z.object({
 /** Login start as a macOS LaunchAgent (scripts/services.ts install-service). */
 launchAgent:z.boolean(),
 /** Login start as a systemd user unit (install-service on Linux). */
 systemdUser:z.boolean(),
 /** AgentOS runs as a system service shipped in the image (agentos.service). */
 systemdSystem:z.boolean(),
 /** macOS VM computers on Virtualization.framework (infra/vz). */
 vzComputers:z.boolean(),
 /** Linux computers as Docker containers (linux-computer-service.ts). */
 dockerComputers:z.boolean(),
 /** `agentos vm`: this machine hosts the Linux test VM (scripts/linux-vm.ts, VZ). */
 linuxVmHost:z.boolean(),
 /** The OpenShell sandbox gateway (packages/runtime). */
 sandboxGateway:z.boolean(),
 /** How the agent's exec is confined in workspace scope (native-agent-tools.ts detectExecIsolation). */
 execIsolation:z.enum(['sandbox-exec','landlock']),
 /** Where secrets of external tools are kept (secret-ref.ts). */
 keychain:z.enum(['macos-keychain','secret-service']),
 /** How AgentOS is updated. */
 selfUpgrade:UpdateMethod,
 /** Stable release tags of the git origin applied automatically (upgrade-releases.ts); image editions update with the image. */
 releaseWatcher:z.boolean(),
 /** /usr is read-only: the install cannot be rewritten in place. */
 readOnlySystem:z.boolean(),
 /** What shows the AgentOS desktop: the Mac app, any desktop/browser (or none: headless), or the image's kiosk session. */
 desktopShell:z.enum(['macos-app','any','kiosk']),
 /** The browser engine the agent drives by default. */
 browser:z.enum(['google-chrome','chrome-or-chromium','chromium']),
 /** The system voice for spoken answers (native-voice.ts). */
 voice:z.enum(['macos-say','espeak-ng-or-piper']),
 /** PDF pages and text (native-pdf.ts). */
 pdf:z.enum(['pdfkit','poppler']),
 /** Docker: optional for computers and images, or part of the image. */
 docker:z.enum(['optional','builtin']),
}).strict();
export type EditionCapabilities=z.infer<typeof EditionCapabilities>;

export interface EditionProfile {
 edition:Edition;
 /** Korean display name. */
 name:string;
 /** One line: who it is for. */
 summary:string;
 /** How to update, in one line for the owner. */
 updateHint:string;
 capabilities:EditionCapabilities;
}

export const editionProfiles:Record<Edition,EditionProfile>={
 macos:{edition:'macos',name:'macOS 네이티브',summary:'Apple Silicon Mac에 설치하는 AgentOS (지금의 주력)',
  updateHint:'소스 자체 업그레이드: 에이전트의 agentos_upgrade 제안을 승인하거나 릴리스 태그 자동 적용',
  capabilities:{launchAgent:true,systemdUser:false,systemdSystem:false,vzComputers:true,dockerComputers:true,linuxVmHost:true,sandboxGateway:true,
   execIsolation:'sandbox-exec',keychain:'macos-keychain',selfUpgrade:'source',releaseWatcher:true,readOnlySystem:false,desktopShell:'macos-app',
   browser:'google-chrome',voice:'macos-say',pdf:'pdfkit',docker:'optional'}},
 linux:{edition:'linux',name:'Linux 네이티브',summary:'이미 쓰는 Linux 배포판(Fedora/Ubuntu/Debian 등, x86_64·arm64)에 설치하는 AgentOS',
  updateHint:'소스 자체 업그레이드: 에이전트의 agentos_upgrade 제안을 승인하거나 릴리스 태그 자동 적용',
  capabilities:{launchAgent:false,systemdUser:true,systemdSystem:false,vzComputers:false,dockerComputers:true,linuxVmHost:false,sandboxGateway:false,
   execIsolation:'landlock',keychain:'secret-service',selfUpgrade:'source',releaseWatcher:true,readOnlySystem:false,desktopShell:'any',
   browser:'chrome-or-chromium',voice:'espeak-ng-or-piper',pdf:'poppler',docker:'optional'}},
 os:{edition:'os',name:'AgentOS OS',summary:'Fedora bootc 기반의 에이전트 전용 OS 이미지',
  updateHint:'이미지 업데이트: sudo bootc upgrade (다음 부팅에 적용, 문제가 있으면 sudo bootc rollback)',
  capabilities:{launchAgent:false,systemdUser:false,systemdSystem:true,vzComputers:false,dockerComputers:true,linuxVmHost:false,sandboxGateway:false,
   execIsolation:'landlock',keychain:'secret-service',selfUpgrade:'image',releaseWatcher:false,readOnlySystem:true,desktopShell:'kiosk',
   browser:'chromium',voice:'espeak-ng-or-piper',pdf:'poppler',docker:'builtin'}},
};
export const editionName=(edition:Edition)=>editionProfiles[edition].name;
export const capabilitiesOf=(edition:Edition)=>editionProfiles[edition].capabilities;

/** What this AgentOS is running as (apps/control/src/edition.ts editionInfo). */
export const EditionInfo=z.object({
 edition:Edition,
 name:z.string(),
 /** Where the answer came from: the AGENTOS_EDITION override, the platform (darwin), the image marker file, or the Linux default. */
 source:z.enum(['env','platform','marker','default']),
 platform:z.string(),
 arch:z.string(),
 /** /run/ostree-booted exists: booted from an ostree/bootc deployment (reported only, never decides the edition). */
 bootc:z.boolean(),
 /** /etc/os-release PRETTY_NAME, NAME, VERSION_ID and VARIANT_ID (null on macOS or when absent). */
 osName:z.string().nullable(),
 osVersion:z.string().nullable(),
 osPrettyName:z.string().nullable(),
 variantId:z.string().nullable(),
 /** OS edition: /usr/lib/agentos/image-version, when the image has it. */
 imageVersion:z.string().nullable(),
 updateMethod:UpdateMethod,
 /** source checkout, npm package or the Docker image (older reports without it were source installs). */
 installMethod:InstallMethod.default('source'),
}).strict();
export type EditionInfo=z.infer<typeof EditionInfo>;

/**
 * One line naming the edition and its base, e.g. "macOS 네이티브 (arm64)", "Linux 네이티브 (Ubuntu 24.04 LTS, x64)",
 * "AgentOS OS (Fedora bootc 45, 이미지 2026.12.1)".
 */
export function editionLabel(info:Pick<EditionInfo,'edition'|'name'|'arch'|'bootc'|'osName'|'osVersion'|'osPrettyName'|'imageVersion'>):string{
 const parts:string[]=[];
 if(info.edition==='os'){
  const base=(info.osName&&!/agentos/i.test(info.osName)?info.osName.replace(/\s+Linux$/i,''):'Fedora')+(info.bootc?' bootc':'');
  parts.push(info.osVersion?base+' '+info.osVersion:base);
  if(info.imageVersion)parts.push('이미지 '+info.imageVersion);
 }else{
  if(info.edition==='linux'&&info.osPrettyName)parts.push(info.osPrettyName+(info.bootc?' (bootc)':''));
  parts.push(info.arch);
 }
 return info.name+' ('+parts.join(', ')+')';
}

/** Read-only summary of `bootc status --format json` (apps/control/src/edition.ts bootcStatus). */
export const BootcImageState=z.object({image:z.string().nullable(),version:z.string().nullable(),timestamp:z.string().nullable(),digest:z.string().nullable()}).strict();
export type BootcImageState=z.infer<typeof BootcImageState>;
export const BootcStatus=z.object({
 /** bootc answered with a status. */
 available:z.boolean(),
 booted:BootcImageState.nullable(),
 staged:BootcImageState.nullable(),
 rollback:BootcImageState.nullable(),
 /** Why there is no status (not installed, needs root, failed), null when available. */
 error:z.string().nullable(),
}).strict();
export type BootcStatus=z.infer<typeof BootcStatus>;
