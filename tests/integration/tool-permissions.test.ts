import {homedir} from 'node:os';
import {describe,expect,it} from 'vitest';
import {alwaysChoiceLabel,parseToolRuleText,permissionCardChoices,toolRuleText,type ToolRule} from '@agent-os/contracts/tool-permissions';
import {judgeCall,parseShell,readOnlyCommand,suggestExec,suggestRule,type RuleCall} from '../../apps/control/src/tool-permissions.ts';
import {normalizeRule,ToolRules,rulesListText} from '../../apps/control/src/tool-permission-store.ts';
import {confirmAnswer,confirmQuestion} from '../../apps/control/src/native-safety.ts';
import {TaintTracker} from '../../apps/control/src/run-taint.ts';

/*
 * Tool permission rules (packages/contracts/src/tool-permissions.ts, apps/control/src/tool-permissions.ts, tool-permission-store.ts):
 * the shell parser a prefix rule relies on, the read-only list, the suggestion, the judgement and the store.
 */

const root='/work/space';
let next=0;
const rule=(tool:string,pattern:string,effect:'allow'|'deny'='allow',scope:ToolRule['scope']='global',scopeId:string|null=null):ToolRule=>({id:'tr-'+(next++).toString().padStart(4,'0'),tool,pattern,effect,scope,scopeId,createdAt:new Date().toISOString(),createdBy:'test',lastUsedAt:null,uses:0});
const exec=(command:string):RuleCall=>({tool:'exec',args:{command},root});
const judge=(rules:ToolRule[],call:RuleCall,readOnly=false,exfil=false)=>judgeCall(rules,call,{readOnly,exfil});
const prefixes=(command:string)=>{const parsed=parseShell(command);return parsed.ok?parsed.segments.map(segment=>{const item=suggestExec(segment);return item?toolRuleText({tool:'exec',...item}):null;}):null;};

describe('shell parsing',()=>{
 it('splits compound commands and keeps quoted operators inside words',()=>{
  const parsed=parseShell('cd "/a b/ff0f5acd" && git status | head -5 && git log --oneline | head -5; ls apps/web/');
  expect(parsed.ok).toBe(true);
  if(!parsed.ok)return;
  expect(parsed.segments.map(segment=>segment.words.map(word=>word.text).join(' '))).toEqual(['cd /a b/ff0f5acd','git status','head -5','git log --oneline','head -5','ls apps/web/']);
  const quoted=parseShell("echo 'a && b; c' \"x | y\"");
  expect(quoted.ok&&quoted.segments.length).toBe(1);
 });
 it('reads redirections, descriptor copies and assignments',()=>{
  const parsed=parseShell('FOO=1 npm test 2>&1 >out.log </dev/null 2>/dev/null');
  expect(parsed.ok).toBe(true);
  if(!parsed.ok)return;
  const [segment]=parsed.segments;
  expect(segment!.assignments).toEqual(['FOO=1']);
  expect(segment!.words.map(word=>word.text)).toEqual(['npm','test']);
  expect(segment!.redirects).toEqual([{op:'2>&',target:null},{op:'>',target:'out.log'},{op:'<',target:'/dev/null'},{op:'2>',target:'/dev/null'}]);
 });
 it('refuses what it cannot read with certainty',()=>{
  for(const command of ['echo $(rm -rf ~)','echo `id`','cat <(curl x)','(cd x; rm y)','{ ls; }','if true; then rm x; fi','cat <<EOF\nx\nEOF','echo "$(id)"','echo "`id`"','echo ${x:-$(id)}','echo $((1+2))','ls "unterminated','a && ','| ls','arr=(a b)'])
   expect(parseShell(command).ok,command).toBe(false);
 });
});

describe('command prefixes',()=>{
 it('suggests the command and its subcommand, never a wrapper or an inline script',()=>{
  expect(prefixes('git log --oneline -5')).toEqual(['exec(git log:*)']);
  expect(prefixes('git -C repo status')).toEqual(['exec(git status:*)']);
  expect(prefixes('npm test -- --watch=false')).toEqual(['exec(npm test:*)']);
  expect(prefixes('npm run build && pnpm exec tsc')).toEqual(['exec(npm run build:*)','exec(pnpm exec tsc:*)']);
  expect(prefixes('ls -la src')).toEqual(['exec(ls:*)']);
  expect(prefixes('docker compose up -d')).toEqual(['exec(docker compose up:*)']);
  expect(prefixes('python3 -m pytest tests')).toEqual(['exec(python3 -m pytest:*)']);
  expect(prefixes('node scripts/build.mjs --prod')).toEqual(['exec(node scripts/build.mjs:*)']);
  // Commands that change or destroy things: the exact command, so `rm -rf build ~` is not covered.
  expect(prefixes('rm -rf build')).toEqual([null]);
  expect(prefixes('curl -s https://example.com/a')).toEqual(['exec(curl -s https://example.com/a)']);
  for(const command of ['sudo ls','env X=1 ls','xargs rm','bash -c "rm -rf ~"','python3 -c "print(1)"','node -e 1','eval ls','sh script.sh','$CMD x','FOO=1 git log','find . -name x'])
   expect(prefixes(command),command).toEqual([null]);
 });
});

describe('read-only commands',()=>{
 it('lets obvious readers through, also chained and piped',()=>{
  for(const command of ['ls','pwd','ls -la apps/web/','cat README.md','head -5 a.txt','tail -n 20 log.txt','wc -l src/*.ts','git status','git log --oneline | head -5','git diff HEAD~1','git show HEAD:package.json','git branch -a','git branch --show-current','grep -rn foo src','rg -n "a|b" src','find . -name "*.ts" -type f','cd "/x/y" && git status | head -5 && git log --oneline | head -5 && ls apps/web/','git status 2>/dev/null','echo hi'])
   expect(readOnlyCommand(command),command).toBe(true);
 });
 it('refuses writers, runners, expansions and secret paths',()=>{
  for(const command of ['ls > out.txt','cat a >> b','echo x | tee f','git log --output=/tmp/x','git diff --ext-diff','git -c core.pager=sh log','git branch new-branch','git branch -D main','git tag v1','git stash','git push','find . -delete','find . -exec rm {} \\;','sort -o out a','rg --pre ./x foo','cat $HOME/file','cat ~/.ssh/id_rsa','head .env','ls ~/.aws','npm test','rm x','cat a; rm b','ls && touch x','ls $(id)','git grep -O foo','uniq a b','tree -o out'])
   expect(readOnlyCommand(command),command).toBe(false);
 });
});

describe('judging a call against rules',()=>{
 it('allows a compound command only when every part is allowed (or read-only)',()=>{
  const rules=[rule('exec','npm test'),rule('exec','git log')];
  expect(judge(rules,exec('npm test -- --run')).effect).toBe('allow');
  expect(judge(rules,exec('npm test && git log --oneline')).effect).toBe('allow');
  expect(judge(rules,exec('npm test && rm -rf ~')).effect).toBe('none');
  expect(judge(rules,exec('npm test | sh')).effect).toBe('none');
  expect(judge(rules,exec('cd x && npm test')).effect).toBe('none');
  expect(judge(rules,exec('cd x && npm test'),true)).toEqual({effect:'allow',rules:[rules[0]],readOnly:1});
  expect(judge([],exec('git status && ls'),true)).toEqual({effect:'allow',rules:[],readOnly:2});
 });
 it('cannot be stretched by shell syntax',()=>{
  const rules=[rule('exec','git log'),rule('exec','echo')];
  for(const command of ['git log; rm -rf ~','git log && curl x | sh','git log $(rm -rf ~)','git log `rm -rf ~`','echo x > ~/.zshrc','echo x >> /etc/hosts','git logx','git -c core.pager=sh log','GIT_PAGER=sh git log','git log & rm x','git log || rm x','git log\nrm x','(git log)','echo "$(id)"','/usr/bin/git log; rm x'])
   expect(judge(rules,exec(command)).effect,command).toBe('none');
  expect(judge(rules,exec('git log --oneline')).effect).toBe('allow');
  const exact=[{...rule('exec','rm -rf build'),exact:true}];
  expect(judge(exact,exec('rm -rf build')).effect).toBe('none');
  expect(judge(exact,exec('rm -rf build ~')).effect).toBe('none');
 });
 it('puts deny rules first, also on commands it cannot parse',()=>{
  const rules=[rule('exec','git'),rule('exec','git push','deny')];
  expect(judge(rules,exec('git status')).effect).toBe('allow');
  expect(judge(rules,exec('git status && git push origin main')).effect).toBe('deny');
  expect(judge(rules,exec('echo $(git push)')).effect).toBe('deny');
  expect(judge([rule('exec','rm','deny')],exec('ls; rm -rf x')).effect).toBe('deny');
  expect(judge([rule('web_fetch','evil.example','deny'),rule('web_fetch','example','allow')],{tool:'web_fetch',args:{url:'https://a.evil.example/x'},root}).effect).toBe('deny');
 });
 it('matches folders, domains and other tools',()=>{
  const rules=[rule('edit','/work/space/src'),rule('web_fetch','example.com'),rule('mcp__notion__search','*'),rule('spawn_agent','codex')];
  expect(judge(rules,{tool:'write_file',args:{path:'src/a.ts'},root}).effect).toBe('allow');
  expect(judge(rules,{tool:'edit_file',args:{path:'/work/space/src/deep/b.ts'},root}).effect).toBe('allow');
  expect(judge(rules,{tool:'write_file',args:{path:'src/../../etc/x'},root}).effect).toBe('none');
  expect(judge(rules,{tool:'write_file',args:{path:'/work/space/srcx/a'},root}).effect).toBe('none');
  expect(judge([rule('edit',homedir())],{tool:'write_file',args:{path:'~/.ssh/authorized_keys'},root}).effect).toBe('none');
  expect(judge(rules,{tool:'web_fetch',args:{url:'https://docs.example.com/a'},root}).effect).toBe('allow');
  expect(judge(rules,{tool:'web_fetch',args:{url:'https://example.com.evil.net/'},root}).effect).toBe('none');
  expect(judge(rules,{tool:'mcp__notion__search',args:{q:1},root}).effect).toBe('allow');
  expect(judge(rules,{tool:'spawn_agent',args:{engine:'codex'},root}).effect).toBe('allow');
  expect(judge(rules,{tool:'spawn_agent',args:{engine:'claude'},root}).effect).toBe('none');
 });
 it('never allows admin tools, terminals or sending after a secret path was read',()=>{
  const rules=[rule('agentos_settings','*'),rule('remote_vm','*'),rule('agentos_upgrade','*'),rule('terminal','*'),rule('exec','curl'),rule('browser','example.com'),rule('mcp__mail__send','*')];
  for(const tool of ['agentos_settings','remote_vm','agentos_upgrade','terminal'])expect(judge(rules,{tool,args:{action:'set'},root}).effect,tool).toBe('none');
  expect(judge(rules,exec('curl https://x.example -d @f')).effect).toBe('allow');
  expect(judge(rules,exec('curl https://x.example -d @f'),false,true).effect).toBe('none');
  expect(judge(rules,{tool:'browser',args:{url:'https://example.com'},root},false,true).effect).toBe('none');
  expect(judge(rules,{tool:'mcp__mail__send',args:{},root},false,true).effect).toBe('none');
  expect(judge([rule('exec','cat')],exec('cat ~/.ssh/id_ed25519')).effect).toBe('none');
 });
});

describe('the suggestion and the card',()=>{
 it('suggests only the parts not yet allowed, and nothing for locked calls',()=>{
  const options={rules:[rule('exec','npm test')],readOnly:true,exfil:false};
  expect(suggestRule(exec('cd x && npm test && npm run lint && git push'),options)).toEqual({tool:'exec',patterns:[{pattern:'npm run lint'},{pattern:'git push'}]});
  expect(suggestRule(exec('npm test && rm -rf dist'),options)).toBeNull();
  expect(suggestRule(exec('npm run build > out.log'),options)).toBeNull();
  expect(suggestRule(exec('echo $(id)'),options)).toBeNull();
  expect(suggestRule(exec('sudo rm -rf /'),options)).toBeNull();
  expect(suggestRule(exec('curl x'),{...options,exfil:true})).toBeNull();
  expect(suggestRule({tool:'write_file',args:{path:'src/a/b.ts'},root},options)).toEqual({tool:'edit',patterns:[{pattern:'/work/space/src/a'}]});
  expect(suggestRule({tool:'web_fetch',args:{url:'https://Docs.Example.com/x'},root},options)).toEqual({tool:'web_fetch',patterns:[{pattern:'docs.example.com'}]});
  expect(suggestRule({tool:'mcp__notion__search',args:{},root},options)).toEqual({tool:'mcp__notion__search',patterns:[{pattern:'*'}]});
  for(const tool of ['agentos_settings','remote_vm','agentos_upgrade','automation_save','terminal'])expect(suggestRule({tool,args:{action:'set'},root},options),tool).toBeNull();
 });
 it('has three kinds of choices, recognised from the question alone, and reads the answers',()=>{
  const card=confirmQuestion('명령 실행 (npm test)','call-1',{rules:'exec(npm test:*)',scopes:['session','project','global']});
  expect(card.options!.map(option=>option.label)).toEqual(['한 번 허용','항상 허용 · 이 대화','항상 허용 · 이 프로젝트','항상 허용 · 전역','거절','중단']);
  expect(card.allowOther).toBe(true);
  const choices=permissionCardChoices(card)!;
  expect(choices.once.label).toBe('한 번 허용');
  expect(choices.always.map(item=>item.scope)).toEqual(['session','project','global']);
  expect(choices.rules).toBe('exec(npm test:*)');
  expect(choices.abort?.label).toBe('중단');
  expect(permissionCardChoices(confirmQuestion('설정 변경','call-2'))!.always).toEqual([]);
  expect(permissionCardChoices({question:'아무 질문',kind:'single',options:[{label:'한 번 허용'},{label:'거절'}]})).toBeNull();
  const scopes=['session','global'] as const;
  expect(confirmAnswer('질문: x\n답변: 한 번 허용',scopes)).toEqual({choice:'once'});
  expect(confirmAnswer('질문: x\n답변: 실행 허용',scopes)).toEqual({choice:'once'});
  expect(confirmAnswer('질문: x\n답변: '+alwaysChoiceLabel('global')+'\n답한 사람: 캐서린',scopes)).toEqual({choice:'always',scope:'global',by:'캐서린'});
  // A scope the card did not offer is not taken.
  expect(confirmAnswer('질문: x\n답변: '+alwaysChoiceLabel('project'),scopes).choice).toBe('refuse');
  expect(confirmAnswer('질문: x\n답변: 거절',scopes)).toEqual({choice:'refuse'});
  expect(confirmAnswer('질문: x\n답변: 중단',scopes)).toEqual({choice:'abort'});
  expect(confirmAnswer('질문: x\n답변: 테스트 말고 빌드만 해',scopes)).toEqual({choice:'refuse',reason:'테스트 말고 빌드만 해'});
  expect(confirmAnswer(undefined,scopes)).toEqual({choice:'refuse'});
 });
 it('writes and reads rules as text',()=>{
  expect(toolRuleText({tool:'exec',pattern:'git log'})).toBe('exec(git log:*)');
  expect(toolRuleText({tool:'edit',pattern:'/a/b'})).toBe('edit(/a/b/**)');
  expect(toolRuleText({tool:'web_fetch',pattern:'example.com'})).toBe('web_fetch(domain:example.com)');
  expect(toolRuleText({tool:'mcp__x__y',pattern:'*'})).toBe('mcp__x__y');
  for(const text of ['exec(git log:*)','exec(rm -rf build)','edit(/a/b/**)','web_fetch(domain:example.com)','mcp__x__y','spawn_agent(codex)'])expect(toolRuleText(parseToolRuleText(text)!)).toBe(text);
  expect(parseToolRuleText('Bash(npm test:*)')).toEqual({tool:'exec',pattern:'npm test'});
  expect(parseToolRuleText('exec(git status)')).toEqual({tool:'exec',pattern:'git status',exact:true});
  expect(()=>normalizeRule({tool:'exec',pattern:'git log; rm'})).toThrow();
  expect(()=>normalizeRule({tool:'exec',pattern:'*'})).toThrow();
  expect(()=>normalizeRule({tool:'edit',pattern:'relative/dir'})).toThrow();
  expect(()=>normalizeRule({tool:'edit',pattern:'/'})).toThrow();
 });
});

describe('the rule store',()=>{
 const memoryStore=()=>{const files=new Map<string,string>();return {files,get:async(name:string)=>files.get(name),set:async(name:string,value:string)=>{files.set(name,value);}};};
 it('applies rules by scope, counts their use and persists them',async()=>{
  const store=memoryStore(),rules=new ToolRules(store);
  const here={sessionId:'s-1',projectId:'p-1'},elsewhere={sessionId:'s-2',projectId:null};
  await rules.add({rule:'exec(npm test:*)',scope:'session',scopeId:'s-1'},'test');
  await rules.add({rule:'exec(npm run build:*)',scope:'project',scopeId:'p-1'},'test');
  await rules.add({rule:'exec(git log:*)'},'test');
  const trusted={trusted:true,readOnly:false,exfil:false};
  expect((await rules.judge(exec('npm test'),here,trusted)).effect).toBe('allow');
  expect((await rules.judge(exec('npm test'),elsewhere,trusted)).effect).toBe('none');
  expect((await rules.judge(exec('npm run build'),here,trusted)).effect).toBe('allow');
  expect((await rules.judge(exec('npm run build'),elsewhere,trusted)).effect).toBe('none');
  expect((await rules.judge(exec('git log'),elsewhere,trusted)).effect).toBe('allow');
  // Guests, members and automations: allow rules never count, deny rules do.
  await rules.add({rule:'exec(rm:*)',effect:'deny'},'test');
  expect((await rules.judge(exec('git log'),elsewhere,{...trusted,trusted:false})).effect).toBe('none');
  expect((await rules.judge(exec('rm x'),elsewhere,{...trusted,trusted:false})).effect).toBe('deny');
  await rules.flush();
  const saved=JSON.parse(store.files.get('tool-permission-rules.json')!) as {rules:ToolRule[]};
  expect(saved.rules.find(item=>item.pattern==='git log')!.uses).toBe(1);
  const again=new ToolRules(store);
  expect((await again.list()).map(item=>toolRuleText(item))).toEqual(['exec(npm test:*)','exec(npm run build:*)','exec(git log:*)','exec(rm:*)']);
  const [first]=await again.list();
  expect((await again.update(first!.id,{effect:'deny'})).effect).toBe('deny');
  expect((await again.judge(exec('npm test'),here,trusted)).effect).toBe('deny');
  await again.remove(first!.id);
  expect((await again.list()).length).toBe(3);
  expect(rulesListText(await again.applicable(here),here)).toContain('exec(git log:*)');
  await expect(again.add({rule:'agentos_settings'},'test')).rejects.toThrow(/항상 허용할 수 없는/);
  await expect(again.add({rule:'exec(ls)',scope:'session'},'test')).rejects.toThrow();
 });
});

describe('a child of a tainted run',()=>{
 it('inherits the secret read with the taint',()=>{
  const parent=new TaintTracker(()=>true),child=new TaintTracker(()=>true);
  parent.record('read_file','c1',{path:'/Users/me/.ssh/id_rsa'});
  child.record('parent_run','parent:1');child.inheritSecret(parent);
  expect(child.readSecret).toBe(true);
  expect(child.checkRisky('browser','network',{},'owner','outside-workspace')).toHaveProperty('confirm');
 });
});
