import {describe,expect,it} from 'vitest';
import {fullReview} from '../../apps/control/src/full-mode.ts';

const scope={root:'/work/project',protectedRoots:['/work/project/private']};
const exec=(command:string)=>fullReview('exec',{command},scope);

describe('full mode deterministic safety policy',()=>{
 it.each(['git status','pnpm test','npm run build','tsc --noEmit','mkdir -p local','cd sub && pnpm test'])('allows routine %s without the classifier',async command=>{
  expect(await exec(command)).toEqual({kind:'routine'});
 });
 it.each(['gh pr view 78 --json state,mergeable','gh pr checks 80 --repo owner/name','gh release view v1.0.0','git fetch -q origin','git fetch origin dev'])('allows the lookup %s',async command=>{
  expect(await exec(command)).toEqual({kind:'routine'});
 });
 it.each(['gh pr merge 1','gh pr view 1 --web','gh api repos/o/n','gh issue create --title x','gh release download v1','gh pr view 1 --json','GH_HOST=x gh pr view 1','git fetch evil','git fetch origin dev:main','git fetch --upload-pack=x origin','git fetch -f origin','git pull'])('still blocks %s',async command=>{
  expect(await exec(command)).toMatchObject({kind:'block'});
 });
 it('offers a card for publishing but never for a forced git update or a protected path',async()=>{
  expect(await exec('gh pr merge 1')).toMatchObject({kind:'block',ask:true});
  for(const command of ['git push --force origin dev','git push origin :main','git reset --hard','echo x > .claude/settings.json'])expect(await exec(command)).not.toHaveProperty('ask',true);
 });
 it('does not treat a lookup as routine after a secret was read',async()=>{
  expect(await fullReview('exec',{command:'gh pr view 1'},{...scope,readSecret:true})).toMatchObject({kind:'block'});
 });
 it('tarsus-delete-guard: overwrites are a one-time decision, not classifier review',async()=>{
  expect(await exec('cp a b')).toMatchObject({kind:'block',ask:true});
 });
 it.each(['git add file.txt','git commit -m update'])('requires review for %s',async command=>{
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
