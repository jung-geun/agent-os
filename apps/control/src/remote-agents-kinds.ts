import {redactSecretPatterns} from './secret-patterns.ts';
import {z} from 'zod';

/*
 * What AgentOS runs on a remote server for each kind of remote agent (OpenClaw, Hermes Agent, AgentOS), as fixed shell scripts.
 * Every script is built here from constants and validated values only: model or user text never becomes part of a script
 * (messages go through stdin, session ids and line counts are positional arguments after strict validation).
 * Nothing here opens a port: every command runs over the SSH exec channel (no -L/-R/-D forwarding) and talks to the agent's own
 * CLI on that server, which reaches its local gateway over loopback.
 *
 * Sources (checked 2026-12-13):
 *  OpenClaw  https://docs.openclaw.ai/install · /install/installer (install.sh --no-prompt --no-onboard) · /cli/agent (agent --message-file - --json
 *            --session-id, --local when no Gateway) · /cli/gateway (+ /cli/gateway/query, /service: gateway status --json, install/start/stop/restart)
 *            · /cli/logs (logs --limit N --plain) · /cli/update (update --yes) · /install/uninstall (uninstall --service|--all --yes --non-interactive, npm rm -g openclaw)
 *  Hermes    https://github.com/NousResearch/hermes-agent (README: install.sh) · https://hermesagent.com/docs/getting-started/installation (--non-interactive)
 *            · https://hermesagent.com/docs/reference/cli-commands (chat --oneshot --query-file - --format stream-json --resume, gateway install/start/
 *            stop/restart --yes/status, logs [name] -n N, update, uninstall [--full] --yes, --version)
 *  AgentOS   scripts/install-linux.sh, scripts/linux-remote-test.sh (private Node tarball, source sync), scripts/agentos.ts (chat --json --session|--new,
 *            status --json, logs NAME --lines N, up/down/restart, version), scripts/agent-os.ts (install-cli, uninstall-service)
 */

export const RemoteAgentKind=z.enum(['openclaw','hermes','agentos']);
export type RemoteAgentKind=z.infer<typeof RemoteAgentKind>;
export const remoteAgentKinds=RemoteAgentKind.options;
export const kindLabels:Record<RemoteAgentKind,string>={openclaw:'OpenClaw',hermes:'Hermes Agent',agentos:'AgentOS'};
export const kindDocs:Record<RemoteAgentKind,string[]>={
 openclaw:['https://docs.openclaw.ai/install','https://docs.openclaw.ai/install/installer','https://docs.openclaw.ai/cli/agent','https://docs.openclaw.ai/cli/gateway','https://docs.openclaw.ai/install/uninstall'],
 hermes:['https://github.com/NousResearch/hermes-agent','https://hermesagent.com/docs/getting-started/installation','https://hermesagent.com/docs/reference/cli-commands'],
 agentos:['scripts/install-linux.sh','scripts/linux-remote-test.sh','scripts/agentos.ts'],
};

/**
 * How AgentOS itself is installed on a remote server: the ONE place to change when the npm package ships.
 *  - 'source-tar' (now): this Control's own source tree (node_modules/.git/build output excluded) is streamed over the SSH channel's stdin into
 *    sourceDir, then scripts/install-linux.sh runs there (Node 24 comes from the official checksum-verified tarball when missing).
 *    The GitHub repository is private, so the remote server cannot clone it itself.
 *  - 'npm' (later): set npmPackage and switch method; agentosSteps() then runs `npx -y <package> install --home …` instead of the sync + build.
 */
export const AGENTOS_REMOTE_INSTALL={
 method:'source-tar' as 'source-tar'|'npm',
 npmPackage:null as string|null,
 /** Remote paths ($HOME is the remote user's home; expanded by the remote shell). */
 sourceDir:'$HOME/agentos-src',
 home:'${AGENT_OS_HOME:-${XDG_DATA_HOME:-$HOME/.local/share}/agentos}',
 vault:'$HOME/agentos-vault',
 nodeVersion:'24.22.1',
 /** Excluded from the streamed tree (bsdtar/GNU tar --exclude patterns). */
 excludes:['node_modules','.git','.build','target','./apps/*/dist','.web-builds','.agentos-worktrees','.probe-tmp-*','.agentos-candidate.json','.DS_Store','*.orig'],
};

/** Shared prelude: PATH entries the official installers use (non-interactive SSH shells do not read the login profile), helpers, fixed homes. */
export const PRELUDE=[
 'export PATH="$HOME/.local/bin:$HOME/.npm-global/bin:$HOME/.openclaw/bin:$HOME/.hermes/bin:$HOME/.bun/bin:/usr/local/bin:$PATH"',
 'for d in "$HOME"/.local/share/agentos-node/v*/bin "$HOME"/.nvm/versions/node/*/bin "$HOME"/.openclaw/tools/cli-node/*/bin; do [ -d "$d" ] && PATH="$d:$PATH"; done',
 'export PATH NO_COLOR=1 TERM=dumb',
 'AOS_HOME="'+AGENTOS_REMOTE_INSTALL.home+'"; AOS_SRC="'+AGENTOS_REMOTE_INSTALL.sourceDir+'"; AOS_VAULT="'+AGENTOS_REMOTE_INSTALL.vault+'"',
 'OC_DIR="${OPENCLAW_HOME:-$HOME}/.openclaw"; HM_DIR="${HERMES_HOME:-$HOME/.hermes}"',
 'aos() { if command -v agentos >/dev/null 2>&1; then agentos --home "$AOS_HOME" "$@"; elif [ -x "$AOS_SRC/scripts/bin/agentos" ]; then "$AOS_SRC/scripts/bin/agentos" --home "$AOS_HOME" "$@"; else echo "agentos: 설치되어 있지 않습니다" >&2; return 127; fi; }',
 'aos_node() { (cd "$AOS_SRC" && node --import "$AOS_SRC/node_modules/tsx/dist/loader.mjs" "$AOS_SRC/scripts/agent-os.ts" "$@"); }',
 'tmo() { s=$1; shift; if command -v timeout >/dev/null 2>&1; then timeout "$s" "$@"; else "$@"; fi; }',
].join('\n');

export type ServiceState='active'|'inactive'|'failed'|'activating'|'absent'|'unknown';
export interface DetectedAgent {kind:RemoteAgentKind;installed:boolean;version:string|null;bin:string|null;service:ServiceState;serviceUnit:string|null;config:string|null;home:string|null;port:number|null;portNote:string|null}
export interface HostDetection {checkedAt:string;ok:boolean;error:string|null;os:string|null;arch:string|null;user:string|null;systemd:boolean|null;agents:Record<RemoteAgentKind,DetectedAgent>}

/** Read-only probe: versions, service state, config locations, ports. Never starts, writes or prints a secret (only port numbers from env files). */
export const DETECT_SCRIPT=PRELUDE+'\n'+[
 'P() { printf \'%s=%s\\n\' "$1" "$2"; }',
 'P detect 1; P os "$(uname -s)"; P arch "$(uname -m)"; P user "$(id -un)"',
 'SD=0; if command -v systemctl >/dev/null 2>&1 && systemctl --user show-environment >/dev/null 2>&1; then SD=1; fi; P systemd $SD',
 'unit() { if [ $SD = 0 ]; then echo unknown; return; fi; if ! systemctl --user cat "$1" >/dev/null 2>&1; then echo absent; return; fi; s=$(systemctl --user is-active "$1" 2>/dev/null); case "$s" in active|inactive|failed|activating) echo "$s" ;; *) echo inactive ;; esac; }',
 'ver() { tmo 20 "$@" </dev/null 2>/dev/null | head -n 1; }',
 // OpenClaw
 'if b=$(command -v openclaw 2>/dev/null); then P openclaw.bin "$b"; P openclaw.version "$(ver openclaw --version)"; fi',
 'if [ -f "$OC_DIR/openclaw.json" ]; then P openclaw.config "$OC_DIR/openclaw.json"; p=$(sed -n \'s/.*"\\{0,1\\}port"\\{0,1\\}[[:space:]]*:[[:space:]]*\\([0-9][0-9]*\\).*/\\1/p\' "$OC_DIR/openclaw.json" 2>/dev/null | head -n 1); P openclaw.port "${p:-18789}"; fi',
 'P openclaw.unit openclaw-gateway.service; P openclaw.service "$(unit openclaw-gateway.service)"',
 // Hermes
 'if b=$(command -v hermes 2>/dev/null); then P hermes.bin "$b"; P hermes.version "$(ver hermes --version)"; fi',
 'if [ -d "$HM_DIR" ]; then P hermes.home "$HM_DIR"; [ -f "$HM_DIR/config.yaml" ] && P hermes.config "$HM_DIR/config.yaml"; p=$(grep \'^API_SERVER_PORT=\' "$HM_DIR/.env" 2>/dev/null | head -n 1 | cut -d= -f2 | tr -dc \'0-9\'); [ -n "$p" ] && P hermes.port "$p"; fi',
 'hu=""; if [ $SD = 1 ]; then hu=$(systemctl --user list-unit-files "hermes-gateway*" --no-legend 2>/dev/null | awk \'{print $1}\' | head -n 1); fi; P hermes.unit "${hu:-hermes-gateway.service}"; P hermes.service "$(unit "${hu:-hermes-gateway.service}")"',
 // AgentOS
 'ab=$(command -v agentos 2>/dev/null || true); [ -z "$ab" ] && [ -x "$AOS_SRC/scripts/bin/agentos" ] && ab="$AOS_SRC/scripts/bin/agentos"',
 'if [ -n "$ab" ]; then P agentos.bin "$ab"; P agentos.version "$(ver "$ab" --home "$AOS_HOME" version)"; fi',
 'if [ -d "$AOS_HOME" ]; then P agentos.home "$AOS_HOME"; if [ -f "$AOS_HOME/private/config.json" ]; then P agentos.config "$AOS_HOME/private/config.json"; p=$(sed -n \'s/.*"controlPort"[[:space:]]*:[[:space:]]*\\([0-9][0-9]*\\).*/\\1/p\' "$AOS_HOME/private/config.json" 2>/dev/null | head -n 1); [ -n "$p" ] && P agentos.port "$p"; fi; fi',
 'P agentos.unit agentos.service; P agentos.service "$(unit agentos.service)"',
 'P done 1',
].join('\n');

const clean=(value:string,max=300)=>value.replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g,'').trim().slice(0,max);
const versionOf=(line:string|undefined)=>{if(!line)return null;const match=/\d+\.\d+(?:\.\d+)?(?:[-+.][0-9A-Za-z.-]+)?/.exec(line);return match?match[0].slice(0,60):clean(line,60)||null;};
const serviceStates=new Set<ServiceState>(['active','inactive','failed','activating','absent','unknown']);

export function emptyAgent(kind:RemoteAgentKind):DetectedAgent{return {kind,installed:false,version:null,bin:null,service:'unknown',serviceUnit:null,config:null,home:null,port:null,portNote:null};}
/** Parses the key=value lines of DETECT_SCRIPT. Unknown keys and anything after the first 400 lines are ignored. */
export function parseDetection(output:string,checkedAt=new Date().toISOString()):HostDetection{
 const values=new Map<string,string>();
 for(const line of output.split(/\r?\n/).slice(0,400)){const index=line.indexOf('=');if(index<1)continue;const key=line.slice(0,index).trim();if(/^[a-z][a-z0-9.]{0,40}$/.test(key)&&!values.has(key))values.set(key,clean(line.slice(index+1)));}
 const get=(key:string)=>values.get(key)||null;
 if(get('detect')!=='1')return {checkedAt,ok:false,error:'감지 스크립트의 응답을 읽지 못했습니다',os:null,arch:null,user:null,systemd:null,agents:{openclaw:emptyAgent('openclaw'),hermes:emptyAgent('hermes'),agentos:emptyAgent('agentos')}};
 const agent=(kind:RemoteAgentKind):DetectedAgent=>{
  const bin=get(kind+'.bin'),service=(get(kind+'.service')??'unknown') as ServiceState,port=Number(get(kind+'.port'));
  return {kind,installed:Boolean(bin),version:bin?versionOf(get(kind+'.version')??undefined):null,bin,service:serviceStates.has(service)?service:'unknown',serviceUnit:get(kind+'.unit'),
   config:get(kind+'.config'),home:get(kind+'.home'),port:Number.isInteger(port)&&port>0&&port<65536?port:null,
   portNote:kind==='openclaw'?'Gateway (루프백 전용, SSH로만 접근)':kind==='hermes'?'API 서버 (.env의 API_SERVER_PORT)':'Control (루프백 전용, SSH로만 접근)'};
 };
 return {checkedAt,ok:get('done')==='1',error:get('done')==='1'?null:'감지가 끝까지 실행되지 않았습니다 (출력이 잘렸거나 셸 오류)',os:get('os'),arch:get('arch'),user:get('user'),systemd:get('systemd')===null?null:get('systemd')==='1',agents:{openclaw:agent('openclaw'),hermes:agent('hermes'),agentos:agent('agentos')}};
}

export const PlanAction=z.enum(['install','update','uninstall']);
export type PlanAction=z.infer<typeof PlanAction>;
export const PlanOptions=z.object({service:z.boolean().optional(),purge:z.boolean().default(false)}).strict();
export type PlanOptions=z.infer<typeof PlanOptions>;
export interface ScriptStep {id:string;label:string;shell:'sh'|'bash';script:string;timeoutMs:number;/** stdin of the step: this Control's source tree as a gzip tar (AgentOS source install). */stdin?:'source-tar';note?:string}
/** Default of the "register the background service" option per kind (OpenClaw needs onboarding first, see the step note). */
export const serviceDefault:Record<RemoteAgentKind,boolean>={openclaw:false,hermes:true,agentos:true};

const MIN=60_000;
const step=(id:string,label:string,script:string,options:{shell?:'sh'|'bash';timeoutMs?:number;stdin?:'source-tar';note?:string}={}):ScriptStep=>({id,label,shell:options.shell??'sh',script:(options.shell==='bash'?'set -euo pipefail':'set -eu')+'\n'+script,timeoutMs:options.timeoutMs??5*MIN,...options.stdin?{stdin:options.stdin}:{},...options.note?{note:options.note}:{}});
/*
 * Missing commands are installed with the distribution's package manager when the SSH user has password-less sudo (cloud images:
 * a fresh Ubuntu has no make/cc). Without it the step stops with the exact install command. Command → package: cc is gcc (apt:
 * build-essential), xz is xz-utils on apt. The owner sees this script before approving.
 */
const preflight=(needs:string[],extra='')=>step('preflight','사전 점검 (OS·사용자·필수 명령·디스크, 없으면 sudo로 패키지 설치)',[
 'echo "os=$(uname -s) arch=$(uname -m) user=$(id -un) uid=$(id -u)"',
 'df -Pm "$HOME" 2>/dev/null | awk \'NR==2 {print "disk_free_mb=" $4}\' || true',
 'need() { missing=""; for c in '+needs.join(' ')+'; do command -v "$c" >/dev/null 2>&1 || missing="$missing $c"; done; }',
 'need',
 'if [ -n "$missing" ] && command -v sudo >/dev/null 2>&1 && sudo -n true 2>/dev/null; then',
 '  if command -v apt-get >/dev/null 2>&1; then',
 '    pkgs=""; for c in $missing; do case "$c" in cc|make) pkgs="$pkgs build-essential" ;; xz) pkgs="$pkgs xz-utils" ;; *) pkgs="$pkgs $c" ;; esac; done',
 '    echo "필수 명령이 없어 설치합니다 (apt-get):$pkgs"',
 '    sudo -n env DEBIAN_FRONTEND=noninteractive apt-get -o DPkg::Lock::Timeout=900 update -qq && sudo -n env DEBIAN_FRONTEND=noninteractive apt-get -o DPkg::Lock::Timeout=900 install -y -qq $pkgs',
 '  elif command -v dnf >/dev/null 2>&1; then',
 '    pkgs=""; for c in $missing; do case "$c" in cc) pkgs="$pkgs gcc" ;; *) pkgs="$pkgs $c" ;; esac; done',
 '    echo "필수 명령이 없어 설치합니다 (dnf):$pkgs"',
 '    sudo -n dnf install -y -q $pkgs',
 '  fi',
 '  need',
 'fi',
 'if [ -n "$missing" ]; then echo "필수 명령이 없습니다:$missing"; echo "Debian/Ubuntu: sudo apt-get install -y$missing  ·  Fedora: sudo dnf install -y$missing (cc는 Ubuntu에서 build-essential, Fedora에서 gcc)"; exit 3; fi',
 extra,
].filter(Boolean).join('\n'),{timeoutMs:10*MIN});
const purgeGuard=(paths:string)=>'for p in '+paths+'; do case "$p" in ""|/|"$HOME"|"$HOME/") echo "안전하지 않은 경로라 지우지 않습니다: $p"; exit 4 ;; esac; done';

function openclawSteps(action:PlanAction,options:Required<PlanOptions>):ScriptStep[]{
 if(action==='install')return [
  preflight(['curl','bash']),
  step('install','공식 설치 스크립트 (openclaw.ai/install.sh, 프롬프트·온보딩 없이)','curl -fsSL --proto \'=https\' --tlsv1.2 https://openclaw.ai/install.sh | OPENCLAW_NO_PROMPT=1 OPENCLAW_NO_ONBOARD=1 bash -s -- --no-prompt --no-onboard',{shell:'bash',timeoutMs:20*MIN}),
  step('verify','설치 확인 (openclaw --version)','openclaw --version'),
  ...options.service?[step('service','Gateway 서비스 등록 (openclaw gateway install)','openclaw gateway install\nopenclaw gateway status || true',{timeoutMs:3*MIN,note:'모델 인증·Gateway 토큰은 온보딩(openclaw onboard)이 만듭니다. 온보딩 전이면 이 단계가 실패할 수 있습니다.'})]:[],
 ];
 if(action==='update')return [
  step('before','현재 버전','openclaw --version'),
  step('update','공식 업데이트 (openclaw update --yes)','openclaw update --yes',{timeoutMs:20*MIN}),
  step('verify','업데이트 후 버전','openclaw --version\nopenclaw gateway status || true'),
 ];
 return [
  step('service','서비스 정지·제거 (openclaw uninstall '+(options.purge?'--all':'--service')+')',options.purge?'openclaw uninstall --all --yes --non-interactive':'openclaw uninstall --service --yes --non-interactive',{timeoutMs:3*MIN,note:options.purge?'--all: 서비스·상태(~/.openclaw)·워크스페이스·앱까지 지웁니다.':'상태 폴더(~/.openclaw)는 남깁니다.'}),
  step('package','패키지 제거 (npm rm -g openclaw)','if command -v npm >/dev/null 2>&1 && npm ls -g openclaw >/dev/null 2>&1; then npm rm -g openclaw; else echo "npm 전역 설치가 아닙니다. 설치 방식에 맞게 제거하세요: https://docs.openclaw.ai/install/uninstall"; fi',{timeoutMs:5*MIN}),
  step('verify','제거 확인','if command -v openclaw >/dev/null 2>&1; then echo "openclaw 명령이 아직 있습니다: $(command -v openclaw)"; exit 5; fi\necho removed'),
 ];
}
function hermesSteps(action:PlanAction,options:Required<PlanOptions>):ScriptStep[]{
 if(action==='install')return [
  preflight(['curl','bash']),
  step('install','공식 설치 스크립트 (hermesagent.com/install.sh --non-interactive)','curl -fsSL https://hermesagent.com/install.sh | bash -s -- --non-interactive',{shell:'bash',timeoutMs:30*MIN}),
  step('verify','설치 확인 (hermes --version)','hermes --version'),
  ...options.service?[step('service','Gateway 서비스 등록 (hermes gateway install)','hermes gateway install\nhermes gateway status || true',{timeoutMs:3*MIN,note:'모델·제공자 설정은 서버에서 hermes model 또는 hermes setup으로 합니다.'})]:[],
 ];
 if(action==='update')return [
  step('before','현재 버전','hermes --version'),
  step('update','공식 업데이트 (hermes update)','hermes update',{timeoutMs:20*MIN}),
  step('verify','업데이트 후 버전','hermes --version\nhermes gateway status || true'),
 ];
 return [
  step('service','Gateway 정지·서비스 제거','hermes gateway stop --yes || true\nhermes gateway uninstall || true',{timeoutMs:3*MIN}),
  step('package','Hermes 제거 (hermes uninstall'+(options.purge?' --full':'')+' --yes)',options.purge?'hermes uninstall --full --yes':'hermes uninstall --yes',{timeoutMs:5*MIN,note:options.purge?'--full: 데이터(~/.hermes)까지 지웁니다.':'데이터 폴더(~/.hermes)는 남깁니다.'}),
  step('verify','제거 확인','if command -v hermes >/dev/null 2>&1; then echo "hermes 명령이 아직 있습니다: $(command -v hermes)"; exit 5; fi\necho removed'),
 ];
}
const NODE_STEP=step('node','Node '+AGENTOS_REMOTE_INSTALL.nodeVersion+'+ 확인 (없으면 공식 tarball, 체크섬 확인)',[
 'V='+AGENTOS_REMOTE_INSTALL.nodeVersion,
 'if command -v node >/dev/null 2>&1; then cur=$(node -p process.versions.node); case "$cur" in 24.*) mi=$(echo "$cur" | cut -d. -f2); pa=$(echo "$cur" | cut -d. -f3); if [ "$mi" -gt 22 ] || { [ "$mi" -eq 22 ] && [ "$pa" -ge 1 ]; }; then echo "node $cur"; exit 0; fi ;; esac; fi',
 'case "$(uname -m)" in aarch64) na=arm64 ;; x86_64) na=x64 ;; *) echo "지원하지 않는 아키텍처"; exit 1 ;; esac',
 'dir="$HOME/.local/share/agentos-node/v$V"; base=https://nodejs.org/dist/v$V; f=node-v$V-linux-$na.tar.xz; tmp=$(mktemp -d)',
 'curl -fsSL "$base/SHASUMS256.txt" -o "$tmp/SHASUMS256.txt"; curl -fsSL "$base/$f" -o "$tmp/$f"',
 '(cd "$tmp" && grep " $f\\$" SHASUMS256.txt | sha256sum -c -)',
 'mkdir -p "$dir"; tar -xJf "$tmp/$f" -C "$dir" --strip-components=1; rm -rf "$tmp"; "$dir/bin/node" --version',
].join('\n'),{shell:'bash',timeoutMs:10*MIN});
/*
 * Rust 1.78+ for the host bridge: Control does not start without it (scripts/services.ts), and install-linux.sh stops when it cannot
 * build it. A fresh Ubuntu 24.04 cloud image has no cargo at all and its plain apt `cargo` is 1.75 (cannot read the format-4
 * Cargo.lock) — the 2026-12-13 remote install ended with a service that was "active" but never started Control. Order: an existing
 * cargo 1.78+ (rustup's ~/.cargo/bin, /usr/bin/cargo, Ubuntu's versioned /usr/bin/cargo-1.NN, the same choice as
 * scripts/build-cargo.ts); with password-less sudo the newest versioned apt package cargo-1.NN (≥ 1.78) or dnf's cargo; otherwise
 * rustup's official installer into ~/.cargo (no root needed, minimal profile, the PATH is not edited).
 */
export const RUST_PREFLIGHT=[
 'cargo_ok() { for c in "$HOME/.cargo/bin/cargo" /usr/bin/cargo /usr/bin/cargo-1.*; do [ -x "$c" ] || continue; m=$("$c" --version 2>/dev/null | sed -n \'s/^cargo 1\\.\\([0-9]*\\)\\..*/\\1/p\'); if [ -n "$m" ] && [ "$m" -ge 78 ]; then echo "cargo: $c ($("$c" --version 2>/dev/null))"; return 0; fi; done; return 1; }',
 'if ! cargo_ok; then',
 '  echo "Rust(cargo 1.78+)가 없습니다: 호스트 브리지 빌드에 필요합니다 (없으면 Control이 시작되지 않음)"',
 '  if command -v sudo >/dev/null 2>&1 && sudo -n true 2>/dev/null && command -v apt-get >/dev/null 2>&1; then',
 '    newest() { apt-cache search --names-only \'^cargo-1\\.[0-9]+$\' 2>/dev/null | awk \'{print $1}\' | awk -F. \'$2 >= 78\' | sort -t. -k2 -n | tail -n 1; }',
 '    pkg=$(newest); if [ -z "$pkg" ]; then sudo -n env DEBIAN_FRONTEND=noninteractive apt-get -o DPkg::Lock::Timeout=900 update -qq || true; pkg=$(newest); fi',
 '    if [ -n "$pkg" ]; then echo "설치합니다 (apt-get): $pkg"; sudo -n env DEBIAN_FRONTEND=noninteractive apt-get -o DPkg::Lock::Timeout=900 install -y -qq "$pkg" || true; fi',
 '  elif command -v sudo >/dev/null 2>&1 && sudo -n true 2>/dev/null && command -v dnf >/dev/null 2>&1; then',
 '    echo "설치합니다 (dnf): cargo"; sudo -n dnf install -y -q cargo || true',
 '  fi',
 '  if ! cargo_ok >/dev/null; then',
 '    echo "rustup 공식 설치 스크립트로 ~/.cargo에 설치합니다 (https://rustup.rs, --profile minimal)"',
 '    curl --proto \'=https\' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y --profile minimal --no-modify-path',
 '  fi',
 '  cargo_ok || { echo "Rust 1.78+를 설치하지 못했습니다. 서버에서 설치한 뒤 다시 시도하세요: https://rustup.rs (Ubuntu: sudo apt-get install cargo-1.85)"; exit 3; }',
 'fi',
].join('\n');
const agentosPreflight=preflight(['curl','tar','xz','git','python3','make','cc','bash'],[
 'if [ "$(uname -s)" != Linux ]; then echo "원격 AgentOS 설치는 Linux만 지원합니다"; exit 3; fi',
 'if [ "$(id -u)" = 0 ]; then echo "root로는 설치하지 않습니다 (AgentOS는 사용자별 설치). 일반 계정으로 SSH 서버를 등록하세요"; exit 3; fi',
 'case "$(uname -m)" in x86_64|aarch64) ;; *) echo "지원하지 않는 아키텍처: $(uname -m)"; exit 3 ;; esac',
 RUST_PREFLIGHT,
].join('\n'));
/*
 * Restart of the AgentOS supervisor after the sources were replaced. `agentos restart` (down + up) leaves a supervisor that systemd
 * runs untouched (down only stops a standalone one), so after an update the old code kept running (2026-12-13: no private/supervisor.log).
 * With the systemd user unit: down (Control stops, supervision pauses; refuses while work runs) → systemctl restart → `agentos up`,
 * which clears the pause and waits for Control's /health/ready. Without it: `agentos restart` (a standalone supervisor is replaced).
 */
export const AGENTOS_RESTART_SCRIPT=[
 'if command -v systemctl >/dev/null 2>&1 && systemctl --user cat agentos.service >/dev/null 2>&1; then',
 '  echo "systemd 유닛 agentos.service: 정지 → 재시작 → 준비 확인"',
 '  aos down',
 '  systemctl --user restart agentos.service',
 '  aos up',
 'else',
 '  aos restart',
 'fi',
].join('\n');
function agentosSteps(action:PlanAction,options:Required<PlanOptions>,sourceRoot:string):ScriptStep[]{
 const npm=AGENTOS_REMOTE_INSTALL.method==='npm'&&AGENTOS_REMOTE_INSTALL.npmPackage;
 const sync=step('source','소스 전송 (이 AgentOS의 '+sourceRoot+' → '+AGENTOS_REMOTE_INSTALL.sourceDir+', node_modules·.git 제외, SSH 표준입력)','mkdir -p "$AOS_SRC"\ntar -xzf - -C "$AOS_SRC" --no-same-owner\necho "extracted into $AOS_SRC"',{stdin:'source-tar',timeoutMs:10*MIN});
 const build=(service:boolean)=>step('install','설치·빌드 (scripts/install-linux.sh'+(service?'':' --no-service')+')','cd "$AOS_SRC"\nscripts/install-linux.sh --home "$AOS_HOME" --vault "$AOS_VAULT"'+(service?'':' --no-service'),{shell:'bash',timeoutMs:40*MIN});
 const npmInstall=npm?step('install','npm 패키지 설치 (npx -y '+npm+' install)','npx -y '+npm+' install --home "$AOS_HOME"',{shell:'bash',timeoutMs:30*MIN}):undefined;
 if(action==='install')return [
  agentosPreflight,NODE_STEP,
  ...npmInstall?[npmInstall]:[sync,build(options.service),step('cli','터미널 도구 연결 (agent-os install-cli → ~/.local/bin/agentos)','aos_node install-cli',{timeoutMs:2*MIN})],
  // `aos up` also when systemd runs the supervisor: it waits for Control's readiness (and names the supervisor's last error on timeout)
  // instead of printing a status taken before Control answers.
  step('up','시작·준비 확인 (이미 실행 중이면 systemctl --user restart)',AGENTOS_RESTART_SCRIPT+'\naos status',{timeoutMs:8*MIN}),
 ];
 if(action==='update')return [
  agentosPreflight,NODE_STEP,
  ...npmInstall?[npmInstall]:[sync,build(options.service)],
  step('restart','다시 시작 (systemctl --user restart agentos.service, /health/ready 대기)',AGENTOS_RESTART_SCRIPT,{timeoutMs:8*MIN}),
  step('verify','상태 확인 (agentos status)','aos --version\naos status',{timeoutMs:2*MIN}),
 ];
 return [
  step('stop','정지 (agentos down)','aos down || true',{timeoutMs:3*MIN}),
  step('service','서비스·터미널 도구 해제 (agent-os uninstall-service, uninstall-cli)','if [ -d "$AOS_SRC/node_modules" ]; then aos_node uninstall-service || true; aos_node uninstall-cli || true; else echo "소스 폴더가 없어 건너뜁니다"; fi',{timeoutMs:2*MIN}),
  step('package','프로그램 폴더 제거 ('+AGENTOS_REMOTE_INSTALL.sourceDir+')',purgeGuard('"$AOS_SRC"')+'\ncase "$AOS_SRC" in */agentos-src) rm -rf "$AOS_SRC" ;; *) echo "예상한 경로가 아니라 지우지 않습니다: $AOS_SRC"; exit 4 ;; esac\necho removed',{timeoutMs:3*MIN}),
  ...options.purge?[step('purge','데이터 삭제 (AgentOS 홈과 볼트)',purgeGuard('"$AOS_HOME" "$AOS_VAULT"')+'\nrm -rf "$AOS_HOME" "$AOS_VAULT"\necho purged',{timeoutMs:3*MIN,note:'대화·설정·볼트가 영구 삭제됩니다.'})]:[],
 ];
}
/** The ordered steps of one install/update/uninstall plan. */
export function planSteps(kind:RemoteAgentKind,action:PlanAction,input:PlanOptions,sourceRoot:string):ScriptStep[]{
 const options={service:input.service??serviceDefault[kind],purge:action==='uninstall'&&input.purge};
 return kind==='openclaw'?openclawSteps(action,options):kind==='hermes'?hermesSteps(action,options):agentosSteps(action,options,sourceRoot);
}

export const ManageAction=z.enum(['start','stop','restart']);
export type ManageAction=z.infer<typeof ManageAction>;
export interface RemoteScript {shell:'sh'|'bash';script:string;args:string[];timeoutMs:number;maxOutput:number}
const script=(body:string,args:string[]=[],timeoutMs=2*MIN,maxOutput=256*1024):RemoteScript=>({shell:'sh',script:PRELUDE+'\n'+body,args,timeoutMs,maxOutput});
/** Full shell text of a plan step (the preview shows exactly this). */
export const stepScript=(item:ScriptStep)=>PRELUDE+'\n'+item.script;

export function manageScript(kind:RemoteAgentKind,action:ManageAction):RemoteScript{
 if(kind==='openclaw')return script('openclaw gateway '+action);
 if(kind==='hermes')return script('hermes gateway '+action+(action==='start'?'':' --yes'));
 return script(action==='start'?'aos up':action==='stop'?'aos down':AGENTOS_RESTART_SCRIPT,[],8*MIN);
}
export function statusScript(kind:RemoteAgentKind):RemoteScript{
 if(kind==='openclaw')return script('openclaw --version || true\nopenclaw gateway status --json');
 if(kind==='hermes')return script('hermes --version || true\nhermes gateway status');
 return script('aos status --json');
}
/**
 * Log names per kind. AgentOS `service` is the systemd user unit's journal (agentos.service): the supervisor's stdout/stderr go there
 * under systemd, so a supervisor that runs but never starts Control (no control.log yet) shows its reason here.
 */
export const logNames:Record<RemoteAgentKind,readonly string[]>={openclaw:['gateway'],hermes:['agent','gateway','errors'],agentos:['control','supervisor','host-bridge','service']};
/** journalctl of the AgentOS user unit; without systemd/journalctl or the unit, a hint (macOS, --no-service, containers). */
export const AGENTOS_SERVICE_LOG=[
 'if ! command -v journalctl >/dev/null 2>&1 || ! command -v systemctl >/dev/null 2>&1; then echo "systemd(journalctl)가 없는 서버입니다. AgentOS 감독 프로세스 로그는 supervisor 로그(agentos logs supervisor)를 보세요."; exit 0; fi',
 'if ! systemctl --user cat agentos.service >/dev/null 2>&1; then echo "systemd 사용자 서비스 agentos.service가 등록되어 있지 않습니다 (--no-service 설치 또는 agentos up으로 시작). supervisor 로그를 보세요."; exit 0; fi',
 'systemctl --user is-active agentos.service 2>/dev/null | sed \'s/^/agentos.service: /\' || true',
 'out=$(journalctl --user -u agentos.service -n "$1" --no-pager 2>&1) || true',
 'case "$out" in ""|*"No entries"*|*"insufficient permissions"*|*"No journal files"*) printf \'%s\\n\' "$out"; echo "--- 저널을 읽지 못했습니다: systemctl --user status ---"; systemctl --user status agentos.service --no-pager -n "$1" 2>&1 || true ;; *) printf \'%s\\n\' "$out" ;; esac',
].join('\n');
export function logsScript(kind:RemoteAgentKind,lines:number,name:string):RemoteScript{
 const count=String(Math.max(1,Math.min(2000,Math.floor(lines))));
 if(!logNames[kind].includes(name))throw new Error('unknown log '+name);
 // Arguments are validated above and passed positionally ($1 lines, $2 log name); never spliced into the script text.
 if(kind==='openclaw')return script('openclaw logs --limit "$1" --plain 2>&1 || { echo "--- Gateway 응답 없음: systemd 저널 ---"; journalctl --user -u openclaw-gateway.service -n "$1" --no-pager 2>&1; }',[count,name]);
 if(kind==='hermes')return script('hermes logs "$2" -n "$1"',[count,name]);
 if(name==='service')return script(AGENTOS_SERVICE_LOG,[count,name]);
 return script('aos logs "$2" --lines "$1"',[count,name]);
}
export function configScript(kind:RemoteAgentKind):RemoteScript{
 const show=(path:string)=>'f='+path+'\nif [ -f "$f" ]; then echo "# $f"; head -c 262144 "$f"; else echo "설정 파일이 없습니다: $f"; fi';
 if(kind==='openclaw')return script(show('"$OC_DIR/openclaw.json"'));
 if(kind==='hermes')return script(show('"$HM_DIR/config.yaml"'));
 return script(show('"$AOS_HOME/private/config.json"'));
}

export const RemoteSessionId=z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/,'세션 ID 형식이 올바르지 않습니다');
/** The command that hands one message (stdin) to the remote agent and prints its answer. session: continue that one; undefined: a new conversation. */
export function sendScript(kind:RemoteAgentKind,session:string|undefined,newSessionId:string,timeoutSeconds:number):RemoteScript{
 const timeoutMs=(timeoutSeconds+60)*1000,max=4*1024*1024;
 if(kind==='openclaw'){
  // OpenClaw creates a resumable session for a new --session-id; the Gateway route needs a running Gateway, otherwise the embedded --local run.
  const sid=RemoteSessionId.parse(session??newSessionId);
  return script('if openclaw gateway status --json --require-rpc </dev/null >/dev/null 2>&1; then exec openclaw agent --session-id "$1" --message-file - --json --timeout "$2"; else echo "agentos-remote: Gateway 응답 없음, --local 실행" >&2; exec openclaw agent --local --session-id "$1" --message-file - --json --timeout "$2"; fi',[sid,String(timeoutSeconds)],timeoutMs,max);
 }
 if(kind==='hermes'){
  const resume=session?RemoteSessionId.parse(session):'';
  return script('if [ -n "$1" ]; then exec hermes chat --oneshot --query-file - --format stream-json --source tool --resume "$1"; else exec hermes chat --oneshot --query-file - --format stream-json --source tool; fi',[resume],timeoutMs,max);
 }
 // AgentOS has no stdin message input: the message is read from stdin by the remote shell and passed as one argv element after "--".
 const sid=session?RemoteSessionId.parse(session):'';
 return script('msg=$(cat); if [ -n "$1" ]; then aos chat --json --session "$1" -- "$msg"; else aos chat --json --new -- "$msg"; fi',[sid],timeoutMs,max);
}

export interface SendOutcome {ok:boolean;text:string;sessionId:string|null;error:string|null;state:string}
const record=(value:unknown):Record<string,unknown>=>value!==null&&typeof value==='object'&&!Array.isArray(value)?value as Record<string,unknown>:{};
const str=(value:unknown)=>typeof value==='string'?value:'';
/** Last JSON object document in mixed output (CLIs keep stdout JSON but stderr is merged into the same stream). */
function lastJson(output:string):Record<string,unknown>|null{
 const trimmed=output.trim();
 for(let start=trimmed.lastIndexOf('\n{');;start=trimmed.lastIndexOf('\n{',start-1)){
  const candidate=start<0?trimmed:trimmed.slice(start+1);
  if(candidate.startsWith('{')){try{const value:unknown=JSON.parse(candidate);if(value&&typeof value==='object'&&!Array.isArray(value))return value as Record<string,unknown>;}catch{/* earlier start */}}
  if(start<0)break;
 }
 const first=trimmed.indexOf('{');if(first>=0){try{const value:unknown=JSON.parse(trimmed.slice(first));return record(value);}catch{/* none */}}
 return null;
}
const payloadText=(value:unknown)=>Array.isArray(value)?value.map(item=>str(record(item).text)).filter(Boolean).join('\n\n'):'';
/** Streaming parser for one send: feed output chunks, read partial text while it runs, then finish with the exit code. */
export function sendParser(kind:RemoteAgentKind,sessionHint:string|null){
 let buffer='',partial='',session=sessionHint,result:Record<string,unknown>|null=null;
 const line=(text:string)=>{
  if(kind!=='hermes')return;
  const trimmed=text.trim();if(!trimmed.startsWith('{'))return;
  try{const event=record(JSON.parse(trimmed));
   if(event.type==='system'&&str(event.session_id))session=str(event.session_id);
   else if(event.type==='text')partial+=str(event.text);
   else if(event.type==='result'){result=event;if(str(event.session_id))session=str(event.session_id);}
  }catch{/* diagnostics */}
 };
 return {
  feed(chunk:string){buffer+=chunk;let index;while((index=buffer.indexOf('\n'))>=0){line(buffer.slice(0,index));buffer=buffer.slice(index+1);}if(kind!=='hermes'&&buffer.length>8*1024*1024)buffer=buffer.slice(-4*1024*1024);},
  partial(){return partial;},
  finish(code:number|null,output:string):SendOutcome{
   if(buffer)line(buffer);buffer='';
   if(kind==='hermes'){
    const final=result as Record<string,unknown>|null;
    if(!final)return {ok:false,text:partial,sessionId:session,error:code===0?'Hermes가 결과(result) 이벤트 없이 끝났습니다':'Hermes 실행이 실패했습니다 (종료 코드 '+String(code)+'): '+tail(output),state:'failed'};
    const exit=Number(final.exit_code??code);
    return {ok:exit===0,text:str(final.text)||partial,sessionId:session,error:exit===0?null:str(final.error)||'Hermes 턴이 실패했습니다 (exit_code '+exit+')',state:exit===0?'succeeded':exit===130?'interrupted':'failed'};
   }
   const json=lastJson(output);
   if(kind==='openclaw'){
    if(!json)return {ok:false,text:'',sessionId:session,error:'OpenClaw 응답(JSON)을 읽지 못했습니다 (종료 코드 '+String(code)+'): '+tail(output),state:'failed'};
    const inner=record(json.result),error=record(json.error);
    const text=payloadText(json.followUpPayloads)||payloadText(inner.payloads)||payloadText(json.payloads)||str(json.final);
    const ok=code===0&&!str(error.message);
    return {ok,text,sessionId:str(json.sessionId)||session,error:ok?null:str(error.message)||(code===75?'하위 에이전트가 아직 실행 중입니다. 결과는 세션에 추가됩니다':'OpenClaw 턴이 실패했습니다 (종료 코드 '+String(code)+')'),state:ok?'succeeded':code===75?'yielded':'failed'};
   }
   if(!json)return {ok:false,text:'',sessionId:session,error:'AgentOS 응답(JSON)을 읽지 못했습니다 (종료 코드 '+String(code)+'): '+tail(output),state:'failed'};
   const state=str(json.state)||(code===0?'succeeded':'failed'),question=record(json.question);
   return {ok:code===0&&state==='succeeded',text:str(json.text)+(str(question.question)?'\n\n❓ '+str(question.question):''),sessionId:str(json.sessionId)||session,error:code===0&&state==='succeeded'?null:str(json.error)||'AgentOS 실행 상태: '+state,state};
  },
 };
}
const tail=(output:string)=>redactText(output.trim().split('\n').slice(-6).join(' · ')).slice(0,600);

const SECRET_KEY=/(token|secret|passw(or)?d|passphrase|api[_-]?key|apikey|private[_-]?key|credential|auth[_-]?key|access[_-]?key|client[_-]?secret|cookie|bearer|signing[_-]?key|webhook[_-]?url)/i;
/** Masks well-known token shapes and long opaque strings in free text (logs, status, CLI errors): the shared shapes of secret-patterns.ts. */
export function redactText(text:string):string{return redactSecretPatterns(text,'[가림]').text.replace(/(authorization:\s*bearer\s+)(?!\[가림\])\S+/gi,'$1[가림]');}
/** Config view: values of secret-looking keys (JSON/JSON5/YAML/.env lines) are replaced, then free-text masking applies. */
export function redactConfig(text:string):string{
 // Every key/value pair on a line, also inline ones (`auth: { mode: "token", token: "…" }`): quoted value, or a bare one up to , } ] or whitespace.
 const pair=/((["']?)([A-Za-z0-9_.-]+)\2\s*[:=]\s*)("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[^\s,}\]#]+)/g;
 return text.split('\n').map(line=>redactText(line.replace(pair,(whole,head:string,_quote:string,key:string,value:string)=>SECRET_KEY.test(key)&&!/^([{[]|null|true|false|~|""|'')$/i.test(value)?head+'"[가림]"':whole))).join('\n');
}
