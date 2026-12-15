import {z} from 'zod';

/*
 * CLI-run agents: official vendor coding-agent CLIs that AgentOS starts unmodified in their headless mode with a prompt and whose
 * stdout it reads (apps/control/src/cli-agents.ts; web: apps/web/src/cli-agent-connect.tsx). They are NOT model providers:
 * AgentOS never reads, copies or reuses their OAuth tokens or credential files and never proxies their models. The owner signs in
 * with the CLI itself, in their own terminal; the CLI keeps its own credentials and uses its own tools.
 *
 * Sources (checked 2026-12-11):
 *  Google Antigravity CLI (`agy`)
 *   - headless: https://antigravity.google/docs/cli/headless  (`agy -p "<prompt>" --output-format text|json|stream-json`, `--model`,
 *     `--print-timeout`, `--dangerously-skip-permissions`; unauthenticated non-interactive runs exit with an error instead of hanging)
 *   - flags/subcommands: https://antigravity.google/docs/cli/reference  (`agy usage --output-format json` since v1.5.22, `agy models`)
 *   - install: https://antigravity.google/docs/getting-started/?tab=cli  (`curl -fsSL https://antigravity.google/cli/install.sh | bash`,
 *     binary in ~/.local/bin, `agy --version`)
 *   - sign-in: https://antigravity.google/docs/install/  (run `agy` interactively; browser OAuth kept in the OS keyring)
 *  Meta Muse Code (`muse`)
 *   - overview/install: https://dev.meta.ai/docs/muse-code  (`curl -fsSL https://dev.meta.ai/install.sh | bash`, `muse --version`)
 *   - headless: https://dev.meta.ai/docs/muse-code/extending#headless  (`muse exec [--json] [--prompt-file f]`; exit 0 ok, 1 failed,
 *     2 usage error, 130/143 signal)
 *   - flags: https://dev.meta.ai/docs/muse-code/configuration  (`--model`, `--workspace <path>`, `--json` JSONL events)
 *   - sign-in: https://dev.meta.ai/docs/muse-code/auth  (run `muse` interactively or `/login`; `muse auth set`; `muse logout`)
 *
 * Install and update by AgentOS itself (checked 2026-12-11; apps/control/src/cli-agents-install.ts):
 *  - Antigravity: install script https://antigravity.google/cli/install.sh (the script the docs pipe into bash; installs ~/.local/bin/agy,
 *    exits 0 untouched when agy already exists). Update: `agy update` ("Update Antigravity CLI to the latest version",
 *    https://antigravity.google/docs/cli/reference). Latest version: the release manifest the official install script itself reads,
 *    <DOWNLOAD_BASE_URL>/manifests/<os>_<arch>.json ({"version","url","sha512"}); not documented as an API, so a failure reads "확인 불가".
 *  - Muse Code: install script https://dev.meta.ai/install.sh (installs ~/.local/bin/muse, a launcher that downloads the versioned binary
 *    and keeps itself updated in the background unless MUSE_NO_AUTO_UPDATE=1). No `muse update` command is documented: re-running the
 *    official installer is the update path (it runs the launcher's update step). Latest version: the launcher's own release channel
 *    https://api.meta.ai/muse-code/channels/muse-stable ({"version":"1.4.28-R10562.1",…}); not documented as an API either.
 *  AgentOS downloads only those pinned https URLs (hosts below, redirects to other hosts refused) and never reads the CLIs' credentials.
 *
 * Not confirmed by the vendors' docs, hence configurable per engine (args templates in the settings):
 *  - neither CLI documents a "login status" command. Antigravity: `agy usage` needs a signed-in account, so it doubles as the check.
 *    Muse Code: `muse auth status` is a guess; a usage error (exit 2) is reported as "unknown".
 *  - the event schema of `muse exec --json` is not documented: its JSONL is read tolerantly and falls back to plain text.
 */

export const CliAgentId=z.enum(['antigravity','muse-code']);
export type CliAgentId=z.infer<typeof CliAgentId>;
/** spawn_agent's `engine`: the native Pi agent (default) or one of the CLI-run agents. */
export const ChildEngine=z.enum(['native','antigravity','muse-code']);
export type ChildEngine=z.infer<typeof ChildEngine>;
/** How the CLI's stdout is read. */
export const CliOutputFormat=z.enum(['text','agy-json','agy-stream-json','jsonl']);
export type CliOutputFormat=z.infer<typeof CliOutputFormat>;

export interface CliInstallSource {
 /** The official install script, fetched by AgentOS over https from exactly this host (redirects must stay on `hosts`). */
 url:string;hosts:readonly string[];
 /** Arguments passed to the script (none: the vendors' defaults). */
 args:readonly string[];
}
export interface CliLatestSource {
 kind:'agy-manifest'|'muse-channel';
 /** `{platform}` becomes darwin_arm64 / darwin_amd64 / linux_arm64 / linux_amd64. */
 url:string;hosts:readonly string[];
}
export interface CliAgentDefinition {
 id:CliAgentId;label:string;binary:string;vendor:string;
 /** Extra directories searched besides PATH (the vendors' installers put the binary there). `~` is the home directory. */
 searchDirs:readonly string[];
 install:{command:string;url:string};
 installer:CliInstallSource;
 /** `command`: the CLI's own update subcommand (args after the binary); `installer`: no update command is documented, re-run the official installer. */
 update:{method:'command';args:readonly string[]}|{method:'installer'};
 latest:CliLatestSource;
 /** Signing in happens in the owner's own terminal, never through AgentOS. */
 login:{command:string;hint:string;url:string};
 docsUrl:string;headlessDocsUrl:string;
 versionArgs:readonly string[];
 /** The CLI's own login check; `statusConfirmed` says whether the vendor documents it as such. */
 statusArgs:readonly string[];statusConfirmed:boolean;
 /** Headless run. Placeholders: {prompt}, {promptFile} (a 0600 temp file holding the prompt), {cwd}. */
 runArgs:readonly string[];
 /** Appended when a model is chosen. Placeholder: {model}. */
 modelArgs:readonly string[];
 output:CliOutputFormat;
 /** The vendor's documented API-key variable for headless use; passed through to this CLI only when Control's environment has it. */
 apiKeyEnv:string;
}

export const cliAgentDefinitions:Readonly<Record<CliAgentId,CliAgentDefinition>>={
 antigravity:{
  id:'antigravity',label:'Google Antigravity CLI',binary:'agy',vendor:'Google',
  searchDirs:['~/.local/bin','/opt/homebrew/bin','/usr/local/bin'],
  install:{command:'curl -fsSL https://antigravity.google/cli/install.sh | bash',url:'https://antigravity.google/docs/getting-started/?tab=cli'},
  installer:{url:'https://antigravity.google/cli/install.sh',hosts:['antigravity.google'],args:[]},
  update:{method:'command',args:['update']},
  latest:{kind:'agy-manifest',url:'https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/{platform}.json',hosts:['antigravity-cli-auto-updater-974169037036.us-central1.run.app']},
  login:{command:'agy',hint:'터미널에서 agy 를 실행해 Google 계정으로 로그인한 뒤 /exit 로 닫으세요.',url:'https://antigravity.google/docs/install/'},
  docsUrl:'https://antigravity.google/docs/cli/reference',headlessDocsUrl:'https://antigravity.google/docs/cli/headless',
  versionArgs:['--version'],statusArgs:['usage','--output-format','json'],statusConfirmed:false,
  runArgs:['-p','{prompt}','--output-format','stream-json'],modelArgs:['--model','{model}'],output:'agy-stream-json',apiKeyEnv:'GEMINI_API_KEY',
 },
 'muse-code':{
  id:'muse-code',label:'Meta Muse Code',binary:'muse',vendor:'Meta',
  searchDirs:['~/.local/bin','~/.muse/bin','/opt/homebrew/bin','/usr/local/bin'],
  install:{command:'curl -fsSL https://dev.meta.ai/install.sh | bash',url:'https://dev.meta.ai/docs/muse-code'},
  installer:{url:'https://dev.meta.ai/install.sh',hosts:['dev.meta.ai'],args:[]},
  update:{method:'installer'},
  latest:{kind:'muse-channel',url:'https://api.meta.ai/muse-code/channels/muse-stable',hosts:['api.meta.ai']},
  login:{command:'muse',hint:'터미널에서 muse 를 실행해 브라우저 로그인(또는 /login)을 마친 뒤 닫으세요.',url:'https://dev.meta.ai/docs/muse-code/auth'},
  docsUrl:'https://dev.meta.ai/docs/muse-code/configuration',headlessDocsUrl:'https://dev.meta.ai/docs/muse-code/extending#headless',
  versionArgs:['--version'],statusArgs:['auth','status'],statusConfirmed:false,
  runArgs:['exec','--json','--workspace','{cwd}','--prompt-file','{promptFile}'],modelArgs:['--model','{model}'],output:'jsonl',apiKeyEnv:'META_API_KEY',
 },
};

export const cliAgentLimits={defaultTimeoutMs:30*60_000,minTimeoutMs:10_000,maxTimeoutMs:6*60*60_000,defaultMaxOutputBytes:4*1024*1024,minMaxOutputBytes:4096,maxMaxOutputBytes:32*1024*1024,
 /** The answer handed back to the parent agent. */maxResultChars:60_000,probeTimeoutMs:15_000,testTimeoutMs:180_000,
 /** Install / update jobs: the whole run, the installer download, and what the job log keeps. */
 installTimeoutMs:10*60_000,installMaxOutputBytes:2*1024*1024,scriptMaxBytes:512*1024,latestTimeoutMs:8000,latestMaxBytes:64*1024,
 jobLogMaxLines:500,jobLogLineChars:400,latestTtlMs:60*60_000,autoUpdateIntervalMs:24*60*60_000} as const;

const Arg=z.string().max(4000).refine(value=>!value.includes('\0'),'인자에 NUL 문자를 넣을 수 없습니다.');
const Args=z.array(Arg).max(40);
/** Owner settings of one CLI agent; null means the built-in default (cliAgentDefinitions). */
export const CliAgentSettings=z.object({
 binaryPath:z.string().trim().min(1).max(4096).refine(value=>value.startsWith('/'),'실행 파일 경로는 절대 경로여야 합니다.').nullable().default(null),
 runArgs:Args.min(1).refine(args=>args.some(arg=>arg.includes('{prompt}')||arg.includes('{promptFile}')),'실행 인자에 {prompt} 또는 {promptFile} 이 있어야 합니다.').nullable().default(null),
 modelArgs:Args.nullable().default(null),
 statusArgs:Args.min(1).nullable().default(null),
 model:z.string().trim().min(1).max(120).regex(/^[A-Za-z0-9._:/-]+$/,'모델 이름에는 영문·숫자·. _ : / - 만 쓸 수 있습니다.').nullable().default(null),
 timeoutMs:z.number().int().min(cliAgentLimits.minTimeoutMs).max(cliAgentLimits.maxTimeoutMs).default(cliAgentLimits.defaultTimeoutMs),
 /** Check for a newer version every 24 h and update while no CLI run is active. Default off. */
 autoUpdate:z.boolean().default(false),
 maxOutputBytes:z.number().int().min(cliAgentLimits.minMaxOutputBytes).max(cliAgentLimits.maxMaxOutputBytes).default(cliAgentLimits.defaultMaxOutputBytes),
}).strict();
export type CliAgentSettings=z.infer<typeof CliAgentSettings>;
export type CliAgentSettingsInput=z.input<typeof CliAgentSettings>;

export const CliLoginState=z.enum(['logged-in','logged-out','unknown','not-installed']);
export type CliLoginState=z.infer<typeof CliLoginState>;
export const cliLoginLabels:Record<CliLoginState,string>={'logged-in':'로그인됨','logged-out':'로그인 필요','unknown':'확인 불가','not-installed':'설치 안 됨'};

export const CliAgentStatus=z.object({
 id:CliAgentId,label:z.string(),binary:z.string(),
 installed:z.boolean(),binaryPath:z.string().nullable(),version:z.string().nullable(),
 login:CliLoginState,loginDetail:z.string().nullable(),statusConfirmed:z.boolean(),
 /** False when this install cannot run CLI agents (workspace-restricted agent): the CLI would run outside AgentOS's exec sandbox. */
 usable:z.boolean(),usableDetail:z.string().nullable(),
 checkedAt:z.string(),
 install:z.object({command:z.string(),url:z.string()}),
 loginGuide:z.object({command:z.string(),hint:z.string(),url:z.string()}),
 docsUrl:z.string(),headlessDocsUrl:z.string(),
 /** Installed vs latest official version; `latest` is null until a check ran or when the vendor offers none ("최신 버전 확인 불가"). */
 versions:z.object({installed:z.string().nullable(),latest:z.string().nullable(),updateAvailable:z.boolean().nullable(),latestCheckedAt:z.string().nullable(),latestDetail:z.string().nullable()}).strict(),
 /** How AgentOS installs and updates this CLI. */
 official:z.object({installerUrl:z.string(),updateMethod:z.enum(['command','installer']),updateCommand:z.string()}).strict(),
 autoUpdate:z.object({enabled:z.boolean(),lastCheckAt:z.string().nullable(),lastResult:z.string().nullable(),lastUpdateAt:z.string().nullable()}).strict(),
 settings:CliAgentSettings,
 defaults:z.object({runArgs:z.array(z.string()),modelArgs:z.array(z.string()),statusArgs:z.array(z.string())}),
}).strict();
export type CliAgentStatus=z.infer<typeof CliAgentStatus>;
export const CliAgentList=z.object({items:z.array(CliAgentStatus)}).strict();
export type CliAgentList=z.infer<typeof CliAgentList>;

/** The result of one headless run. */
export const CliRunResult=z.object({
 ok:z.boolean(),exitCode:z.number().int().nullable(),signal:z.string().nullable(),
 timedOut:z.boolean(),truncated:z.boolean(),cancelled:z.boolean(),
 /** The agent's answer (bounded), or the plain stdout when no structured output was found. */
 text:z.string(),error:z.string().nullable(),
 totalTokens:z.number().int().nonnegative().nullable(),conversationId:z.string().nullable(),durationMs:z.number().int().nonnegative(),
}).strict();
export type CliRunResult=z.infer<typeof CliRunResult>;
export const CliAgentTestResult=z.object({ok:z.boolean(),status:CliAgentStatus,run:CliRunResult.nullable(),message:z.string()}).strict();
export type CliAgentTestResult=z.infer<typeof CliAgentTestResult>;

export const CliJobState=z.enum(['running','succeeded','failed','cancelled','timeout']);
export type CliJobState=z.infer<typeof CliJobState>;
/** One install or update job of a CLI (in memory; the newest job per CLI is kept). `lines` are the log lines after the requested sequence number. */
export const CliAgentJob=z.object({
 id:z.string(),engine:CliAgentId,kind:z.enum(['install','update']),trigger:z.enum(['owner','auto']),state:CliJobState,
 startedAt:z.string(),finishedAt:z.string().nullable(),
 /** Short stage: 다운로드 / 설치 스크립트 실행 / 확인 / 끝. */stage:z.string(),
 sha256:z.string().nullable(),scriptBytes:z.number().int().nonnegative().nullable(),
 exitCode:z.number().int().nullable(),message:z.string().nullable(),
 /** Log lines with sequence numbers ≥ `from`; `next` is the sequence to ask for next. */
 lines:z.array(z.string()),from:z.number().int().nonnegative(),next:z.number().int().nonnegative(),
 /** The CLI's state after the job finished (re-detected). */
 status:CliAgentStatus.nullable(),
}).strict();
export type CliAgentJob=z.infer<typeof CliAgentJob>;
export const CliAgentJobResponse=z.object({job:CliAgentJob.nullable()}).strict();
export type CliAgentJobResponse=z.infer<typeof CliAgentJobResponse>;
