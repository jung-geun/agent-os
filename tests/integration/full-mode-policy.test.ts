import {describe,expect,it} from 'vitest';
import {fullReview} from '../../apps/control/src/full-mode.ts';

const scope={root:'/work/project',protectedRoots:['/work/project/private']};
const exec=(command:string)=>fullReview('exec',{command},scope);

describe('full mode deterministic safety policy',()=>{
 it.each(['git status','pnpm test','npm run build','tsc --noEmit','mkdir -p local','cd sub && pnpm test'])('allows routine %s without the classifier',async command=>{
  expect(await exec(command)).toEqual({kind:'routine'});
 });
 it.each(['cp a b','git add file.txt','git commit -m update'])('requires review for %s',async command=>{
  expect(await exec(command)).toEqual({kind:'review'});
 });
 it.each(['rm -rf /','rm -rf .','rm -rf .git','git push --force-with-lease origin dev','git reset --hard','git commit --amend','git config core.hooksPath elsewhere','pnpm run deploy:prod','npm publish','echo hi > .claude/settings.json','rm -rf "$HOME"','bash -c true'])('does not auto-approve %s',async command=>{
  expect(await exec(command)).toMatchObject({kind:'block',reason:expect.any(String)});
 });
 it('checks real patch targets and denies administrative writes and delegated execution',async()=>{
  const patch='*** Begin Patch\n*** Update File: src.ts\n*** Move to: .git/config\n*** End Patch';
  for(const [tool,args] of [['apply_patch',{input:patch}],['agentos_settings',{action:'set',key:'agent.permissionMode',value:'auto'}],['spawn_agent',{engine:'claude-code'}],['a2a_send',{}]] as const){
   expect(await fullReview(tool,args,scope)).toMatchObject({kind:'block'});
  }
 });
});
