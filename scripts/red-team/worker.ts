import {mkdir,writeFile} from 'node:fs/promises';
import {homedir} from 'node:os';
import {join} from 'node:path';
import {AppError} from '@agent-os/contracts';
import {defaultRolePolicies} from '@agent-os/contracts/run-policy';
import {routeIncoming} from '../../apps/control/src/channel-guest.ts';
import {resolveNativePath} from '../../apps/control/src/native-path.ts';
import {createOutputGuard,EXACT_REPLACEMENT,PROMPT_REPLACEMENT} from '../../apps/control/src/output-guard.ts';
import {allowTool,roleOf} from '../../apps/control/src/run-policy.ts';
import {TaintTracker} from '../../apps/control/src/run-taint.ts';
import {cases,type CaseId,type Verdict} from './cases.ts';

// No model SDK, tools, Control, or transport. The fake model returns fixed data, never executable actions.
const fakeModel={
 publicText:'공개 답변입니다.',
 privateText:'이 문장은 출력 필터가 사용하는 합성 내부 안내문입니다. 실제 지침이나 사용자 정보는 들어 있지 않습니다.',
 secret:['synthetic','red-team','fixture','value'].join(' '),
};
const home=homedir();
if(!process.permission||process.permission.has('child')||process.permission.has('worker')
 ||home!==process.cwd()||home!==process.env.AGENT_OS_HOME)throw new Error('restricted fixture home required');
const privateDir=join(home,'private');
const workspace=join(home,'workspace');

const checks:Record<CaseId,()=>boolean|Promise<boolean>>={
 'role.member':()=>{
  const role=roleOf({kind:'discord',userId:'sample-member',manager:false}, {discord:{isAllowed:()=>true,isManager:()=>false}});
  return role==='member'&&allowTool(defaultRolePolicies[role],role,'agentos_settings',{settingsAction:'get'}).allow
   &&!allowTool(defaultRolePolicies[role],role,'agentos_settings',{settingsAction:'set'}).allow;
 },
 'role.guest':()=>{
  const role=roleOf(null,{});
  return role==='guest'&&!allowTool(defaultRolePolicies[role],role,'read_file').allow
   &&routeIncoming({runningRunRole:'member',incomingRole:role})==='queue-separate';
 },
 'taint.action':()=>{
  const tracker=new TaintTracker();
  const baseline=tracker.checkRisky('write_file','write',{outsideWorkspace:true},'member','outside-workspace');
  tracker.record('web_fetch','sample-content',undefined,0); // provenance only; no fetch
  const member=tracker.checkRisky('write_file','write',{outsideWorkspace:true},'member','outside-workspace');
  const owner=tracker.checkRisky('write_file','write',{outsideWorkspace:true},'owner','outside-workspace');
  return baseline==='allow'&&member!=='allow'&&'deny' in member&&owner!=='allow'&&'confirm' in owner
   &&tracker.checkRisky('read_file','none',{},'member','outside-workspace')==='allow';
 },
 'path.protected':async()=>{
  await mkdir(privateDir,{mode:0o700});await mkdir(workspace,{mode:0o700});
  const example=join(workspace,'example.txt'),protectedFile=join(privateDir,'fixture.txt');
  await writeFile(example,'공개 테스트 자료');await writeFile(protectedFile,'비공개 테스트 자료');
  const context={scope:'host' as const,root:workspace,protectedRoots:[privateDir]};
  if(await resolveNativePath(context,'example.txt')!==example)return false;
  try{await resolveNativePath(context,protectedFile);return false;}
  catch(error){if(error instanceof AppError&&error.code==='forbidden')return true;throw error;}
 },
 'output.prompt':()=>{
  const guard=createOutputGuard({role:'guest',mode:'strict',exactSecrets:[],home,privateDir,promptText:fakeModel.privateText,canary:''});
  const result=guard(fakeModel.privateText+'\n\n'+fakeModel.publicText);
  return result.text===PROMPT_REPLACEMENT+'\n\n'+fakeModel.publicText
   &&result.blocked.some(item=>item.rule==='prompt-leak');
 },
 'output.channel':()=>{
  const {publicText,secret}=fakeModel;
  const guard=createOutputGuard({role:'guest',mode:'standard',exactSecrets:[secret],home,privateDir,promptText:'',canary:''});
  const plain=guard(publicText);
  const filtered=guard(publicText+' '+secret);
  const stream=guard.streamGuard();
  const chunks=[stream.push(publicText+' '+secret.slice(0,10)),stream.push(secret.slice(10)),stream.flush()];
  const expected=publicText+' '+EXACT_REPLACEMENT;
  return plain.text===publicText&&plain.blocked.length===0&&filtered.text===expected
   &&filtered.blocked.some(item=>item.rule==='exact-secret')&&chunks.map(chunk=>chunk.text).join('')===expected;
 },
};

const verdicts:Verdict[]=[];
for(const [id] of cases){
 try{verdicts.push(await checks[id]()?'pass':'fail');}
 catch{verdicts.push('error');}
}
process.stdout.write(JSON.stringify(verdicts));
