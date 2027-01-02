import {createHash} from 'node:crypto';
import {z} from 'zod';
import {nativeCommands} from '@agent-os/contracts/native-agent';
import {fullAccessDefaultHours,fullAccessDurations} from '@agent-os/contracts/permission-mode';

/**
 * The agent's commands (`/model`, `/btw` …) as Discord slash commands: the body registered for the bot, and the reading of an
 * APPLICATION_COMMAND interaction back into the "/name args" text the agent understands.
 */

const Snowflake=z.string().regex(/^\d{5,25}$/);
const User=z.object({id:Snowflake,username:z.string().max(100).optional(),global_name:z.string().max(100).nullish()});
/** A slash command as the gateway delivers it (interaction type 2). */
export const CommandInteraction=z.object({
 id:Snowflake,token:z.string().min(1).max(500),type:z.literal(2),application_id:Snowflake.optional(),
 channel_id:Snowflake,guild_id:Snowflake.optional(),
 member:z.object({nick:z.string().max(100).nullish(),user:User}).optional(),
 user:User.optional(),
 data:z.object({
  name:z.string().max(32),
  options:z.array(z.object({name:z.string().max(32),type:z.number().int(),value:z.union([z.string(),z.number(),z.boolean()]).optional()}).loose()).max(25).optional(),
 }).loose(),
});
export type CommandInteraction=z.infer<typeof CommandInteraction>;
export const commandUser=(interaction:CommandInteraction)=>interaction.member?.user.id??interaction.user?.id??null;
export const commandUserName=(interaction:CommandInteraction)=>{const user=interaction.member?.user??interaction.user;return interaction.member?.nick||user?.global_name||user?.username||null;};

/** The header of an answer given beside the conversation: nothing of it is recorded. */
export const sideHeader='-# 💬 곁가지 답변 · 대화 기록에 남지 않습니다\n';
/** The file that remembers, per application, the hash of the command set last registered. */
export const commandsFile='native-discord-commands.json';

const clipText=(value:string,max:number)=>{
 if(value.length<=max)return value;
 let out='';
 for(const point of value){if(out.length+point.length>max-1)break;out+=point;}
 return out+'…';
};
const choices=(values:readonly string[])=>values.map(value=>({name:value,value}));
type CommandOption={type:3;name:string;description:string;required?:boolean;name_localizations?:Record<string,string>;choices?:{name:string;value:string}[]};
const options:Partial<Record<typeof nativeCommands[number]['name'],CommandOption[]>>={
 btw:[{type:3,name:'question',name_localizations:{ko:'질문'},description:'물어볼 내용',required:true}],
 sandbox:[{type:3,name:'value',description:'개발 컴퓨터 별칭 또는 local',required:false}],
 model:[{type:3,name:'value',description:'모델 이름 또는 default',required:false}],
 effort:[{type:3,name:'value',description:'추론 강도 (비우면 이 모델에서 지원하는 값 표시)',required:false}],
 new:[{type:3,name:'title',name_localizations:{ko:'제목'},description:'새 세션의 제목 (생략하면 첫 메시지로 정해집니다)',required:false}],
 continue:[{type:3,name:'note',description:'이어서 진행할 때 참고할 메모',required:false}],
 // Empty: a menu of earlier sessions to switch to (a failed one offers to continue); a note continues the channel's stopped work; a session id (/sessions) moves the channel back to that session.
 resume:[{type:3,name:'value',description:'비우면 이전 세션 목록에서 고르기 · 메모를 쓰면 멈춘 작업을 이어서 진행 · 또는 세션 id',required:false}],
 fast:[{type:3,name:'value',description:'켜기 또는 끄기',required:false,choices:choices(['on','off'])}],
 // full (전체 권한, managers only) takes how long as a second option: "/mode full 8h".
 mode:[{type:3,name:'value',description:'권한 모드 (비우면 지금 모드 보기 · full: 확인 없이 실행 · allowed: 허용된 도구만)',required:false,choices:choices(['auto','manual','edits','plan','full','allowed'])},
  {type:3,name:'duration',name_localizations:{ko:'기간'},description:'full(전체 권한)의 기간 (기본 '+fullAccessDefaultHours+'시간, 끝나면 auto)',required:false,choices:fullAccessDurations.map(item=>({name:item.label,value:item.value}))}],
 // Free text: "log" lists the compactions (answered only to the asker), anything else tells the summary what to keep.
 compact:[{type:3,name:'value',description:'log: 압축 기록 보기 · 또는 요약에 꼭 남길 내용',required:false}],
 // Conversation branches (native-branch.ts): the message number from /tree; rewind also takes "code" and "force".
 fork:[{type:3,name:'value',description:'분기할 메시지 번호 (/tree로 확인, 비우면 끝까지)',required:false}],
 rewind:[{type:3,name:'value',description:'되돌릴 메시지 번호 (/tree로 확인) · 뒤에 code: 파일도 되돌림 · force: 충돌 무시',required:true}],
 // Delivery of one message while a run works (NativeQueueMode): after it ends, or into it now.
 later:[{type:3,name:'message',name_localizations:{ko:'내용'},description:'지금 작업이 끝난 뒤 보낼 메시지',required:true}],
 now:[{type:3,name:'message',name_localizations:{ko:'내용'},description:'진행 중인 작업에 바로 끼어들 메시지',required:true}],
 // Empty: the waiting messages; "clear" cancels every one not delivered yet, "cancel <번호>" one of them.
 queue:[{type:3,name:'value',description:'비우면 대기 목록 보기 · clear: 모두 취소 · cancel <번호>: 하나 취소',required:false}],
 // Goals and loops (native-goals.ts): empty shows them; managers set and stop them.
 goal:[{type:3,name:'value',description:'비우면 상태 · 목표 [--until 조건] [--max N] · stop · pause · resume',required:false}],
 loop:[{type:3,name:'value',description:'비우면 목록 · 10m 지시(10분마다) · 5x 지시(5번) · stop [번호|all]',required:false}],
 // Neon plans (neon-plans.ts), managers only. Free text: a goal, or one of the short words.
 neon:[{type:3,name:'value',description:'목표를 적으면 계획만 받기 · on · off · status · run · edit <번호> <할 일> · discard · cancel',required:false}],
 // Empty: what a restart would stop and how to confirm it; "confirm" restarts (owner/managers only, agentos-restart.ts).
 restart:[{type:3,name:'value',description:'비우면 확인 안내 · confirm: 다시 시작 · confirm no-resume: 이어서 실행하지 않음',required:false,choices:choices(['confirm','confirm no-resume'])}],
};

/**
 * `/voice on|off`: spoken answers of this channel (handled by the channel itself, discord-voice.ts). `/voice join [channel]` and
 * `/voice leave` (managers): the agent in a voice or Stage channel (discord-voice-call.ts); read back as "/voice join <channel id>".
 */
const voiceCommandBody={type:1,name:'voice',description:'음성 답변 켜기·끄기, 음성 채널 참여(join)·퇴장(leave)·동의(consent)',options:[
 {type:3,name:'value',description:'on/off: 답변을 음성 파일로도 · join/leave: 음성 채널 참여·퇴장(관리자) · consent/withdraw: 듣기 동의·거두기',required:false,choices:choices(['on','off','join','leave','consent','withdraw'])},
 {type:7,name:'channel',description:'join할 음성·Stage 채널 (비우면 내가 있는 음성 채널)',required:false,channel_types:[2,13]},
 {type:3,name:'engine',description:'join할 때 쓸 엔진 (비우면 설정의 기본값, realtime은 유료)',required:false,choices:choices(['pipeline','realtime'])},
],contexts:[0,1],integration_types:[0]};

/**
 * `/pairing [list | approve <code> | deny <code>]` for managers: handled by the channel itself (channel-pairing.ts), answered only to
 * the asker. Registered as subcommands; read back by commandMessage as "/pairing approve 123456".
 */
const codeOption={type:3,name:'code',description:'6자리 페어링 코드',required:true};
const pairingCommandBody={type:1,name:'pairing',description:'관리자: 페어링 대기 목록 보기, 코드 승인·거절',options:[
 {type:1,name:'list',description:'승인을 기다리는 요청 보기'},
 {type:1,name:'approve',description:'페어링 코드 승인',options:[codeOption]},
 {type:1,name:'deny',description:'페어링 코드 거절',options:[codeOption]},
],contexts:[0,1],integration_types:[0]};
/** Buttons of a pairing list: `pair:a:<code>` approves, `pair:d:<code>` denies. */
export const pairingButtonId=(action:'a'|'d',code:string)=>'pair:'+action+':'+code;
export const readPairingButton=(customId:string):{action:'approve'|'deny';code:string}|null=>{const match=/^pair:([ad]):(\d{6})$/.exec(customId);return match?{action:match[1]==='a'?'approve':'deny',code:match[2]!}:null;};
/** A button row (at most five) per waiting request, so a manager decides with a click. */
export function pairingButtons(items:readonly {code:string;name:string}[]){
 return items.slice(0,5).map(item=>({type:1,components:[
  {type:2,style:3,label:clipText('승인 · '+item.name,80),custom_id:pairingButtonId('a',item.code)},
  {type:2,style:4,label:'거절',custom_id:pairingButtonId('d',item.code)},
 ]}));
}

/** `/retry [message]`: handles a failed message again (handled by the channel itself, chat-retry.ts); read back as "/retry <id>". */
const retryCommandBody={type:1,name:'retry',description:'처리하지 못한 메시지를 다시 처리합니다 (비우면 이 채널의 마지막 실패 메시지)',options:[
 {type:3,name:'message',description:'다시 처리할 메시지 ID (비우면 마지막 실패 메시지)',required:false},
],contexts:[0,1],integration_types:[0]};

/**
 * `/run name [args]`: the user's own commands, prompt templates and skills (custom-commands.ts, docs/custom-commands.md) as ONE slash
 * command. Discord allows 100 global commands, names of 1-32 lowercase letters/digits/-/_ (no ":" of `/frontend:component` or
 * `/skill:name`), and a change of the set takes a while to spread; the files change all the time, so they are not registered one by one.
 * Read back as "/<name> <args>", which the agent expands like a typed message.
 */
export const runCommandName='run';
const runCommandBody={type:1,name:runCommandName,description:'내 명령·프롬프트 템플릿·스킬 실행 (예: 이름 review, skill:이름)',options:[
 {type:3,name:'name',name_localizations:{ko:'이름'},description:'명령 이름 (폴더는 frontend:component, 스킬은 skill:이름)',required:true,max_length:100},
 {type:3,name:'args',name_localizations:{ko:'인자'},description:'명령에 넘길 인자 ($ARGUMENTS, $1 …)',required:false},
],contexts:[0,1],integration_types:[0]};

/** The bot's global commands: one CHAT_INPUT command per agent command, usable in servers and in the bot's DM. */
export function applicationCommands(){
 return [...nativeCommands.map(command=>({
  type:1,name:command.name,description:clipText(command.description,100),
  ...options[command.name]?{options:options[command.name]}:{},
  contexts:[0,1],integration_types:[0],
 })),voiceCommandBody,pairingCommandBody,retryCommandBody,runCommandBody];
}

export const commandsHash=(body:unknown)=>createHash('sha256').update(JSON.stringify(body)).digest('hex');

/** The text the agent reads for a slash command: "/name" followed by its option values. */
export function commandMessage(interaction:CommandInteraction):string{
 // `/run review the diff`: the user's command named in the first option, its arguments in the second.
 if(interaction.data.name===runCommandName){
  const value=(name:string)=>String(interaction.data.options?.find(option=>option.name===name)?.value??'').trim();
  const target=value('name').replace(/^\/+/,'').replace(/\s+/g,'');
  return target?('/'+target+' '+value('args')).trim():'/run';
 }
 // A subcommand (/pairing approve 123456) is its name followed by its own option values.
 const sub=interaction.data.options?.find(option=>option.type===1);
 if(sub){const inner=((sub as {options?:{value?:unknown}[]}).options??[]).map(option=>option.value===undefined?'':String(option.value).trim()).filter(Boolean).join(' ');return ('/'+interaction.data.name+' '+sub.name+(inner?' '+inner:'')).trim();}
 // In the order the command defines them ("/mode full 8h" whichever option was filled first).
 const order=(interaction.data.name==='voice'?voiceCommandBody.options:options[interaction.data.name as keyof typeof options]??[]).map(option=>option.name),rank=(name:string)=>{const at=order.indexOf(name);return at<0?order.length:at;};
 const args=[...interaction.data.options??[]].sort((a,b)=>rank(a.name)-rank(b.name)).map(option=>option.value===undefined?'':String(option.value).trim()).filter(Boolean).join(' ');
 return ('/'+interaction.data.name+(args?' '+args:'')).trim();
}
