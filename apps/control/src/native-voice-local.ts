import {spawn} from 'node:child_process';
import {access,constants,lstat,mkdtemp,readdir,rm,stat} from 'node:fs/promises';
import {homedir,tmpdir} from 'node:os';
import {join} from 'node:path';

/*
 * The "system voice" of the voice features (the setting value stays `macos`: it is a stored choice and part of the contracts).
 *  - macOS: `say` (AIFF) + `afconvert` (m4a / WAV).
 *  - Linux: `piper` when it is installed with a voice model (PIPER_MODEL or a *.onnx under ~/.local/share/piper or /usr/share/piper),
 *    else `espeak-ng`. Both write a WAV file; `ffmpeg` (optional) then makes a small Ogg/Opus file. Without ffmpeg the WAV is used.
 * Nothing here is a shell: fixed argv, the text goes through a file or stdin.
 * These programs (and a local whisper) read and write files: only inside withVoiceFolder, which leaves nothing behind.
 */
export type LocalTtsEngine=
 |{kind:'macos';say:string;convert:string}
 |{kind:'piper';piper:string;model:string;ffmpeg:string|null}
 |{kind:'espeak';espeak:string;ffmpeg:string|null};
export type Which=(name:string)=>Promise<string|null>;

export const linuxTtsInstallHint='Linux 시스템 음성: sudo dnf install espeak-ng ffmpeg-free (Debian/Ubuntu: sudo apt install espeak-ng ffmpeg). 더 나은 음질은 piper와 음성 모델(PIPER_MODEL)을 설치하세요.';

async function piperModel(env:Record<string,string|undefined>,home:string):Promise<string|null>{
 const explicit=env.PIPER_MODEL;
 if(explicit&&explicit.startsWith('/')&&await access(explicit,constants.R_OK).then(()=>true,()=>false))return explicit;
 for(const dir of [join(home,'.local','share','piper'),'/usr/share/piper','/usr/local/share/piper']){
  const names=(await readdir(dir).catch(()=>[] as string[])).filter(name=>name.endsWith('.onnx')).sort();
  const koreanFirst=[...names.filter(name=>/^ko/i.test(name)),...names.filter(name=>!/^ko/i.test(name))];
  for(const name of koreanFirst)if((await stat(join(dir,name)).catch(()=>null))?.isFile())return join(dir,name);
 }
 return null;
}

/** The engine this machine can use now, or null (then the feature is off and linuxTtsInstallHint says what to install). */
export async function detectLocalTts(platform:NodeJS.Platform,which:Which,env:Record<string,string|undefined>=process.env,home=homedir()):Promise<LocalTtsEngine|null>{
 if(platform==='darwin'){
  const [say,convert]=await Promise.all([which('say'),which('afconvert')]);
  return say&&convert?{kind:'macos',say,convert}:null;
 }
 if(platform!=='linux')return null;
 const ffmpeg=await which('ffmpeg');
 const piper=await which('piper');
 if(piper){const model=await piperModel(env,home);if(model)return {kind:'piper',piper,model,ffmpeg};}
 const espeak=await which('espeak-ng')??await which('espeak');
 return espeak?{kind:'espeak',espeak,ffmpeg}:null;
}

/** espeak-ng language for a text without a configured voice: Hangul → ko, otherwise en. */
export const espeakLanguage=(text:string)=>/[\u1100-\u11ff\u3130-\u318f\uac00-\ud7af]/.test(text)?'ko':'en';
/** A voice name espeak-ng accepts (`ko`, `en-us`, `en+f3`); OpenAI voice names and anything odd fall back to the language guess. */
export function espeakVoice(voice:string,text:string,openAiVoices:readonly string[]=[]):string{
 const name=voice.trim();
 if(name&&!openAiVoices.includes(name.toLowerCase())&&/^[a-z]{2,3}([-+_][A-Za-z0-9_]{1,12}){0,2}$/.test(name))return name;
 return espeakLanguage(text);
}

/** Folders of withVoiceFolder, and of the versions before it, older than any program may run. */
const folderName=/^agentos-(voice|stt|tts|live-tts)-[\w-]+$/,folderMaxMs=15*60_000;
/**
 * A private folder for the files of one local speech program: 0700, made for this call and removed when it ends, also when it failed,
 * ran out of time or was aborted (runTool has ended the program by then). Speech files are never kept anywhere else.
 */
export async function withVoiceFolder<T>(work:(directory:string)=>Promise<T>):Promise<T>{
 const directory=await mkdtemp(join(tmpdir(),'agentos-voice-'));
 try{return await work(directory);}finally{await rm(directory,{recursive:true,force:true,maxRetries:3,retryDelay:50});}
}
/** Removes what a Control that was killed in the middle of such a call left (at start; main.ts). */
export async function sweepVoiceFolders(root=tmpdir(),now=Date.now()):Promise<number>{
 let removed=0;
 for(const name of (await readdir(root).catch(()=>[] as string[])).filter(name=>folderName.test(name))){
  const folder=join(root,name),info=await lstat(folder).catch(()=>null);
  if(!info?.isDirectory()||info.uid!==(process.getuid?.()??info.uid)||now-info.mtimeMs<folderMaxMs)continue;
  await rm(folder,{recursive:true,force:true}).then(()=>{removed++;},()=>undefined);
 }
 return removed;
}

export interface ToolRun {path:string;cwd:string;timeoutMs:number;input?:string;lang?:string;signal?:AbortSignal|undefined}
/**
 * Runs one program and gives what it printed. The time limit and an abort kill it with everything it started, and the promise settles
 * only once it is gone, so its folder can be removed.
 */
export function runTool(file:string,args:string[],options:ToolRun):Promise<string>{
 return new Promise((resolve,reject)=>{
  options.signal?.throwIfAborted();
  const child=spawn(file,args,{cwd:options.cwd,env:{PATH:options.path,HOME:homedir(),LANG:options.lang??'C.UTF-8'},stdio:['pipe','pipe','pipe'],detached:true});
  let stdout='',stderr='',stopped:{why:unknown}|undefined;
  const stop=(why:unknown)=>{stopped??={why};try{process.kill(-child.pid!,'SIGKILL');}catch{child.kill('SIGKILL');}};
  const abort=()=>stop(options.signal!.reason),timer=setTimeout(()=>stop(new Error(file+' 시간 초과')),options.timeoutMs);
  const done=()=>{clearTimeout(timer);options.signal?.removeEventListener('abort',abort);};
  options.signal?.addEventListener('abort',abort,{once:true});
  child.stdout.setEncoding('utf8').on('data',(chunk:string)=>{stdout+=chunk;if(stdout.length>4*1024*1024)stop(new Error(file+' 출력이 너무 많습니다'));});
  child.stderr.setEncoding('utf8').on('data',(chunk:string)=>{stderr=(stderr+chunk).slice(-500);});
  child.once('error',error=>{done();reject(error);});
  child.once('exit',()=>{if(stopped){done();reject(stopped.why);}});
  child.once('close',code=>{done();if(code===0)resolve(stdout);else reject(new Error(file+' 종료 코드 '+code+(stderr.trim()?': '+stderr.trim().split('\n').at(-1):'')));});
  child.stdin.on('error',()=>undefined);
  child.stdin.end(options.input??'');
 });
}

/** Speaks `text` into a WAV file (Linux engines). `textFile` holds the same text for espeak-ng. */
export async function linuxSynthesizeWav(engine:Exclude<LocalTtsEngine,{kind:'macos'}>,text:string,textFile:string,wav:string,options:{voice:string;path:string;cwd:string;timeoutMs:number;signal?:AbortSignal|undefined;openAiVoices?:readonly string[]}){
 if(engine.kind==='piper')await runTool(engine.piper,['--model',engine.model,'--output_file',wav],{path:options.path,cwd:options.cwd,timeoutMs:options.timeoutMs,signal:options.signal,input:text});
 else await runTool(engine.espeak,['-v',espeakVoice(options.voice,text,options.openAiVoices),'-w',wav,'-f',textFile],{path:options.path,cwd:options.cwd,timeoutMs:options.timeoutMs,signal:options.signal});
}
/** WAV → Ogg/Opus (small, plays in browsers and Discord). */
export const opusArgs=(input:string,output:string)=>['-hide_banner','-loglevel','error','-y','-i',input,'-vn','-c:a','libopus','-b:a','32k','-f','ogg',output];

