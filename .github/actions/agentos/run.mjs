// The AgentOS GitHub Action (action.yml): runs an instruction on a remote AgentOS through POST /v1/agentos/exec (an API token,
// scope agent|both) or reviews the pull request's diff, then posts or updates one comment on the pull request and sets the outputs.
// Plain Node ≥ 18 with no dependencies (GitHub runners ship Node; nothing is installed). Inputs come only from the environment that
// action.yml sets. Tokens are never printed: GitHub masks secrets in logs, and this script logs no header or request body.
import {readFile,appendFile} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import {resolve} from 'node:path';

const env=process.env;
const marker='<!-- agentos-action -->';
const log=line=>process.stdout.write(line+'\n');
const fail=(message,code=1)=>{process.stdout.write('::error::'+message.replace(/\r?\n/g,' ')+'\n');process.exit(code);};
const int=(value,fallback)=>{const number=Number(value);return Number.isInteger(number)&&number>0?number:fallback;};

async function output(name,value){
 if(!env.GITHUB_OUTPUT)return;
 const delimiter='AGENTOS_'+randomUUID().replaceAll('-','');
 await appendFile(env.GITHUB_OUTPUT,name+'<<'+delimiter+'\n'+String(value??'')+'\n'+delimiter+'\n');
}

async function github(method,path,body,accept='application/vnd.github+json'){
 const base=(env.GITHUB_API_URL||'https://api.github.com').replace(/\/+$/,'');
 const response=await fetch(base+path,{method,headers:{accept,authorization:'Bearer '+env.GITHUB_TOKEN,'x-github-api-version':'2022-11-28','user-agent':'agentos-action',...body?{'content-type':'application/json'}:{}},body:body?JSON.stringify(body):undefined});
 if(!response.ok)throw new Error('GitHub '+method+' '+path+' → HTTP '+response.status+': '+(await response.text()).slice(0,300));
 return accept.includes('diff')?await response.text():await response.json();
}

async function pullRequest(){
 if(!env.GITHUB_EVENT_PATH)return null;
 try{const event=JSON.parse(await readFile(env.GITHUB_EVENT_PATH,'utf8'));return event.pull_request?.number??(event.issue?.pull_request?event.issue.number:null)??null;}catch{return null;}
}

/** Streams the run: progress to the log, the result back. */
async function exec(body){
 const url=(env.AGENTOS_URL||'').replace(/\/+$/,'');
 const response=await fetch(url+'/v1/agentos/exec',{method:'POST',headers:{authorization:'Bearer '+env.AGENTOS_API_TOKEN,'content-type':'application/json',accept:'application/x-ndjson'},body:JSON.stringify({...body,stream:true})});
 if(!response.ok){
  let message='HTTP '+response.status;
  try{const data=await response.json();message+=': '+(data.error?.message??JSON.stringify(data).slice(0,300));}catch{/* not JSON */}
  throw new Error('AgentOS가 요청을 거절했습니다 ('+message+')');
 }
 const reader=response.body.getReader(),decoder=new TextDecoder();
 let buffer='',result=null;
 const take=line=>{
  if(!line.trim())return;
  let event;try{event=JSON.parse(line);}catch{return;}
  if(event.type==='started')log('▶ AgentOS 대화 '+event.sessionId+' (모드 '+event.mode+')');
  else if(event.type==='tool.start')log('  ⚙ '+event.brief);
  else if(event.type==='retry')log('↻ 출력 스키마에 맞지 않아 다시 요청: '+event.errors.join(' · '));
  else if(event.type==='blocked')log('⏸ '+event.question.split('\n')[0]);
  else if(event.type==='error')throw new Error('AgentOS 오류: '+event.message);
  else if(event.type==='result'){const {type,...rest}=event;result=rest;}
 };
 for(;;){
  const {done,value}=await reader.read();
  if(value)buffer+=decoder.decode(value,{stream:true});
  for(let end=buffer.indexOf('\n');end>=0;end=buffer.indexOf('\n')){take(buffer.slice(0,end));buffer=buffer.slice(end+1);}
  if(done){take(buffer+decoder.decode());break;}
 }
 if(!result)throw new Error('AgentOS가 결과 없이 연결을 끊었습니다.');
 return result;
}

async function main(){
 if(!env.AGENTOS_URL)fail('agentos-url 입력이 필요합니다.');
 if(!env.AGENTOS_API_TOKEN)fail('agentos-token 입력이 필요합니다 (저장소 비밀값으로).');
 const number=await pullRequest(),repository=env.GITHUB_REPOSITORY;
 const task=(env.AGENTOS_TASK||'auto')==='auto'?(number?'review':'run'):env.AGENTOS_TASK;
 if(!['review','run'].includes(task))fail('task는 auto, review, run 중 하나입니다.');
 let prompt=(env.AGENTOS_PROMPT||'').trim(),truncated=false;
 if(task==='review'){
  if(!number||!repository)fail('review는 pull_request 이벤트(또는 PR 댓글)에서만 쓸 수 있습니다.');
  const pull=await github('GET','/repos/'+repository+'/pulls/'+number);
  let diff=await github('GET','/repos/'+repository+'/pulls/'+number,undefined,'application/vnd.github.v3.diff');
  const limit=int(env.AGENTOS_MAX_DIFF_CHARS,24000);
  if(diff.length>limit){diff=diff.slice(0,limit);truncated=true;}
  prompt=['GitHub 풀 리퀘스트를 코드 리뷰해 주세요. 버그, 보안 문제, 회귀 위험, 빠진 테스트를 찾고 파일과 줄을 짚어 한국어 Markdown으로 짧게 정리하세요. 문제가 없으면 없다고 하세요.',
   prompt?'추가 지시: '+prompt:'',
   '저장소: '+repository+' · PR #'+number+': '+String(pull.title??'').slice(0,200),
   truncated?'(diff가 길어 앞 '+limit+'자만 보냅니다.)':'',
   '<diff>\n'+diff+'\n</diff>'].filter(Boolean).join('\n\n');
 }
 if(!prompt)fail('prompt 입력이 필요합니다 (task run).');
 let outputSchema;
 if(env.AGENTOS_OUTPUT_SCHEMA){
  try{outputSchema=JSON.parse(await readFile(resolve(env.GITHUB_WORKSPACE||'.',env.AGENTOS_OUTPUT_SCHEMA),'utf8'));}
  catch(error){fail('output-schema 파일을 JSON으로 읽지 못했습니다: '+error.message);}
 }
 const body={prompt,maxTurns:int(env.AGENTOS_MAX_TURNS,30),title:(repository?repository+' ':'')+(number?'PR #'+number+' ':'')+(task==='review'?'리뷰':'실행'),
  ...env.AGENTOS_MODEL?{model:env.AGENTOS_MODEL}:{},...env.AGENTOS_EFFORT?{effort:env.AGENTOS_EFFORT}:{},...env.AGENTOS_MODE?{mode:env.AGENTOS_MODE}:{},
  ...env.AGENTOS_SESSION_ID?{sessionId:env.AGENTOS_SESSION_ID}:{},...outputSchema?{outputSchema}:{}};
 const result=await exec(body);
 log(result.ok?'✅ 완료 ('+result.turns+'턴)':'❌ '+result.status+(result.error?': '+result.error:''));
 const shown=result.output!==undefined?'```json\n'+JSON.stringify(result.output,null,2)+'\n```':result.text||'_(답이 비어 있습니다)_';
 const comment=[marker,'### 🤖 AgentOS '+(task==='review'?'리뷰':'실행'),'',
  result.ok?shown:'**'+result.status+'**: '+(result.error??'')+(result.text?'\n\n'+result.text:''),
  truncated?'\n> diff가 길어 일부만 검토했습니다.':'',
  '\n<sub>대화 '+result.sessionId+' · '+result.turns+'턴 · '+result.tokens.toLocaleString('en-US')+' 토큰</sub>'].join('\n');
 let commentUrl='';
 if(number&&repository&&env.AGENTOS_COMMENT!=='false'){
  // One comment per pull request: updated in place on the next run, so a busy PR does not collect a pile of them.
  const comments=await github('GET','/repos/'+repository+'/issues/'+number+'/comments?per_page=100');
  const mine=Array.isArray(comments)?comments.find(item=>typeof item.body==='string'&&item.body.startsWith(marker)):undefined;
  const posted=mine?await github('PATCH','/repos/'+repository+'/issues/comments/'+mine.id,{body:comment}):await github('POST','/repos/'+repository+'/issues/'+number+'/comments',{body:comment});
  commentUrl=posted.html_url??'';
  log('💬 '+(mine?'댓글을 고쳤습니다: ':'댓글을 달았습니다: ')+commentUrl);
 }
 if(env.GITHUB_STEP_SUMMARY)await appendFile(env.GITHUB_STEP_SUMMARY,comment.replace(marker,'')+'\n');
 await output('status',result.status);
 await output('result',result.text);
 await output('output',result.output===undefined?'':JSON.stringify(result.output));
 await output('session-id',result.sessionId);
 await output('exit-code',result.exitCode);
 await output('comment-url',commentUrl);
 if(!result.ok&&env.AGENTOS_FAIL_ON_ERROR!=='false')fail('AgentOS 실행이 '+result.status+'(으)로 끝났습니다'+(result.error?': '+result.error:''),result.exitCode||1);
}

main().catch(error=>fail(error instanceof Error?error.message:String(error)));
