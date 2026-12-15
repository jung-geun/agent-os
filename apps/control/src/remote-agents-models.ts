import {z} from 'zod';
import {AppError} from '@agent-os/contracts';
import {PRELUDE,RemoteAgentKind,kindLabels,type ScriptStep} from './remote-agents-kinds.ts';

/*
 * "모델 연결" plans for remote agents: one API-key model connection of THIS Mac (model-connections.ts) is given to a remote OpenClaw,
 * Hermes Agent or AgentOS over SSH, so the remote agent can work.
 *
 * Secret flow (the only path the key takes):
 *  1. Plan creation and the preview read connection METADATA only (provider, method, label, models). The preview shows every command in
 *     full; the place of the key is the stdin placeholder `<비밀값: OpenAI API 키 '라벨', 표준입력으로 전달>`.
 *  2. After the owner approved the plan's fingerprint, the job reads the key (ModelConnectionService.remoteApiKey) right before the one step
 *     that needs it, and hands it to that step's SSH process as STDIN. It is never part of a script, an argv element, an environment
 *     variable, a log line, an audit payload, an error message or an API response (remote-agents.ts also replaces it in the step log).
 *  3. On the server the step writes stdin into a fresh 0600 file (umask 077, mktemp under ~/.agentos-remote), uses it, and a trap removes
 *     it on every exit. Files the key ends up in are written 0600.
 * Subscription logins (OAuth, device code, setup tokens, imported logins) are never sent: a second machine refreshing the same token can
 * sign this Mac out. Only API keys.
 *
 * Per kind (official docs, checked 2026-12-14):
 *  OpenClaw  https://docs.openclaw.ai/cli/onboard + /start/wizard-cli-reference (non-interactive onboarding, `--auth-choice skip` "Leaves auth
 *            unconfigured", --skip-daemon/--skip-health; deployment wrappers must use onboarding or model-auth commands, never write
 *            auth-profiles.json/SQLite) · https://docs.openclaw.ai/cli/models (`models auth paste-api-key --provider <id>` reads the key from
 *            stdin in automation; `models set provider/model`; `models auth list` prints no secret) · https://docs.openclaw.ai/cli/gateway
 *            (`gateway install` installs and starts the service; finish offline configuration first).
 *  Hermes    https://hermesagent.com/docs/integrations/providers (provider ids and their ~/.hermes/.env key names) · /docs/reference/
 *            environment-variables · /docs/reference/cli-commands (`hermes config set model.provider|model.default`; UPPER_SNAKE names would go
 *            to .env too, but through argv, so the key line is written by the script instead) · /docs/guides/google-gemini (provider gemini,
 *            GOOGLE_API_KEY).
 *  AgentOS   scripts/agentos-cli/model-connect.ts (`agentos model add --provider --key-file`: offline import into the remote home's model
 *            connections, then `agent.defaultModel` through the local CLI route) and /health/ready of the remote Control.
 */

export const RemotePlanAction=z.enum(['install','update','uninstall','model']);
export type RemotePlanAction=z.infer<typeof RemotePlanAction>;
export const ModelId=z.string().trim().regex(/^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,199}$/,'모델 id 형식이 올바르지 않습니다');
export const CreateModelPlanInput=z.object({hostId:z.uuid(),kind:RemoteAgentKind,action:z.literal('model'),connectionId:z.uuid(),model:ModelId.optional()}).strict();
/** What a model plan stores and re-derives from: connection metadata only, never the key. */
export const ModelTarget=z.object({
 connectionId:z.uuid(),providerId:z.string().regex(/^[a-z0-9][a-z0-9._-]{0,127}$/),providerLabel:z.string().max(200),label:z.string().max(200),methodId:z.string().max(256),model:ModelId,
 /** Hermes: model.provider value and the .env variable; OpenClaw / AgentOS: the provider id itself. */
 remoteProvider:z.string().regex(/^[a-z0-9][a-z0-9._-]{0,127}$/),envVar:z.string().regex(/^[A-Z][A-Z0-9_]{0,127}$/).nullable(),
});
export type ModelTarget=z.infer<typeof ModelTarget>;
export type PlanStepStdin='source-tar'|'secret';
/** A plan step of any action (remote-agents-kinds.ts steps plus the secret-stdin steps here). */
export type PlanStep=Omit<ScriptStep,'stdin'>&{stdin?:PlanStepStdin};

/** This Mac's model connections as RemoteAgentService sees them (ModelConnectionService implements it; tests use a fake). */
export interface LocalModelConnection {id:string;providerId:string;label:string;methodId:string;status:string;models:{id:string;name?:string}[]}
export interface RemoteModelSource {
 connections():Promise<{items:LocalModelConnection[]}>;
 /** Provider labels and the kind of each auth method (api_key, oauth, token, device_code, custom). Optional: without it methodId decides. */
 catalog?():Promise<{items:{id:string;label:string;authMethods:{id:string;label:string;kind?:string|undefined}[]}[]}>;
 /** Control-internal only (never routed): the API key of an API-key connection, read when an approved step needs it. */
 remoteApiKey(id:string):Promise<{providerId:string;label:string;key:string}>;
}

export type ConnectionClass='api_key'|'subscription'|'imported_login'|'other';
export interface KindSupport {ok:boolean;reason:string|null}
export interface ModelCandidate {id:string;label:string;providerId:string;providerLabel:string;methodId:string;status:string;class:ConnectionClass;eligible:boolean;reason:string|null;models:string[];support:Record<RemoteAgentKind,KindSupport>}

/** Hermes: AgentOS provider id → Hermes model.provider and the ~/.hermes/.env key it reads (docs above). Others are not offered. */
export const HERMES_PROVIDERS:Readonly<Record<string,{provider:string;envVar:string}>>={
 openai:{provider:'openai-api',envVar:'OPENAI_API_KEY'},
 anthropic:{provider:'anthropic',envVar:'ANTHROPIC_API_KEY'},
 google:{provider:'gemini',envVar:'GOOGLE_API_KEY'},
 openrouter:{provider:'openrouter',envVar:'OPENROUTER_API_KEY'},
 deepseek:{provider:'deepseek',envVar:'DEEPSEEK_API_KEY'},
 xai:{provider:'xai',envVar:'XAI_API_KEY'},
 zai:{provider:'zai',envVar:'GLM_API_KEY'},
 nvidia:{provider:'nvidia',envVar:'NVIDIA_API_KEY'},
};
/** The method ids whose stored credential is one plain API key for the provider's standard endpoint. */
const STANDARD_KEY_METHODS=new Set(['api-key','import-api_key']);
const SUBSCRIPTION_KINDS=new Set(['oauth','device_code','token']);

const subscriptionReason='구독 로그인(OAuth·토큰)은 옮기지 않습니다. 원격에서 같은 토큰을 갱신하면 이 Mac의 로그인이 풀릴 수 있습니다. 원격에는 API 키 연결을 쓰세요.';
const importedReason='가져온 로그인(구독 토큰)은 옮기지 않습니다. 원격에서 같은 토큰을 갱신하면 이 Mac의 로그인이 풀릴 수 있습니다.';

/** Which kind of credential a connection holds, from its method id and the provider catalog (no secret is read). */
export function classifyConnection(connection:Pick<LocalModelConnection,'methodId'|'status'>,methodKind?:string):{class:ConnectionClass;eligible:boolean;reason:string|null}{
 const method=connection.methodId;
 let kind:ConnectionClass;
 if(method==='import-api_key')kind='api_key';
 else if(method.startsWith('import-'))kind='imported_login';
 else if(methodKind==='api_key'||(methodKind===undefined&&method==='api-key'))kind='api_key';
 else if(methodKind&&SUBSCRIPTION_KINDS.has(methodKind)||['oauth','device-code','siwc','setup-token','device','device-enterprise'].includes(method))kind='subscription';
 else kind='other';
 if(kind==='subscription')return {class:kind,eligible:false,reason:subscriptionReason};
 if(kind==='imported_login')return {class:kind,eligible:false,reason:importedReason};
 if(kind==='other')return {class:kind,eligible:false,reason:'API 키 연결이 아닙니다 (방식 '+method+'). 원격에는 API 키 연결만 넣습니다.'};
 if(connection.status!=='configured')return {class:kind,eligible:false,reason:'이 연결은 지금 끊겨 있습니다. 이 Mac에서 먼저 다시 연결하세요.'};
 return {class:kind,eligible:true,reason:null};
}
/** Whether a remote agent kind can take this provider's API key, and why not. */
export function kindSupport(kind:RemoteAgentKind,providerId:string,methodId:string):KindSupport{
 if(!STANDARD_KEY_METHODS.has(methodId))return {ok:false,reason:'이 연결 방식('+methodId+')을 '+kindLabels[kind]+'에 옮기는 공식 방법을 확인하지 못했습니다 (표준 API 키 연결만 지원).'};
 if(!/^[a-z0-9][a-z0-9._-]{0,127}$/.test(providerId))return {ok:false,reason:'공급자 id 형식을 지원하지 않습니다.'};
 if(kind==='hermes'&&!HERMES_PROVIDERS[providerId])return {ok:false,reason:'Hermes 문서에서 이 공급자('+providerId+')의 API 키 설정을 확인하지 못했습니다. 지원: '+Object.keys(HERMES_PROVIDERS).join(', ')};
 return {ok:true,reason:null};
}

const MIN=60_000;
/** Single-quoted shell word: safe for any text (validated values are embedded so the preview shows the complete command). */
export const shellQuote=(value:string)=>"'"+value.replace(/[\u0000-\u001f\u007f]/g,'').replace(/'/g,"'\\''")+"'";
const step=(id:string,label:string,script:string,options:{timeoutMs?:number;stdin?:PlanStepStdin;note?:string}={}):PlanStep=>({id,label,shell:'sh',script:'set -eu\n'+script,timeoutMs:options.timeoutMs??5*MIN,...options.stdin?{stdin:options.stdin}:{},...options.note?{note:options.note}:{}});
/** Takes the key from stdin into a fresh 0600 file ($k) that a trap removes on every exit. Extra files to remove: $n when set. */
const INTAKE=[
 'umask 077',
 'kd="$HOME/.agentos-remote"; mkdir -p "$kd"; chmod 700 "$kd"',
 'k=$(mktemp "$kd/key.XXXXXX"); n=""',
 'trap \'rm -f "$k" ${n:+"$n"}\' EXIT',
 'trap \'exit 130\' HUP INT TERM',
 '# 표준입력 = 비밀값 (명령줄·환경변수에 넣지 않음)',
 'head -c 8192 | tr -d \'\\r\\n\' > "$k"',
 'if [ ! -s "$k" ]; then echo "비밀값을 표준입력으로 받지 못했습니다"; exit 2; fi',
].join('\n');
export const secretPlaceholder=(target:Pick<ModelTarget,'providerLabel'|'label'>)=>'<비밀값: '+target.providerLabel+' API 키 \''+target.label.replace(/[\u0000-\u001f\u007f]/g,'')+'\', 표준입력으로 전달>';

function hermesSteps(target:ModelTarget):PlanStep[]{
 const env=target.envVar!;
 return [
  step('key','API 키 → ~/.hermes/.env ('+env+' 추가·교체, 다른 줄 보존, 0600)',[
   INTAKE,
   'mkdir -p "$HM_DIR"; f="$HM_DIR/.env"; n=$(mktemp "$HM_DIR/.env.agentos.XXXXXX")',
   // Every line except an earlier assignment of this variable (also `export NAME=` / spaces before =) is kept as it is.
   'if [ -f "$f" ]; then awk -v v='+shellQuote(env)+' \'{ l=$0; sub(/^[ \\t]*(export[ \\t]+)?/,"",l); if (index(l, v)==1) { r=substr(l, length(v)+1); sub(/^[ \\t]*/,"",r); if (substr(r,1,1)=="=") next } print }\' "$f" > "$n"; fi',
   '{ printf \'%s=\' '+shellQuote(env)+'; cat "$k"; printf \'\\n\'; } >> "$n"',
   'chmod 600 "$n"; mv -f "$n" "$f"; n=""; chmod 600 "$f"',
   'echo "'+env+'을(를) $f 에 썼습니다 (권한 600, 다른 줄은 그대로)"',
  ].join('\n'),{stdin:'secret',timeoutMs:2*MIN}),
  step('model','기본 모델 설정 (hermes config set model.provider / model.default)','hermes config set model.provider '+shellQuote(target.remoteProvider)+'\nhermes config set model.default '+shellQuote(target.model),{timeoutMs:2*MIN}),
  step('restart','Gateway 서비스 재시작 (등록되어 있을 때만)',[
   'hu=""; if command -v systemctl >/dev/null 2>&1 && systemctl --user show-environment >/dev/null 2>&1; then hu=$(systemctl --user list-unit-files "hermes-gateway*" --no-legend 2>/dev/null | awk \'{print $1}\' | head -n 1); fi',
   'if [ -n "$hu" ]; then hermes gateway restart --yes; else echo "Hermes Gateway 서비스가 등록되어 있지 않아 재시작하지 않습니다. hermes chat은 다음 실행부터 새 설정을 읽습니다."; fi',
  ].join('\n'),{timeoutMs:3*MIN}),
  step('verify','확인 (설정값·키 줄 존재·파일 권한, 키 값은 출력하지 않음)',[
   'echo "model.provider: $(hermes config get model.provider 2>/dev/null || echo ?)"',
   'echo "model.default: $(hermes config get model.default 2>/dev/null || echo ?)"',
   'c=$(grep -c '+shellQuote('^'+env+'=')+' "$HM_DIR/.env" || true); echo "'+env+' 줄: $c개"; [ "$c" = 1 ] || exit 6',
   'ls -l "$HM_DIR/.env" | awk \'{print "권한: " $1}\'',
  ].join('\n'),{timeoutMs:2*MIN}),
 ];
}
function openclawSteps(target:ModelTarget):PlanStep[]{
 const provider=shellQuote(target.remoteProvider);
 return [
  step('setup','설정 확인 · 없으면 비대화형 온보딩 (openclaw onboard --non-interactive --auth-choice skip, 서비스·상태 검사 없이)',[
   'if [ -f "$OC_DIR/openclaw.json" ]; then echo "기존 설정을 그대로 둡니다: $OC_DIR/openclaw.json (키만 추가·교체)"; exit 0; fi',
   'openclaw onboard --non-interactive --accept-risk --mode local --auth-choice skip --gateway-bind loopback --skip-daemon --skip-health --skip-skills --skip-channels --skip-search --skip-ui --skip-hooks',
   'if [ ! -f "$OC_DIR/openclaw.json" ]; then echo "온보딩 뒤에도 $OC_DIR/openclaw.json 이 없습니다"; exit 5; fi',
  ].join('\n'),{timeoutMs:5*MIN,note:'인증 없이(skip) 설정·Gateway 토큰만 만듭니다. 키는 다음 단계에서 공식 명령에 표준입력으로 넣습니다.'}),
  step('key','API 키 등록 (openclaw models auth paste-api-key --provider '+target.remoteProvider+', 표준입력)',[
   INTAKE,
   'openclaw models auth paste-api-key --provider '+provider+' < "$k"',
  ].join('\n'),{stdin:'secret',timeoutMs:3*MIN}),
  step('model','기본 모델 설정 (openclaw models set)',[
   'openclaw models set '+shellQuote(target.remoteProvider+'/'+target.model),
   // OpenClaw falls back to medium for a reasoning model, which Google refuses for Gemini 3 ("'medium' is not a supported thinking
   // level", only low|high), and its fixed budgets do not fit every Gemini 2.5 (flash-lite: "thinking budget 256 is invalid … 512 and
   // 24576", 2026-12-14). Pin this one model (docs: tools/thinking, "Setting a model default"): Gemini 2.x → adaptive (Gemini's
   // own dynamic thinking, thinkingBudget -1), Gemini 3+ → low.
   ...target.remoteProvider==='google'?['openclaw config set agents.defaults.models '+shellQuote(JSON.stringify({[target.remoteProvider+'/'+target.model]:{params:{thinking:geminiThinking(target.model)}}}))+' --strict-json --merge']:[],
  ].join('\n'),{timeoutMs:2*MIN}),
  step('gateway','Gateway 서비스 등록·시작 (있으면 재시작)',[
   'if ! { command -v systemctl >/dev/null 2>&1 && systemctl --user show-environment >/dev/null 2>&1; }; then echo "systemd 사용자 서비스가 없는 서버라 Gateway 서비스를 등록하지 않습니다. 메시지는 openclaw agent --local로 실행됩니다."; exit 0; fi',
   // OpenClaw refuses a group/world-writable ~/.config/systemd/user (Ubuntu's umask 002 makes it so): only this user's own folders, never recursive.
   'for d in "$HOME/.config" "$HOME/.config/systemd" "$HOME/.config/systemd/user"; do if [ -d "$d" ] && [ ! -L "$d" ] && [ "$(stat -c %u "$d")" = "$(id -u)" ]; then chmod go-w "$d"; fi; done',
   'if systemctl --user cat openclaw-gateway.service >/dev/null 2>&1; then openclaw gateway restart; else openclaw gateway install; fi',
   'openclaw gateway status || true',
  ].join('\n'),{timeoutMs:4*MIN}),
  step('verify','확인 (openclaw models auth list — 비밀값은 출력하지 않는 공식 명령)','openclaw models auth list --provider '+provider+'\nopenclaw models status || true',{timeoutMs:2*MIN}),
 ];
}
function agentosSteps(target:ModelTarget):PlanStep[]{
 return [
  step('check','원격 AgentOS가 모델 연결 명령을 아는지 확인 (agentos model add)','if ! aos model add --help >/dev/null 2>&1; then echo "원격 AgentOS에 \'agentos model add\' 명령이 없습니다. 먼저 원격 AgentOS를 업데이트하세요 (업데이트… 버튼)."; exit 3; fi\necho ok',{timeoutMs:2*MIN}),
  step('key','모델 연결 추가 (agentos model add --key-file, 키 파일 0600 · 끝나면 삭제) · 기본 모델로 지정',[
   INTAKE,
   'aos model add --provider '+shellQuote(target.remoteProvider)+' --key-file "$k" --label '+shellQuote(target.label)+' --model '+shellQuote(target.model)+' --default',
  ].join('\n'),{stdin:'secret',timeoutMs:6*MIN,note:'같은 공급자·라벨의 연결이 원격에 있으면 키만 교체합니다.'}),
  step('ready','원격 Control 준비 확인 (/health/ready)',[
   'p=$(sed -n \'s/.*"controlPort"[[:space:]]*:[[:space:]]*\\([0-9][0-9]*\\).*/\\1/p\' "$AOS_HOME/private/config.json" 2>/dev/null | head -n 1)',
   'if [ -z "$p" ]; then echo "Control 포트를 찾지 못했습니다 ($AOS_HOME/private/config.json)"; exit 4; fi',
   'i=0; until curl -fsS -o /dev/null --max-time 5 "http://127.0.0.1:$p/health/ready"; do i=$((i+1)); if [ "$i" -ge 30 ]; then echo "/health/ready가 60초 안에 준비되지 않았습니다"; exit 4; fi; sleep 2; done',
   'echo "Control 준비됨 (127.0.0.1:$p/health/ready)"',
   'aos status || true',
  ].join('\n'),{timeoutMs:3*MIN}),
 ];
}
/** The ordered steps of one "모델 연결" plan; detection runs again after the job (remote-agents.ts). */
export function modelSteps(kind:RemoteAgentKind,target:ModelTarget):PlanStep[]{
 const parsed=ModelTarget.parse(target);
 if(kind==='hermes'&&!parsed.envVar)throw new AppError('invalid_input','Hermes에 넣을 환경 변수 이름이 없습니다',422);
 return kind==='hermes'?hermesSteps(parsed):kind==='openclaw'?openclawSteps(parsed):agentosSteps(parsed);
}
export const modelStepScript=(item:PlanStep)=>PRELUDE+'\n'+item.script;

/** Builds the stored target of a plan from the connection list (metadata only) and refuses what may not or cannot be sent. */
export function resolveTarget(kind:RemoteAgentKind,connections:LocalModelConnection[],catalog:{id:string;label:string;authMethods:{id:string;kind?:string|undefined}[]}[]|null,connectionId:string,model?:string):ModelTarget{
 const connection=connections.find(item=>item.id===connectionId);
 if(!connection)throw new AppError('not_found','이 Mac의 모델 연결을 찾을 수 없습니다 (지워졌거나 id가 다릅니다)',404);
 const provider=catalog?.find(item=>item.id===connection.providerId);
 const methodKind=provider?.authMethods.find(item=>item.id===connection.methodId)?.kind;
 const classified=classifyConnection(connection,methodKind);
 if(!classified.eligible)throw new AppError('invalid_input',classified.reason??'이 연결은 원격에 넣을 수 없습니다',422);
 const support=kindSupport(kind,connection.providerId,connection.methodId);
 if(!support.ok)throw new AppError('invalid_input',support.reason??'지원하지 않는 공급자입니다',422);
 const chosen=model?ModelId.parse(model):connection.models.map(item=>item.id).find(id=>ModelId.safeParse(id).success);
 if(!chosen)throw new AppError('invalid_input','이 연결에 고를 모델이 없습니다. 모델 id를 지정하세요',422);
 const hermes=kind==='hermes'?HERMES_PROVIDERS[connection.providerId]!:null;
 return ModelTarget.parse({connectionId:connection.id,providerId:connection.providerId,providerLabel:(provider?.label??connection.providerId).slice(0,200),label:connection.label.slice(0,200),methodId:connection.methodId,model:chosen,
  remoteProvider:hermes?hermes.provider:connection.providerId,envVar:hermes?hermes.envVar:null});
}
/** Every connection of this Mac with whether (and to which kinds) it may be sent; metadata only. */
export function modelCandidates(connections:LocalModelConnection[],catalog:{id:string;label:string;authMethods:{id:string;kind?:string|undefined}[]}[]|null):ModelCandidate[]{
 return connections.map(connection=>{
  const provider=catalog?.find(item=>item.id===connection.providerId);
  const classified=classifyConnection(connection,provider?.authMethods.find(item=>item.id===connection.methodId)?.kind);
  const support=Object.fromEntries(RemoteAgentKind.options.map(kind=>[kind,classified.eligible?kindSupport(kind,connection.providerId,connection.methodId):{ok:false,reason:classified.reason}])) as Record<RemoteAgentKind,KindSupport>;
  return {id:connection.id,label:connection.label,providerId:connection.providerId,providerLabel:provider?.label??connection.providerId,methodId:connection.methodId,status:connection.status,...classified,models:connection.models.map(item=>item.id).filter(id=>ModelId.safeParse(id).success).slice(0,200),support};
 });
}

const KEY_SHAPE=/^[A-Za-z0-9._~+/=:-]{8,4096}$/;
/** Refuses a key that could break the .env line or the CLI prompt; the message never contains the value. */
export function checkSecret(key:string):string{
 const value=key.trim();
 if(!KEY_SHAPE.test(value))throw new AppError('invalid_input','이 연결의 API 키 형식(길이 또는 문자)이 원격에 안전하게 넣을 수 있는 형태가 아니라 보내지 않았습니다',422);
 return value;
}
/** Replaces every occurrence of the given secrets (and their 12-character prefixes) in text. */
export function scrubSecrets(text:string,secrets:readonly string[]):string{
 let out=text;
 for(const secret of secrets){if(!secret)continue;out=out.split(secret).join('[가림]');if(secret.length>=24)out=out.split(secret.slice(0,12)).join('[가림]');}
 return out;
}

/** The thinking level OpenClaw is pinned to for a Gemini model (see the model step): adaptive for Gemini 1.x/2.x, low for later ones. */
export function geminiThinking(model:string):'adaptive'|'low'{return /gemini-[12](\.|-|$)/i.test(model)?'adaptive':'low';}
