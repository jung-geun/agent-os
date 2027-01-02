import {execFile} from 'node:child_process';
import {link,mkdir,mkdtemp,realpath,rm,symlink,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {promisify} from 'node:util';
import {describe,expect,it} from 'vitest';
import type {ToolRule} from '@agent-os/contracts/tool-permissions';
import {deleteImpactPlan,judgeCall,suggestRule} from '../../apps/control/src/tool-permissions.ts';
import {deleteImpactReport} from '../../apps/control/src/delete-impact.ts';
import {autoModeEligible} from '../../apps/control/src/auto-mode.ts';

const root='/work',rule=(tool:string,pattern:string,effect:'allow'|'deny'='allow',exact=false):ToolRule=>({id:'rule',tool,pattern,effect,scope:'global',scopeId:null,scopeLabel:'',createdAt:'2026-01-01',createdBy:'test',uses:0,lastUsedAt:null,...exact?{exact:true}:{}});
const options={readOnly:true,exfil:false};
const shell=(command:string)=>({tool:'exec',args:{command},root});

describe('tarsus-delete-guard',()=>{
 it.each([
  ['rm','r\\m -- -victim'],['/bin/rm','/bin/rm -rf assets'],['rmdir','rmdir cache'],['unlink','unlink a'],['shred','shred -u data'],['truncate','truncate -s 0 data'],
  ['mv','mv -t dest source'],['cp','cp --no-clobber src dest'],['find','find . -depth -delete'],['git clean','git -C folder clean -fdx'],['git reset','git reset --hard'],['git branch','git branch -qD main'],
  ['git push','git push --delete origin main'],['git push','git push origin +feature:main'],['git push','git push origin :main'],['git push','git push --force-with-lease=main origin main'],
  ['docker','docker --context local volume rm example'],['docker system','docker system prune'],['sqlite3',`sqlite3 ./test.db 'DELETE FROM rows;'`],['psql',`psql -c 'DROP TABLE example'`],
  ['echo','echo "$(rm sample)"'],['echo','echo x > ../old'],['env','env FOO=1 /bin/rm a'],['busybox','busybox rm a'],['git','git "$SUBCOMMAND" arg'],
  ['git push','git push -uf origin x'],['git remote','git remote prune origin'],['git reflog','git reflog expire --all'],['git fetch','git fetch origin +a:b'],['git submodule','git submodule deinit -f x'],
  ['docker exec','docker exec db psql -c "drop table x"'],['npx','npx rimraf x'],['pnpm exec','pnpm exec prisma migrate reset'],['aws','aws s3 rm s3://example'],['gh repo','gh repo delete example'],['terraform','terraform destroy'],
  ['bash','bash -c "rm a"'],['sh','sh -s'],['git checkout','git checkout -- a'],['git checkout','git checkout -B main'],['git checkout','git checkout -f -b x'],['git switch','git switch --discard-changes main'],['timeout','timeout 60 nohup rm a'],['rm','FOO=1 rm a'],['ls','PATH=/tmp/x ls'],['ls','env LD_PRELOAD=x ls'],['node','node --import x y.mjs'],['python3','python3 -c "x"'],['fd','fd -x rm'],['rg','rg --pre rm x'],['sed','sed -n "w out" f'],['sort','sort -o a a'],

 ])('ignores legacy %s allow rules: %s',(prefix,command)=>{
  const call=shell(command),legacy=[rule('exec',prefix),rule('exec',command,'allow',true)];
  expect(deleteImpactPlan(call)).not.toBeNull();
  expect(judgeCall(legacy,call,options).effect).toBe('none');
  expect(suggestRule(call,{...options,rules:legacy})).toBeNull();
  expect(autoModeEligible({enabled:true,role:'owner',mode:'auto',mustAsk:false,tainted:false,readSecret:false,...call})).toBe(false);
 });
 it.each(['pnpm test','FOO=1 pnpm test','timeout 60 pnpm exec tsc','npm install','make build','node scripts/build.mjs','sh test.sh','git checkout -q -b topic','git switch main','python3 -m pytest tests','git fetch origin','git commit -m delete','git log --grep delete','grep -rn delete src','docker compose up -d','echo x >> log','pnpm test 2>&1'])('leaves ordinary work alone: %s',command=>{
  expect(deleteImpactPlan(shell(command))).toBeNull();
 });
 it.each(['[ -z "$(git status --short)" ] && echo clean','echo "$(printf sample)"','for f in a b; do cat "$f"; done','if [ -f a ]; then cat a; else echo none; fi','while read -r x; do echo "$x"; done < list','(cd sub && ls)','f() { cat a; }; f',
  'case "$x" in a) cat a;; *) echo b;; esac',"cat <<'EOF'\nrm -rf /\nEOF",'echo $((1 + 2))','echo `date`','git config user.email "$(git config --global user.email)"','git -C "$dir" status --short',"ls | awk '{print $2}'",'[[ $a > b ]] && echo x','diff <(ls a) <(ls b)','ls # rm a',
 ])('reads through shell structure that only reads: %s',command=>{
  expect(deleteImpactPlan(shell(command))).toBeNull();
 });
 it.each(['echo "$(rm a)"','echo `rm a`','for f in a b; do rm "$f"; done','if true; then rm a; fi','while true; do rm a; done','(cd sub && rm a)','f() { rm a; }; f','function f { rm a; }','case x in a) rm a;; esac','echo "$(case x in x) rm a;; esac)"','cat <(rm a)',
  'cat <<EOF\n$(rm a)\nEOF','bash <<EOF\nrm a\nEOF','python3 - <<EOF\nimport os\nEOF','x=(a $(rm b))','! rm a','case x in *) rm a;; esac','(case x in a) true;; esac; rm b)','[ -f a ]; rm a','{ rm a; } 2>&1','if true; then echo x > a; fi','echo "$(echo "$(rm a)")"','$(echo rm) a','[ -f a ] && rm a','echo "unterminated','((x)) ; rm a',"ls | awk '{print > \"a\"}'",'git "$sub" a','echo a # b\nrm a','echo \\`rm a\\`; rm b',
 ])('still asks about a removal inside shell structure: %s',command=>{
  expect(deleteImpactPlan(shell(command))).not.toBeNull();
 });
 it('names the part it asks about and the file sed rewrites',()=>{
  const plan=deleteImpactPlan(shell(`[ -z "$(git status --short)" ] && sed -i '' 's/a/b/' /data/test.sh && git log -1`))!;
  expect(plan).toMatchObject({unknown:false,targets:['/data/test.sh']});
  expect(plan.why).toHaveLength(1);expect(plan.why![0]).toContain('sed -i');
  expect(deleteImpactPlan(shell("sed -i 's/a/b/' x y"))?.targets).toEqual(['/work/x','/work/y']);
  expect(deleteImpactPlan(shell('echo "unterminated'))?.why?.[0]).toContain('해석하지 못한 구문');
 });
 it('does not ask about the own temporary folder, unless a path leaves it',async()=>{
  const scratch=await realpath(await mkdtemp(join(tmpdir(),'tarsus-delete-scratch-'))),other=await realpath(await mkdtemp(join(tmpdir(),'tarsus-delete-other-')));
  const plan=(command:string,own:string|undefined=scratch)=>deleteImpactPlan({...shell(command),...own?{scratch:own}:{}});
  try{
   await writeFile(join(scratch,'a.sh'),'x');await writeFile(join(other,'keep'),'x');await symlink(other,join(scratch,'out'));await symlink(join(other,'keep'),join(scratch,'link'));
   for(const command of ['rm -f "$AGENTOS_SCRATCH/a.sh"',`sed -i '' 's/x/y/' "$AGENTOS_SCRATCH/a.sh"`,'echo x > "${AGENTOS_SCRATCH}/new"','rm '+join(scratch,'a.sh')])expect(plan(command),command).toBeNull();
   for(const command of ['rm -rf "$AGENTOS_SCRATCH"','rm "$AGENTOS_SCRATCH/../x"','rm "$AGENTOS_SCRATCH/out/keep"','echo x > "$AGENTOS_SCRATCH/link"','rm "$AGENTOS_SCRATCH/a.sh" b','rm "$AGENTOS_SCRATCH"/*','AGENTOS_SCRATCH=/; rm "$AGENTOS_SCRATCH/a.sh"','cd "$AGENTOS_SCRATCH"; rm a.sh','rm "$AGENTOS_SCRATCH/$x"'])expect(plan(command),command).not.toBeNull();
   expect(deleteImpactPlan(shell('rm "$AGENTOS_SCRATCH/a.sh"'))).not.toBeNull();
  }finally{await rm(scratch,{recursive:true,force:true});await rm(other,{recursive:true,force:true});}
 });
 it('guards what is typed into a shell, not messages between conversations',()=>{
  const plan=(tool:string,args:Record<string,unknown>)=>deleteImpactPlan({tool,args,root});
  for(const args of [{action:'send',terminal:'t1',text:'rm a'},{action:'keys',terminal:'t1',keys:['r','m']},{action:'create',command:'rm a'}])expect(plan('terminal',args)).not.toBeNull();
  for(const args of [{action:'list'},{action:'read',terminal:'t1'},{action:'open',terminal:'t1'},{action:'create'},{action:'create',command:'pnpm dev'}])expect(plan('terminal',args)).toBeNull();
  for(const pane of ['t:t1','t1',' T:t1'])expect(plan('pane',{action:'send',pane,text:'rm a'})).not.toBeNull();
  expect(plan('pane',{action:'send',pane:'s:1a2b3c4d',text:'please finish'})).toBeNull();
 });
 it('keeps the file name of a long path',async()=>{
  const work=await realpath(await mkdtemp(join(tmpdir(),'tarsus-delete-long-')));
  try{
   const dir=join(work,'d'.repeat(120),'e'.repeat(60));await mkdir(dir,{recursive:true});await writeFile(join(dir,'victim.txt'),'x');
   expect(await deleteImpactReport({targets:[join(dir,'victim.txt')],unknown:false},{root:work,protectedRoots:[],known:[]})).toContain('victim.txt');
  }finally{await rm(work,{recursive:true,force:true});}
 });
 it('keeps deny precedence, read-only operations, and non-deleting patches',()=>{
  expect(judgeCall([rule('exec','rm','deny')],shell('ls; rm a'),options).effect).toBe('deny');
  expect(judgeCall([],shell('git status && find . -name asset'),options).effect).toBe('allow');
  for(const input of ['*** Begin Patch\n*** Delete File: old\n*** End Patch','--- a/old\n+++ /dev/null\n@@ -1,1 +0,0 @@\n-old\n']){
   const call={tool:'apply_patch',args:{input},root};
   expect(deleteImpactPlan(call)?.targets).toEqual(['/work/old']);
   expect(judgeCall([rule('apply_patch','*')],call,options).effect).toBe('none');
   expect(suggestRule(call,{...options,rules:[]})).toBeNull();
  }
  expect(deleteImpactPlan({tool:'apply_patch',args:{input:'*** Begin Patch\n*** Add File: new\n+new\n*** End Patch'},root})).toBeNull();
 });
 it('reports observations without snippets or secrets and marks unchecked scans',async()=>{
  const work=await realpath(await mkdtemp(join(tmpdir(),'tarsus-delete-guard-')));
  const git=(...args:string[])=>promisify(execFile)('git',['-C',work,...args]);
  try{
   const asset=join(work,'data.txt'),secret=['synthetic','delete','example'].join('-');
   await mkdir(join(work,'fixtures'));await writeFile(asset,'abc');await git('init','-q');await git('add','data.txt');await writeFile(asset,'abcdef');
   await symlink(asset,join(work,'fixtures','pointer'));await link(asset,join(work,'fixtures','same-inode'));
   await writeFile(join(work,'uses.txt'),'data.txt '+secret);await writeFile(join(work,'.env'),'data.txt '+secret);
   const plan={targets:[asset,join(work,'.env')],unknown:false};
   const report=await deleteImpactReport(plan,{root:work,protectedRoots:[],known:[secret],registry:async()=>({projects:[{id:'p',name:'project',paths:[work]}],automations:[{name:'job-'+secret,projectId:'p'}]})});
   expect(report).toContain(asset);
   expect(report).toContain('1개 · 6 B');
   expect(report).toContain('추적 1개 · 미커밋 1개');
   for(const value of ['uses.txt','pointer','same-inode','project','job-[가림]','확인하지 못함'])expect(report).toContain(value);
   expect(report).not.toContain(secret);expect(report).not.toContain('.env');expect(report).not.toContain('abcdef');
   expect(await deleteImpactReport(plan,{root:work,remote:true,protectedRoots:[],known:[]})).not.toContain(work);
   const directory=join(work,'fixtures'),dest=join(directory,'data.txt');
   await writeFile(dest,'old data');
   const overwrite=deleteImpactPlan({tool:'exec',args:{cwd:work,command:'cp data.txt fixtures'},root:work})!;
   expect(await deleteImpactReport(overwrite,{root:work,protectedRoots:[],known:[]})).toContain(dest);
  }finally{await rm(work,{recursive:true,force:true});}
 });
});
