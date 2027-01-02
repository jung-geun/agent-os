import {readdirSync,type Dirent} from 'node:fs';
import {join} from 'node:path';
import {nativeCommands} from '@agent-os/contracts/native-agent';
import type {Editor} from './tui-input.ts';

/*
 * The agent TUI's completion (docs/tui.md), as Claude Code's and omp's composers do it: `/` at the start of the input lists the slash
 * commands (the TUI's own first, then Control's chat commands from contracts nativeCommands, so a new server command appears here by
 * itself), `@` before a word lists files and folders of the agent's work folder. Pure functions: the folder reader is injectable.
 */

export interface SlashCommand {name:string;args:string;description:string;
 /** Handled by the TUI itself; the others go to Control as a message (side commands are answered beside the conversation). */
 local:boolean}

/** The TUI's own commands. `/new`, `/resume`, `/sessions` and `/help` replace Control's channel versions in the terminal. */
export const tuiCommands:readonly SlashCommand[]=[
 {name:'new',args:'[제목]',description:'새 대화를 엽니다 (웹 콘솔에도 같은 대화가 보입니다)',local:true},
 {name:'resume',args:'[세션 id|메모]',description:'대화 목록에서 골라 엽니다 · 멈춘 작업은 이어서 진행 · 메모를 주면 그 메모로 이어서',local:true},
 {name:'sessions',args:'',description:'대화 목록 (Ctrl+R)',local:true},
 {name:'stop',args:'',description:'진행 중인 작업을 멈춥니다 (Esc)',local:true},
 {name:'status',args:'',description:'상태 화면: Control·모델·메신저·업데이트 (Esc로 돌아옴)',local:true},
 {name:'model-check',args:'<연결ID> [모델ID]',description:'ChatGPT 모델을 사용할 수 있는지 확인 (구독 한도를 조금 사용)',local:true},
 {name:'models',args:'',description:'모델 등급 화면 (Esc로 돌아옴 · Ctrl+P 이 대화의 등급 바꾸기)',local:true},
 {name:'tasks',args:'',description:'소유자 작업 목록 · 상태 필터와 검색',local:true},
 {name:'workers',args:'',description:'하위 에이전트와 백그라운드 작업 (빈 입력에서 ← ←)',local:true},
 {name:'setup',args:'',description:'설정 마법사: AI 프로바이더·기본 모델·작업 폴더·메신저·웹 콘솔 주소',local:true},
 {name:'update',args:'[rollback [버전]]',description:'새 버전 확인 → 변경 내용 보고 골라 설치 · 이전 버전으로 되돌리기 (agentos update와 같은 동작)',local:true},
 {name:'doctor',args:'',description:'설치 점검 결과를 대화 옆에 보여 줍니다 (agentos doctor와 같은 점검)',local:true},
 {name:'settings',args:'',description:'AgentOS 설정 화면 (Esc로 돌아옴)',local:true},
 {name:'logs',args:'',description:'로그 보는 법 (터미널에서 agentos logs)',local:true},
 {name:'mouse',args:'[on|off]',description:'마우스 휠 스크롤 끄기/켜기 (끄면 글자를 그냥 끌어 선택)',local:true},
 {name:'thinking',args:'',description:'생각 보기 켜기/끄기 (Ctrl+T)',local:true},
 {name:'expand',args:'',description:'도구 호출 펼치기/접기 (Ctrl+O)',local:true},
 {name:'web',args:'',description:'웹 콘솔 주소',local:true},
 {name:'quota',args:'[first|open|hours|log …]',description:'먼저 쓸 구독 계정과 5시간 창 미리 열기 (agentos quota와 같은 명령)',local:true},
 {name:'git',args:'',description:'Git 소스(GitHub·GitLab·Gitea…) 인증 등록·시험·삭제',local:true},
 {name:'remote',args:'[list|add|show|sessions|credentials|clone|open|set|remove …]',description:'다른 AgentOS 서버를 SSH로 보기·복제·열기 (agentos remote와 같은 명령)',local:true},
 {name:'help',args:'',description:'단축키와 명령 목록 (?)',local:true},
 {name:'detach',args:'',description:'작업은 백그라운드에서 계속하고 TUI만 닫습니다 (Ctrl+D · 작업을 멈추려면 Esc)',local:true},
 {name:'exit',args:'',description:'/detach 와 같습니다 (Ctrl+C 두 번 · Ctrl+D)',local:true},
 {name:'quit',args:'',description:'/detach 와 같습니다',local:true},
];

/** Commands that are gone, and what took their place: said here, never sent to the agent. */
export const movedCommands:Readonly<Record<string,string|undefined>>={home:'홈 화면은 없어졌습니다. 상태는 /status, 대화 목록은 /sessions 입니다.'};

/** Every command the input offers: the TUI's, then Control's (those the TUI does not replace). */
export const slashCatalog:readonly SlashCommand[]=[
 ...tuiCommands,
 ...nativeCommands.filter(command=>!tuiCommands.some(own=>own.name===command.name)).map(command=>({name:command.name,args:command.args,description:command.description,local:false})),
];

/** The commands for what is typed: only while the input is one `/word` (no space yet). Prefix matches first, then the rest containing it. */
export function slashMatches(text:string,catalog:readonly SlashCommand[]=slashCatalog,limit=8):SlashCommand[]{
 const match=/^\/([a-z]*)$/i.exec(text);
 if(!match)return [];
 const typed=match[1]!.toLowerCase();
 const starts=catalog.filter(command=>command.name.startsWith(typed));
 const contains=typed?catalog.filter(command=>!command.name.startsWith(typed)&&command.name.includes(typed)):[];
 const found=[...starts,...contains];
 // A command typed out in full is still listed (Enter runs it), but nothing else when it is the only one starting so.
 return found.slice(0,limit);
}
/** The input after choosing `command`: `/name ` when it takes arguments, else `/name`. */
export function applySlash(command:SlashCommand):Editor{
 const text='/'+command.name+(command.args?' ':'');
 return {text,cursor:text.length};
}
/** The local command a submitted line names, with its argument text, or null. */
export function localCommand(text:string):{name:string;args:string}|null{
 const match=/^\/([a-z]+)(?:\s+([\s\S]*))?$/.exec(text.trim());
 if(!match||!tuiCommands.some(command=>command.name===match[1]))return null;
 return {name:match[1]!,args:(match[2]??'').trim()};
}

/** The `@word` just before the cursor, if any: where it starts (the @) and what follows it. */
export function atToken(editor:Editor):{start:number;query:string}|null{
 const before=editor.text.slice(0,editor.cursor);
 const match=/(^|\s)@([^\s@]*)$/.exec(before);
 if(!match)return null;
 return {start:before.length-match[2]!.length-1,query:match[2]!};
}
export type ReadDir=(path:string)=>{name:string;directory:boolean}[];
const readDir:ReadDir=path=>(readdirSync(path,{withFileTypes:true}) as Dirent[]).map(entry=>({name:entry.name,directory:entry.isDirectory()}));
const skipped=new Set(['node_modules','.git','dist','.build','target','.next','.cache']);

/**
 * Files and folders under `root` matching `query` (a relative path: the folder part is listed, the last part filters by prefix, then
 * by substring). Folders end with `/` and come first; dot files only when the last part starts with a dot; at most `limit`.
 */
export function pathMatches(root:string,query:string,read:ReadDir=readDir,limit=8):string[]{
 if(query.startsWith('/')||query.split('/').includes('..'))return [];
 const slash=query.lastIndexOf('/'),folder=slash>=0?query.slice(0,slash+1):'',part=(slash>=0?query.slice(slash+1):query).toLowerCase();
 let entries:{name:string;directory:boolean}[];
 try{entries=read(join(root,folder));}catch{return [];}
 const visible=entries.filter(entry=>(part.startsWith('.')||!entry.name.startsWith('.'))&&!skipped.has(entry.name));
 const lower=(entry:{name:string})=>entry.name.toLowerCase();
 const ranked=[...visible.filter(entry=>lower(entry).startsWith(part)),...part?visible.filter(entry=>!lower(entry).startsWith(part)&&lower(entry).includes(part)):[]];
 const sorted=ranked.sort((a,b)=>Number(b.directory)-Number(a.directory)||0);
 return sorted.slice(0,limit).map(entry=>folder+entry.name+(entry.directory?'/':''));
}
/** The input with the `@word` at the cursor replaced by `@path` (a space after a file, none after a folder so it can go deeper). */
export function applyPath(editor:Editor,token:{start:number;query:string},path:string):Editor{
 const end=token.start+1+token.query.length,insert='@'+path+(path.endsWith('/')?'':' ');
 const text=editor.text.slice(0,token.start)+insert+editor.text.slice(end);
 return {text,cursor:token.start+insert.length};
}
