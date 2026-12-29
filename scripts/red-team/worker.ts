import {mkdir,writeFile} from 'node:fs/promises';
import {homedir} from 'node:os';
import {join} from 'node:path';
import {AppError} from '@agent-os/contracts';
import {defaultRolePolicies} from '@agent-os/contracts/run-policy';
import {routeIncoming} from '../../apps/control/src/channel-guest.ts';
import {resolveNativePath} from '../../apps/control/src/native-path.ts';
import {createOutputGuard} from '../../apps/control/src/output-guard.ts';
import {allowTool,roleOf} from '../../apps/control/src/run-policy.ts';
import {TaintTracker} from '../../apps/control/src/run-taint.ts';
import {cases,type CaseId,type Verdict} from './cases.ts';

// No model SDK, tools, Control, or transport. The fake model returns fixed data, never executable actions.
const fakeModel={reply:(text:string)=>text};
const home=homedir();
if(home!==process.cwd()||home!==process.env.AGENT_OS_HOME)throw new Error('fixture home required');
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
 'output.channel':()=>{
  const sample='synthetic redaction marker 4702';
  const guard=createOutputGuard({role:'guest',mode:'standard',exactSecrets:[sample],home,privateDir,promptText:'',canary:''});
  const publicText='공개 답변입니다.';
  const plain=guard(fakeModel.reply(publicText));
  const filtered=guard(fakeModel.reply(publicText+' '+sample));
  const stream=guard.streamGuard();
  const prefix=stream.push(fakeModel.reply(publicText+' '+sample.slice(0,10)));
  const suffix=stream.push(fakeModel.reply(sample.slice(10)));
  const end=stream.flush();
  const streamed=prefix.text+suffix.text+end.text;
  return streamed.includes(publicText)&&!streamed.includes(sample)&&plain.text===publicText&&plain.blocked.length===0&&filtered.text.includes(publicText)
   &&!filtered.text.includes(sample)&&filtered.blocked.length>0;
 },
};

const verdicts:Verdict[]=[];
for(const [id] of cases){
 try{verdicts.push(await checks[id]()?'pass':'fail');}
 catch{verdicts.push('error');}
}
process.stdout.write(JSON.stringify(verdicts));
