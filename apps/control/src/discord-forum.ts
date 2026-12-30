import {z} from 'zod';
import {AppError} from '@agent-os/contracts';
import type {NativeRunState} from '@agent-os/contracts/native-agent';
import type {PrivateStore} from './config.ts';
import {clip,oneLine} from './discord-live.ts';

/*
 * A Discord forum channel as a board of agent "terminals" (docs/discord-forum.md).
 *
 * Discord has no thread inside a thread: a forum post is a PUBLIC_THREAD (11) of the forum (15) or media channel (16), and threads
 * are only created on text, announcement, forum and media channels. So a conversation that lives in a forum post shows each child
 * agent in a NEW post of the same forum (a sibling), linked both ways; a conversation in a thread of a text channel gets sibling
 * threads in that text channel. The owner manages a child from its post: a message there goes into the child while it works, or
 * continues it when it has ended; `/stop` or a 🛑 reaction stops it. Which post belongs to which child is kept in the private store
 * (DiscordBoards), so it survives a restart.
 */

export const forumTypes:ReadonlySet<number>=new Set([15,16]);
const Snowflake=z.string().regex(/^\d{5,25}$/);
/** A forum tag as Discord describes it; other fields (emoji) are kept so a tag list written back loses nothing. */
export const ForumTag=z.object({id:Snowflake,name:z.string().max(100)}).loose();
export type ForumTag=z.infer<typeof ForumTag>;
/** What matters of a channel or thread here (GET /channels/{id}, the gateway's THREAD_CREATE/UPDATE, a PATCH answer). */
export const ChannelFacts=z.object({id:Snowflake,type:z.number().int(),guild_id:Snowflake.nullish(),parent_id:Snowflake.nullish(),/** Who opened a thread. */owner_id:Snowflake.nullish(),name:z.string().max(200).nullish(),applied_tags:z.array(Snowflake).max(20).optional(),available_tags:z.array(ForumTag).max(30).optional(),flags:z.number().int().optional()}).loose();
export type ChannelFacts=z.infer<typeof ChannelFacts>;

/**
 * Channel facts by id, looked up once and kept for `ttlMs` (a failed lookup only for `failMs`); the gateway's thread events and the
 * answers to the bot's own changes refresh them. `known` answers from what is already settled, without a request.
 */
export class ChannelFactsCache {
 #pending=new Map<string,{until:number;value:Promise<ChannelFacts|null>}>();
 #settled=new Map<string,ChannelFacts>();
 constructor(readonly lookup:(id:string)=>Promise<unknown>,readonly options:{ttlMs?:number;failMs?:number;max?:number;now?:()=>number}={}){}
 #now(){return this.options.now?.()??Date.now();}
 known(id:string):ChannelFacts|undefined{return this.#settled.get(id);}
 facts(id:string):Promise<ChannelFacts|null>{
  const now=this.#now(),entry=this.#pending.get(id);
  if(entry&&entry.until>now)return entry.value;
  const fresh:{until:number;value:Promise<ChannelFacts|null>}={until:now+(this.options.ttlMs??600_000),value:Promise.resolve(null)};
  fresh.value=this.lookup(id).then(raw=>{
   const parsed=ChannelFacts.safeParse(raw);
   if(!parsed.success)throw new Error('unreadable channel');
   if(this.#pending.get(id)!==fresh)return this.known(id)??null;
   this.#keep(parsed.data);
   return parsed.data;
  }).catch(()=>{fresh.until=this.#now()+(this.options.failMs??60_000);return null;});
  this.#pending.set(id,fresh);
  this.#trim();
  return fresh.value;
 }
 /** Facts Discord sent unasked (a gateway event, the answer to a change); merged over what is known. */
 put(raw:unknown){
  const parsed=ChannelFacts.safeParse(raw);
  if(!parsed.success)return;
  const merged={...this.#settled.get(parsed.data.id),...parsed.data};
  this.#keep(merged);
  this.#pending.set(merged.id,{until:this.#now()+(this.options.ttlMs??600_000),value:Promise.resolve(merged)});
  this.#trim();
 }
 clear(){this.#pending.clear();this.#settled.clear();}
 drop(id:string){this.#pending.delete(id);this.#settled.delete(id);}
 #keep(facts:ChannelFacts){this.#settled.delete(facts.id);this.#settled.set(facts.id,facts);}
 #trim(){
  const max=this.options.max??1000;
  while(this.#pending.size>max)this.#pending.delete(this.#pending.keys().next().value!);
  while(this.#settled.size>max)this.#settled.delete(this.#settled.keys().next().value!);
 }
}

/**
 * Where a conversation channel sits: a post of a forum (`board` is the forum), a public thread of a text channel (`board` is that
 * channel: children get sibling threads there), or anything else (`channel`: children keep the usual threads or messages).
 */
export type Place={kind:'forum'|'thread';board:string;post:string}|{kind:'channel'};
export async function placeOf(cache:ChannelFactsCache,channelId:string):Promise<Place>{
 const facts=await cache.facts(channelId);
 if(!facts||facts.type!==11||!facts.parent_id)return {kind:'channel'};
 const parent=await cache.facts(facts.parent_id);
 if(!parent)return {kind:'channel'};
 if(forumTypes.has(parent.type))return {kind:'forum',board:parent.id,post:channelId};
 // Only a public thread of a text channel: a sibling of a private thread would show its children to the whole channel.
 if(parent.type===0)return {kind:'thread',board:parent.id,post:channelId};
 return {kind:'channel'};
}
/** Whether a channel is known (without a request) to be a post of the forum `forumId`. */
export function knownPostOf(cache:ChannelFactsCache,channelId:string):string|null{
 const facts=cache.known(channelId),parent=facts?.parent_id?cache.known(facts.parent_id):undefined;
 return facts?.type===11&&parent&&forumTypes.has(parent.type)?parent.id:null;
}

/** One child agent's post (or sibling thread): the sub-session it shows, its newest run and the conversation it belongs to. */
export const BoardPost=z.object({
 post:Snowflake,kind:z.enum(['forum','thread']),board:Snowflake,guildId:Snowflake.nullable(),
 /** The conversation's channel (the parent post or thread) and its run that started the child. */
 parentChannel:Snowflake,parentRunId:z.uuid().nullable(),
 /** Keep a worker bound to the project that opened its post, even after a channel move. */
 projectId:z.uuid().optional(),
 childSessionId:z.uuid(),childRunId:z.uuid(),title:z.string().max(200).default(''),at:z.number(),
 /** The child works in a worktree (its post carries the "워크트리" tag). */
 worktree:z.boolean().optional(),
});
export type BoardPost=z.infer<typeof BoardPost>;
export const boardsFile='native-discord-boards.json';
/** Child posts kept in the private store; the least recently used go first past `max`. Unreadable entries are dropped, never fatal. */
export class DiscordBoards {
 #items=new Map<string,BoardPost>();
 #loaded:Promise<void>|undefined;
 #saving:Promise<unknown>=Promise.resolve();
 constructor(readonly store:PrivateStore,readonly options:{max?:number;onError?:(message:string)=>void}={}){}
 load():Promise<void>{
  return this.#loaded??=(async()=>{
   try{
    const text=await this.store.get(boardsFile);
    const raw=text===undefined?[]:JSON.parse(text) as unknown;
    for(const item of Array.isArray(raw)?raw:[]){const entry=BoardPost.safeParse(item);if(entry.success)this.#items.set(entry.data.post,entry.data);}
   }catch{this.options.onError?.('Discord 포럼 하위 게시물 기록을 읽지 못했습니다. 새로 기록합니다.');}
  })();
 }
 get(post:string):BoardPost|undefined{return this.#items.get(post);}
 all():BoardPost[]{return [...this.#items.values()];}
 /** The post of a child's sub-session (a resumed child keeps its post). */
 bySession(sessionId:string):BoardPost|undefined{for(const item of this.#items.values())if(item.childSessionId===sessionId)return item;return undefined;}
 get size(){return this.#items.size;}
 put(entry:BoardPost):Promise<void>{
  this.#items.delete(entry.post);this.#items.set(entry.post,entry);
  const max=this.options.max??300;
  while(this.#items.size>max)this.#items.delete(this.#items.keys().next().value!);
  return this.#save();
 }
 update(post:string,change:Partial<BoardPost>):Promise<void>{
  const known=this.#items.get(post);
  return known?this.put({...known,...change,post,at:Date.now()}):Promise.resolve();
 }
 #save(){
  const snapshot=JSON.stringify([...this.#items.values()]);
  this.#saving=this.#saving.then(()=>this.store.set(boardsFile,snapshot)).catch(()=>{this.options.onError?.('Discord 포럼 하위 게시물 기록을 저장하지 못했습니다.');});
  return this.#saving.then(()=>undefined);
 }
 flush(){return this.#saving.then(()=>undefined);}
}

/**
 * Discord lets a thread be renamed about twice per ten minutes. Renames are counted per thread over a sliding window; `wait`
 * says how long until one may be made with `reserve` renames left over afterwards (0: now).
 */
export class RenameBudget {
 #at=new Map<string,number[]>();
 constructor(readonly windowMs:number,readonly limit=2,readonly now:()=>number=Date.now){}
 wait(id:string,reserve:number):number{
  const now=this.now(),list=(this.#at.get(id)??[]).filter(at=>now-at<this.windowMs).sort((a,b)=>a-b);
  this.#at.set(id,list);
  const expire=list.length-(this.limit-reserve)+1;
  return expire<=0?0:Math.max(1,list[expire-1]!+this.windowMs-now);
 }
 used(id:string){
  const list=this.#at.get(id)??[];list.push(this.now());this.#at.set(id,list);
  if(this.#at.size>1000)this.#at.delete(this.#at.keys().next().value!);
 }
}

/** The states a conversation's post shows in its title; `asked`: it ended on a question and waits for the answer. */
export type PostState=NativeRunState|'asked';
const postStates:Record<PostState,[string,string]>={queued:['⚡','진행 중'],running:['⚡','진행 중'],succeeded:['✅','완료'],failed:['❌','실패'],cancelled:['🚫','취소'],interrupted:['⚠️','중단'],asked:['❓','답 대기']};
/** "⚡ 진행 중 · <title>": the conversation's post with its state in front (the title the owner gave it stays). */
export function postName(state:PostState,title:string){
 const [icon,label]=postStates[state],text=oneLine(title);
 return clip(icon+' '+label+(text?' · '+text:''),100);
}
/** A post's title without the state AgentOS put in front of it (its own or a child thread's prefix). */
export function baseTitle(name:string){
 return name.replace(/^(?:⚡|✅|❌|🚫|⚠️|❓|⏰) (?:진행 중|완료|실패|취소|중단|답 대기|하위 에이전트)(?: · |$)/u,'').trim();
}

/** The tags AgentOS uses on a forum, by what they mean; matched by name (case and spaces aside). */
export const boardTagNames={agent:'에이전트',child:'하위',worktree:'워크트리',running:'진행 중',done:'완료',failed:'실패',asked:'답 대기'} as const;
export type BoardTag=keyof typeof boardTagNames;
/** The tags created when the owner allows it (discord.forumTags) and the forum lacks them; "답 대기" is used only when it exists. */
export const createdTags:readonly BoardTag[]=['agent','child','worktree','running','done','failed'];
const tagKey=(name:string)=>name.replace(/\s+/g,'').toLowerCase();
export function statusTag(state:PostState):BoardTag{return state==='running'||state==='queued'?'running':state==='succeeded'?'done':state==='asked'?'asked':'failed';}
/** Tags of `available` named like `wanted`, in front of the post's other tags (those AgentOS does not manage), at most five. Null: the forum has none of AgentOS's tags. */
export function appliedTags(available:readonly ForumTag[],current:readonly string[],wanted:readonly BoardTag[]):string[]|null{
 const byName=new Map(available.map(tag=>[tagKey(tag.name),tag.id]));
 const ours=new Set(Object.values(boardTagNames).map(name=>byName.get(tagKey(name))).filter((id):id is string=>!!id));
 if(!ours.size)return null;
 const picked=wanted.map(key=>byName.get(tagKey(boardTagNames[key]))).filter((id):id is string=>!!id);
 return [...new Set([...picked,...current.filter(id=>!ours.has(id))])].slice(0,5);
}
export const sameTags=(a:readonly string[]|undefined,b:readonly string[]|undefined)=>(a??[]).length===(b??[]).length&&(a??[]).every(id=>(b??[]).includes(id));

/** A child's worktree as `run.worktree` reports it (NativeWorktreeInfo, read loosely). */
export const WorktreeNote=z.object({state:z.string(),mode:z.string().optional(),branch:z.string().nullish(),dir:z.string(),files:z.number().optional(),insertions:z.number().optional(),deletions:z.number().optional(),commits:z.array(z.object({sha:z.string(),subject:z.string()}).loose()).optional()}).loose();
export type WorktreeNote=z.infer<typeof WorktreeNote>;
const code=(value:string)=>'`'+clip(oneLine(value).replaceAll('`',"'"),180)+'`';
/** One message about a child's worktree: where it works, or (once it ended) what it changed and committed. */
export function worktreeLine(info:WorktreeNote){
 const where=(info.branch?'브랜치 '+code(info.branch)+' · ':'')+code(info.dir);
 if(info.state==='active')return '🌿 워크트리: '+where;
 const commits=(info.commits??[]).slice(0,5).map(commit=>'- `'+commit.sha.slice(0,8)+'` '+clip(oneLine(commit.subject),120));
 const more=(info.commits?.length??0)>5?['- …']:[];
 return ['🌿 워크트리 결과 ('+where+'): 변경 파일 '+(info.files??0)+'개 (+'+(info.insertions??0)+' −'+(info.deletions??0)+')'+(commits.length?', 커밋 '+(info.commits?.length??0)+'개':', 커밋 없음'),...commits,...more].join('\n');
}
export const boardHelp='-# 이 게시물에 메시지를 쓰면 이 하위 에이전트에게 바로 지시합니다(진행 중이면 전달, 끝났으면 이어서 실행). `/stop` 또는 🛑 반응으로 멈춥니다.';
/** The first message of a child's post: what it was asked, where it came from, its role, model and worktree, and how to manage it. */
export function childIntro(input:{index:number;role:string;task:string;parentChannel:string;model?:string|undefined;worktree?:WorktreeNote|undefined}){
 const quoted=input.task.trim()?'\n'+clip(input.task.trim(),600).split('\n').map(line=>'> '+line).join('\n'):'';
 const facts='-# 역할 '+input.role+(input.model?' · 모델 '+clip(oneLine(input.model),80):'');
 const lines=['🤖 **하위 에이전트** #'+input.index+' 시작 · 상위 대화 <#'+input.parentChannel+'>',facts+quoted,...input.worktree?[worktreeLine(input.worktree)]:[],boardHelp];
 return clip(lines.join('\n'),1900);
}
export const boardNote='하위 게시물에서는 메시지로 바로 지시하세요(진행 중이면 전달, 끝났으면 이어서 실행). 멈추려면 `/stop`을 메시지로 보내거나 🛑 반응을 다세요.';

/** `/stop` (or `/중지`) typed in a child's post. */
export const isStop=(text:string)=>/^\/(?:stop|중지)\s*$/i.test(text.trim());

// ---------------------------------------------------------------------------------------------------------------------------
// The owner's switch: create the missing AgentOS tags on a forum (needs Manage Channels).

export const forumSettingsFile='native-discord-forum.json';
const ForumSettings=z.object({forumTags:z.boolean().default(false)});
export async function readForumSettings(store:Pick<PrivateStore,'get'>):Promise<z.infer<typeof ForumSettings>>{
 try{const text=await store.get(forumSettingsFile);return text===undefined?{forumTags:false}:ForumSettings.catch({forumTags:false}).parse(JSON.parse(text));}catch{return {forumTags:false};}
}
const bool=(input:unknown)=>{
 if(input===true||input==='true')return true;
 if(input===false||input==='false')return false;
 throw new AppError('invalid_input','true 또는 false여야 합니다.',422);
};
/** Rows for agentos-settings.ts: the parent adds `...forumSettingRows(this.deps.store)`. */
export function forumSettingRows(store:Pick<PrivateStore,'get'|'set'>){
 return [
  {key:'discord.forumTags',group:'Discord',description:'허용한 Discord 포럼에 AgentOS 태그(에이전트·하위·워크트리·진행 중·완료·실패)가 없으면 만들어서 게시물 상태에 따라 붙입니다. 봇에 "채널 관리" 권한이 있어야 하며, 없으면 태그 없이 동작합니다. 포럼에 이미 같은 이름의 태그가 있으면 이 설정과 상관없이 씁니다. 기본 꺼짐.',values:'true | false',who:'manager' as const,
   read:async()=>(await readForumSettings(store)).forumTags,parse:bool,write:async(value:unknown)=>{await store.set(forumSettingsFile,JSON.stringify({...await readForumSettings(store),forumTags:value as boolean}));}},
 ];
}
/** The AgentOS tags (of `keys`) a forum does not have yet. */
export function missingTags(available:readonly ForumTag[],keys:readonly BoardTag[]=createdTags):BoardTag[]{
 const names=new Set(available.map(tag=>tagKey(tag.name)));
 return keys.filter(key=>!names.has(tagKey(boardTagNames[key])));
}
/** What of a worktree report decides whether it is shown again: its state and what it changed. */
export const worktreeKey=(info:WorktreeNote)=>info.state+':'+(info.files??0)+':'+(info.commits?.length??0);
