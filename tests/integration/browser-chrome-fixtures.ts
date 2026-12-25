import {mkdtemp,readFile,writeFile,chmod} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

/** A 2x3 PNG header: enough for the signature and IHDR checks. */
export const pngBase64=Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10,0,0,0,13]),Buffer.from('IHDR'),Buffer.from([0,0,0,2,0,0,0,3]),Buffer.from([8,6,0,0,0])]).toString('base64');

/**
 * Fake Chrome: answers /json/version on 127.0.0.1 and writes DevToolsActivePort into --user-data-dir, like Chrome does.
 * `chrome-mode` in its directory = "exit" makes it quit at once (a profile already open elsewhere).
 */
const fakeChrome=`
import {createServer} from 'node:http';
import {appendFileSync,readFileSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
const dir=process.env.FAKE_DIR??new URL('.',import.meta.url).pathname;
const args=process.argv.slice(2);
appendFileSync(join(dir,'chrome-calls.jsonl'),JSON.stringify({args,env:Object.keys(process.env).sort()})+'\\n');
let mode='';try{mode=readFileSync(join(dir,'chrome-mode'),'utf8').trim();}catch{}
if(mode==='exit')process.exit(0);
const value=name=>args.find(arg=>arg.startsWith(name+'='))?.slice(name.length+1);
const profile=value('--user-data-dir'),headless=args.includes('--headless=new');
const server=createServer((request,response)=>{
 if(request.url==='/json/version'){response.setHeader('content-type','application/json');response.end(JSON.stringify({Browser:'Chrome/156.0',['User-Agent']:headless?'Mozilla/5.0 HeadlessChrome/156.0':'Mozilla/5.0 Chrome/156.0'}));return;}
 response.statusCode=404;response.end();
});
server.listen(Number(value('--remote-debugging-port')??0),'127.0.0.1',()=>{writeFileSync(join(profile,'DevToolsActivePort'),server.address().port+'\\n/devtools/browser/fake\\n');});
process.on('SIGTERM',()=>{appendFileSync(join(dir,'chrome-calls.jsonl'),JSON.stringify({event:'SIGTERM'})+'\\n');process.exit(0);});
`;

/** Fake agent-browser: records argv and stdin, answers batch commands with canned JSON in agent-browser's shape. */
const fakeAgentBrowser=`
import {appendFileSync,readFileSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
const dir=new URL('.',import.meta.url).pathname;
const argv=process.argv.slice(2);
const stdin=argv.includes('batch')?readFileSync(0,'utf8'):'';
appendFileSync(join(dir,'ab-calls.jsonl'),JSON.stringify({argv,stdin,env:Object.keys(process.env).sort(),config:process.env.AGENT_BROWSER_CONFIG??null})+'\\n');
if(argv[0]==='--version'){console.log('agent-browser 0.45.0');process.exit(0);}
if(argv[0]==='skills'){console.log(argv[1]==='list'?'core  Core agent-browser usage guide':'---\\nname: core\\n---\\n# agent-browser core\\nagent-browser open <url>; snapshot -i; click @e3'+(argv.includes('--full')?'\\n## Full reference':''));process.exit(0);}
const statePath=join(dir,'ab-state.json');
let state={url:'about:blank',title:''};try{state=JSON.parse(readFileSync(statePath,'utf8'));}catch{}
const save=()=>writeFileSync(statePath,JSON.stringify(state));
const lifecycle={launched:false,reused:true};
const out=[];
for(const [index,command] of JSON.parse(stdin).entries()){
 const [name,...rest]=command;let result,error=null;
 if(name==='tab'&&rest[0]==='list')result={tabs:[{tabId:'t1',title:state.title,url:state.url,active:true,type:'page',targetId:'X'}]};
 else if(name==='tab'&&rest[0]==='new'){state={url:rest[1],title:'Example'};save();result={tabId:'t2',url:rest[1]};}
 else if(name==='open'){state={url:rest[0],title:'Example'};save();result={url:rest[0],title:'Example',targetId:'X'};}
 else if(name==='get'&&rest[0]==='url')result={url:state.url};
 else if(name==='get'&&rest[0]==='title')result={title:state.title};
 else if(name==='get')result={[rest[0]]:'value of '+rest[1]};
 else if(name==='snapshot')result={origin:state.url,refs:{},snapshot:'- heading "Example" [level=1, ref=e1]\\n- link "Docs \\\\"guide\\\\"" [ref=e2, url=https://docs.other.org/guide]\\n- link "Home" [ref=e3, url=https://example.com/]\\n- button "Go" [ref=e4]'};
 else if(name==='screenshot'){writeFileSync(rest.at(-1),Buffer.from('${pngBase64}','base64'));result={path:rest.at(-1)};}
 else if(name==='click'&&rest[0]==='@e99')error='Unknown ref: e99';
 else if(name==='click'&&rest[0]==='@e98')error='Cannot connect to http://127.0.0.1:'+argv[argv.indexOf('--cdp')+1]+'/json/version';
 else if(name==='scroll'&&rest[1]==='4999'){await new Promise(resolve=>setTimeout(resolve,10000));result={scrolled:true};}
 else if(name==='read')result={content:'# Example\\n\\n'+'Hello world. '.repeat(10),finalUrl:state.url,url:state.url};
 else result={done:name};
 out.push(error?{index,success:false,result:null,error}:{index,success:true,result:{...result,lifecycle},error:null});
 if(error)break;
}
console.log(JSON.stringify(out));
process.exit(out.some(item=>!item.success)?1:0);
`;

export interface FakeTools{dir:string;chrome:string;agentBrowser:string;calls():Promise<{argv:string[];stdin:string;env:string[];config:string|null}[]>;chromeCalls():Promise<{args?:string[];env?:string[];event?:string}[]>;batches():Promise<string[][][]>;setPage(url:string,title?:string):Promise<void>;setChromeMode(mode:string):Promise<void>}
/** Writes both fakes behind /bin/sh wrappers (the node path may contain spaces, which a shebang cannot). */
export async function fakeTools():Promise<FakeTools>{
 const dir=await mkdtemp(join(tmpdir(),'aos-chrome-fake-'));
 const wrap=async(name:string,script:string)=>{
  await writeFile(join(dir,name+'.mjs'),script);
  const path=join(dir,name);
  await writeFile(path,'#!/bin/sh\nexec "'+process.execPath+'" "'+join(dir,name+'.mjs')+'" "$@"\n');
  await chmod(path,0o755);
  return path;
 };
 const lines=async(file:string)=>(await readFile(join(dir,file),'utf8').catch(()=>'')).split('\n').filter(Boolean).map(line=>JSON.parse(line));
 const tools:FakeTools={
  dir,chrome:await wrap('fake-chrome',fakeChrome),agentBrowser:await wrap('fake-agent-browser',fakeAgentBrowser),
  calls:()=>lines('ab-calls.jsonl'),chromeCalls:()=>lines('chrome-calls.jsonl'),
  batches:async()=>(await tools.calls()).filter(call=>call.argv.includes('batch')).map(call=>JSON.parse(call.stdin)),
  setPage:async(url,title='')=>{await writeFile(join(dir,'ab-state.json'),JSON.stringify({url,title}));},
  setChromeMode:async mode=>{await writeFile(join(dir,'chrome-mode'),mode);},
 };
 return tools;
}
