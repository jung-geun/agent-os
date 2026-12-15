import {createHash} from 'node:crypto';
import {z} from 'zod';
import type {PrivateStore} from './config.ts';
import {botAvatarJpeg,botBannerJpeg} from './discord-profile-assets.ts';

/** Remembers, per bot user, the hash of each profile part (avatar, banner, description) last applied. */
export const profileFile='native-discord-profile.json';
/** "About me" of the bot (Discord allows 400 characters). */
export const botDescription=[
 'AgentOS 에이전트 — 이 Mac을 대신 다뤄 주는 개인 비서 봇입니다.',
 '사용: DM 또는 허용된 채널에서 메시지를 보내거나 @멘션하세요. 명령: /help /model /usages /btw',
 '반응: 👀 읽음 · ⏰ 대기 · ⚡ 작업 중 · ✅ 완료 · ❌ 실패',
 '소유자 전용: 허용된 사용자의 메시지에만 응답합니다.',
].join('\n');
/** Gateway op 3 payload: online, with a custom status. */
export const botPresence={since:null,activities:[{name:'Custom Status',type:4,state:'🤖 AgentOS · /help'}],status:'online',afk:false};

const sha=(...parts:(string|Buffer)[])=>{const hash=createHash('sha256');for(const part of parts)hash.update(part).update('\0');return hash.digest('hex');};
const Saved=z.record(z.string(),z.record(z.string(),z.string()));

export interface ProfileOptions {
 store:PrivateStore;botId:string;
 /** A REST call as the bot, answering 429 as a response (never waiting). */
 rest:(path:string,body:object)=>Promise<Response>;
 /** Overrides for tests. */
 assets?:{avatar?:Buffer|null;banner?:Buffer|null};description?:string;
}

/**
 * Applies the bot's profile (avatar, banner, application description), each part only when its content differs from what was
 * applied last for this bot. Retryable failures (429, 5xx, network) are not remembered and are tried again on the next READY; refusals
 * (403, 400: the banner needs Nitro) are remembered so they are not retried. Returns the problems, to report once; never throws.
 */
export async function applyBotProfile(options:ProfileOptions):Promise<string[]>{
 const problems:string[]=[];
 try{
  const avatar=options.assets&&'avatar' in options.assets?options.assets.avatar??null:Buffer.from(botAvatarJpeg,'base64');
  const banner=options.assets&&'banner' in options.assets?options.assets.banner??null:Buffer.from(botBannerJpeg,'base64');
  const description=options.description??botDescription;
  const saved=await options.store.get(profileFile).then(text=>Saved.catch({}).parse(text===undefined?{}:JSON.parse(text) as unknown),()=>({} as Record<string,Record<string,string>>));
  const mine={...saved[options.botId]};
  const parts:{key:string;label:string;hash:string;path:string;body:object}[]=[];
  if(avatar)parts.push({key:'avatar',label:'프로필 사진',hash:sha('avatar',avatar),path:'/users/@me',body:{avatar:'data:image/jpeg;base64,'+avatar.toString('base64')}});
  if(banner)parts.push({key:'banner',label:'프로필 배너',hash:sha('banner',banner),path:'/users/@me',body:{banner:'data:image/jpeg;base64,'+banner.toString('base64')}});
  parts.push({key:'description',label:'소개글',hash:sha('description',description),path:'/applications/@me',body:{description}});
  let changed=false;
  for(const part of parts){
   if(mine[part.key]===part.hash)continue;
   try{
    const response=await options.rest(part.path,part.body);
    await response.body?.cancel();
    if(response.ok||response.status===400||response.status===403||response.status===404){
     mine[part.key]=part.hash;changed=true;
     if(!response.ok)problems.push('Discord 봇 '+part.label+'을(를) 설정하지 못했습니다(HTTP '+response.status+'). 봇 동작에는 영향이 없습니다.');
    }else problems.push('Discord 봇 '+part.label+'을(를) 설정하지 못했습니다(HTTP '+response.status+'). 다음 연결 때 다시 시도합니다.');
    // Discord limits avatar changes hard: stop at the first rate limit.
    if(response.status===429)break;
   }catch{problems.push('Discord 봇 '+part.label+'을(를) 설정하지 못했습니다. 다음 연결 때 다시 시도합니다.');}
  }
  if(changed)await options.store.set(profileFile,JSON.stringify({...saved,[options.botId]:mine})).catch(()=>problems.push('Discord 봇 프로필 적용 기록을 저장하지 못했습니다.'));
 }catch{problems.push('Discord 봇 프로필을 설정하지 못했습니다.');}
 return problems;
}
