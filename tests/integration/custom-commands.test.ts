import {mkdir,mkdtemp,rm,symlink,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname,join} from 'node:path';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import {
 commandLimitAllows,commandLimitHidden,discoverCommands,expandMessage,listCommands,parseAllowedTools,parseFrontmatter,splitArguments,substituteArguments,
 type CommandLimit,type CommandSources,
} from '../../apps/control/src/custom-commands.ts';
import {toolRisk} from '../../apps/control/src/run-policy.ts';

describe('custom commands: files, formats, expansion',()=>{
 let base:string,home:string,work:string,sources:CommandSources;
 const put=async(path:string,text:string)=>{await mkdir(dirname(path),{recursive:true});await writeFile(path,text);};
 beforeEach(async()=>{
  base=await mkdtemp(join(tmpdir(),'custom-commands-'));home=join(base,'home');work=join(base,'work');
  await mkdir(home,{recursive:true});await mkdir(work,{recursive:true});
  sources={home,workspaceRoot:work,skills:()=>[{name:'pdf-tools',description:'PDF를 다룹니다'}]};
 });
 afterEach(async()=>{await rm(base,{recursive:true,force:true});});

 it('reads Claude Code frontmatter and finds commands in every place, sub folders as namespaces',async()=>{
  await put(join(work,'.claude/commands/review.md'),'---\ndescription: "코드 검토"\nargument-hint: [파일]\nallowed-tools: Read, Bash(git diff:*), Bash(git status)\nmodel: sonnet\n---\n$ARGUMENTS 를 검토하세요.\n');
  await put(join(work,'.claude/commands/frontend/component.md'),'컴포넌트를 만드세요\n두번째 줄');
  await put(join(work,'.agents/commands/ship.md'),'# 배포\n배포하세요');
  await put(join(work,'.codex/prompts/fix.md'),'---\ndescription: 고치기\n---\n고치세요 $1');
  await put(join(home,'commands/notes.md'),'---\nallowed-tools:\n  - Read\n  - Write\n---\n메모');
  const {commands,warnings}=await discoverCommands(sources);
  expect(warnings).toEqual([]);
  expect(commands.map(item=>item.name).sort()).toEqual(['fix','frontend:component','notes','review','ship']);
  const review=commands.find(item=>item.name==='review')!;
  expect(review).toMatchObject({description:'코드 검토',argumentHint:'[파일]',model:'sonnet',scope:'project',origin:'claude',allowedTools:['Read','Bash(git diff:*)','Bash(git status)']});
  expect(commands.find(item=>item.name==='frontend:component')!.description).toBe('컴포넌트를 만드세요');
  expect(commands.find(item=>item.name==='ship')).toMatchObject({description:'배포',origin:'agentos'});
  expect(commands.find(item=>item.name==='fix')).toMatchObject({origin:'codex',aliases:['prompts:fix']});
  expect(commands.find(item=>item.name==='notes')).toMatchObject({scope:'global',allowedTools:['Read','Write']});
 });

 it('lets a project command win over a global one, the first project folder win, and a built-in name win over any file (with a warning)',async()=>{
  await put(join(home,'commands/same.md'),'전역');
  await put(join(work,'.claude/commands/same.md'),'프로젝트 claude');
  await put(join(work,'.agents/commands/same.md'),'프로젝트 agents');
  await put(join(work,'.claude/commands/model.md'),'가로채기');
  await put(join(home,'commands/skill.md'),'가로채기');
  await put(join(work,'.claude/commands/bad name.md'),'x');
  const {commands,warnings}=await discoverCommands(sources);
  expect(commands.find(item=>item.name==='same')!.body).toBe('프로젝트 agents');
  expect(commands.some(item=>item.name==='model'||item.name==='skill')).toBe(false);
  expect(warnings.filter(item=>item.includes('내장 명령과 이름이 같아'))).toHaveLength(2);
  expect(warnings.some(item=>item.includes('bad name.md'))).toBe(true);
  // A built-in command name in a message is never expanded: Control answers it.
  expect((await expandMessage('/model',sources)).command).toBeUndefined();
 });

 it('skips links and oversized files',async()=>{
  await mkdir(join(work,'.claude/commands'),{recursive:true});
  await put(join(base,'elsewhere.md'),'밖의 파일');
  await symlink(join(base,'elsewhere.md'),join(work,'.claude/commands/link.md'));
  await put(join(work,'.claude/commands/big.md'),'x'.repeat(70*1024));
  const {commands,warnings}=await discoverCommands(sources);
  expect(commands).toEqual([]);
  expect(warnings.some(item=>item.includes('big.md'))).toBe(true);
 });

 it('parses frontmatter forms and shell-like arguments',()=>{
  expect(parseFrontmatter('---\r\ndescription: a\r\nargument-hint: "<x> [y]"\r\n---\r\nbody')).toEqual({data:{description:'a','argument-hint':'<x> [y]'},body:'body'});
  expect(parseFrontmatter('no frontmatter\n---\nx')).toEqual({data:{},body:'no frontmatter\n---\nx'});
  expect(splitArguments('a "b c" \'d e\' it\'s "open')).toEqual(['a','b c','d e',"it's",'"open']);
  expect(splitArguments('say "the \\"fast\\" path"')).toEqual(['say','the "fast" path']);
 });

 it('fills $ARGUMENTS, $1, $@, ${@:2}, ${1:-default}, named $FILE and $$ like Claude Code, Codex and pi templates',()=>{
  const fill=(text:string,args:string)=>substituteArguments(text,args).text;
  expect(fill('A=$ARGUMENTS|1=$1|2=$2|9=$9|',"x \"y z\" w")).toBe('A=x "y z" w|1=x|2=y z|9=|');
  expect(fill('$@ / ${@:2} / ${@:2:1}','a b c')).toBe('a b c / b c / b');
  expect(fill('${1:-빈값} ${2:-기본}','한 ')).toBe('한 기본');
  expect(fill('$FILE and $HOME and $$5','FILE=a.ts x')).toBe('a.ts and $HOME and $5');
  expect(fill('$ARGUMENTS[1]','a b')).toBe('b');
  expect(substituteArguments('no placeholder','x').used).toBe(false);
  // Text an argument brings in is not read again as a placeholder.
  expect(fill('$1 $2','$2 z')).toBe('$2 z');
 });

 it('expands a command: header, arguments, ARGUMENTS fallback, @file inside the work folder only',async()=>{
  await put(join(work,'.claude/commands/review.md'),'---\ndescription: d\n---\n$1 를 검토. 규칙은 @docs/rules.md 와 @../outside.txt 와 @.env 와 a@b.c');
  await put(join(work,'.claude/commands/plain.md'),'그냥 해');
  await put(join(work,'docs/rules.md'),'규칙 내용');
  await put(join(work,'.env'),'SECRET=1');
  await put(join(base,'outside.txt'),'밖');
  const out=await expandMessage('/review src/a.ts',sources);
  expect(out.command).toBe('review');
  expect(out.message).toContain('[/review 명령 · .claude/commands/review.md]');
  expect(out.message).toContain('src/a.ts 를 검토');
  expect(out.message).toContain('@docs/rules.md\n```\n규칙 내용\n```');
  expect(out.message).not.toContain('SECRET');expect(out.message).not.toContain('밖\n');
  expect(out.warnings.join('\n')).toContain('@../outside.txt: 작업 폴더 밖');
  expect(out.warnings.join('\n')).toContain('@.env: 비밀');
  expect((await expandMessage('/plain 인자 둘',sources)).message).toContain('ARGUMENTS: 인자 둘');
  // An argument cannot pull a file in; an unknown name or a path is an ordinary message.
  expect((await expandMessage('/plain @docs/rules.md',sources)).message).not.toContain('규칙 내용');
  expect(await expandMessage('/etc/hosts',sources)).toMatchObject({message:'/etc/hosts',limit:null});
  expect(await expandMessage('/nothing x',sources)).toMatchObject({message:'/nothing x',limit:null});
  expect((await expandMessage('/prompts:plain',sources)).command).toBeUndefined();
 });

 it('turns ! commands into a run-with-exec instruction, quoting arguments; project commands are guarded, global ones are not',async()=>{
  await put(join(work,'.claude/commands/log.md'),'로그: !`git log -n 3 -- $1`\n```!\nnpm test\n```');
  await put(join(home,'commands/mine.md'),'상태: !`git status`');
  const project=await expandMessage('/log "a; rm -rf x"',sources);
  expect(project.message).toContain('⟦명령 1 출력⟧');
  expect(project.message).toContain("1. `git log -n 3 -- 'a; rm -rf x'`");
  expect(project.message).toContain('2. `npm test`');
  expect(project.message).toContain('exec 도구로 그대로 실행');
  expect(project.limit).toMatchObject({restrict:false,guarded:["git log -n 3 -- 'a; rm -rf x'",'npm test'],guardedFrom:'.claude/commands/log.md'});
  const global=await expandMessage('/mine',sources);
  expect(global.limit).toBeNull();
  expect(global.message).toContain('1. `git status`');
 });

 it('maps allowed-tools to AgentOS tools and only ever narrows a run',()=>{
  expect(parseAllowedTools(['Read','Edit','Bash(git diff:*)','Bash(git status)','mcp__notion','Task'])).toEqual({tools:['edit_file','exec','mcp__notion','spawn_agent','resume_agent','cancel_agent','wait_agent','list_agents'],bash:['git diff:*','git status']});
  expect(parseAllowedTools(['Bash'])).toEqual({tools:['exec'],bash:null});
  expect(parseAllowedTools(['Bash','Bash(git:*)']).bash).toBeNull();
  expect(parseAllowedTools(['Read'])).toEqual({tools:[],bash:null});
  const limit=(entries:string[]):CommandLimit=>({command:'x',restrict:true,...parseAllowedTools(entries),guarded:[],guardedFrom:''});
  const names=['read_file','list_dir','todo_write','memory_remember','write_file','edit_file','exec','terminal','browser','mcp__notion__search','mcp__other__x','spawn_agent','agentos_settings'];
  expect([...commandLimitHidden(limit(['Read']),names,toolRisk)].sort()).toEqual(['agentos_settings','browser','edit_file','exec','mcp__notion__search','mcp__other__x','spawn_agent','terminal','write_file']);
  expect([...commandLimitHidden(limit(['Edit','mcp__notion']),names,toolRisk)].sort()).toEqual(['agentos_settings','browser','exec','mcp__other__x','spawn_agent','terminal','write_file']);
  expect(commandLimitHidden({...limit(['Read']),restrict:false},names,toolRisk).size).toBe(0);
  const bash=limit(['Bash(git diff:*)','Bash(git status)']);
  const exec=(command:string)=>commandLimitAllows(bash,'exec',{command},toolRisk).allow;
  expect([exec('git diff HEAD~1'),exec('git diff'),exec('git status'),exec('git status -s'),exec('git diff && git status')]).toEqual([true,true,true,false,true]);
  expect([exec('git diff; rm -rf x'),exec('git diff $(rm x)'),exec('git diff > x'),exec('git difftool'),exec('rm x'),exec('')]).toEqual([false,false,false,false,false,false]);
  expect(commandLimitAllows(bash,'write_file',{path:'a'},toolRisk)).toMatchObject({allow:false});
  expect(commandLimitAllows(bash,'read_file',{path:'a'},toolRisk)).toEqual({allow:true});
  expect(commandLimitAllows(limit(['Bash']),'exec',{command:'anything'},toolRisk)).toEqual({allow:true});
  expect(commandLimitAllows(limit(['Read']),'exec',{command:'ls'},toolRisk)).toMatchObject({allow:false});
 });

 it('expands /skill:name for a known skill and refuses an unknown one',async()=>{
  const out=await expandMessage('/skill:pdf-tools report.pdf 추출',sources);
  expect(out.message).toContain('skill_read({"name":"pdf-tools"})');
  expect(out.message).toContain('사용자 요청: report.pdf 추출');
  expect((await expandMessage('/skill:pdf-tools',sources)).message).not.toContain('사용자 요청');
  await expect(expandMessage('/skill:nope',sources)).rejects.toMatchObject({status:404,message:expect.stringContaining('pdf-tools')});
 });

 it('lists commands and skills for the "/" list and the Library, with where the file is',async()=>{
  await put(join(work,'.claude/commands/review.md'),'---\ndescription: 검토\nargument-hint: <파일>\n---\nx');
  await put(join(home,'commands/notes.md'),'메모');
  const {commands}=await listCommands(sources);
  expect(commands.map(item=>[item.name,item.kind,item.scope,item.displayPath])).toEqual([
   ['review','command','project','.claude/commands/review.md'],['notes','command','global','<home>/commands/notes.md'],['skill:pdf-tools','skill','skill','스킬 pdf-tools'],
  ]);
  expect(commands[0]).toMatchObject({description:'검토',argumentHint:'<파일>'});
 });
});
