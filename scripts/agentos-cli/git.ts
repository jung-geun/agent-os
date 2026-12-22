import {z} from 'zod';
import {GitHostKeys,GitSourceList,GitSourceView,gitSourceKindInfo,gitSourceKinds,type GitSourceKind} from '@agent-os/contracts/git-sources';
import type {CliIo} from '../agentos.ts';
import {ControlClient} from './client.ts';

/*
 * `agentos git`: 설정 › Git 소스 from the terminal (apps/control/src/git-sources*.ts, docs/git-sources.md), through the CLI routes
 * (/api/cli/git-sources*, owner CLI token on the loopback). A token is never an argument (shell history, `ps`): --token-stdin reads it
 * from standard input, --token-ref stores a reference (keychain:…, op://…, env:NAME, file:/path), and a terminal is asked without echo.
 */
const usage=[
 '사용법: agentos git [list] [--json]',
 '       agentos git add 종류 [--name 이름] [--host https://주소] [--token-stdin | --token-ref 참조] [--username 이름]',
 '                       [--ssh [--key-path 파일] [--ssh-user git] [--ssh-port 22] [--host-key SHA256:…]]',
 '                       [--scope org/repo]… [--protect 브랜치]… [--no-protect] [--dev-hosts] [--insecure-http] [--ca 파일]',
 '         종류: '+gitSourceKinds.join(' | '),
 '       agentos git host-keys 호스트 [--port 22]       SSH 호스트 키 지문 (고정 전에 제공자 공개 지문과 비교)',
 '       agentos git pin ID SHA256:…                    확인한 호스트 키 고정',
 '       agentos git test ID [--repo 저장소주소]          연결 시험 (토큰 API · ssh · git ls-remote)',
 '       agentos git token ID [--token-stdin | --token-ref 참조]   토큰 교체',
 '       agentos git key ID                             SSH 키 다시 만들기 (새 공개 키 출력)',
 '       agentos git set ID [--scope …]… [--protect …]… [--no-protect] [--dev-hosts | --no-dev-hosts]',
 '       agentos git rm ID [--yes]',
].join('\n');
const Removed=z.object({removed:z.literal(true),id:z.string()}).loose();
const Key=z.object({publicKey:z.string(),fingerprint:z.string()}).loose();

export function sourcesTable(items:readonly GitSourceView[]):string[]{
 if(!items.length)return ['등록한 Git 소스가 없습니다. agentos git add github --token-stdin < 토큰파일 처럼 추가하세요.'];
 return items.map(item=>[item.id,item.name,item.kindLabel,item.host,item.method==='token'?'토큰'+(item.tokenRef?'(참조)':''):'SSH',item.usable?'사용 가능':'준비 안 됨: '+(item.problem??''),
  '저장소 '+(item.scopes.length?item.scopes.join(','):'전부'),'보호 '+(item.protectedBranches.join(',')||'없음'),item.allowDevHosts?'개발 컴퓨터 포함':'',
  item.status?(item.status.ok?'시험 성공':'시험 실패')+(item.status.login?' ('+item.status.login+')':''):''].filter(Boolean).join('  '));
}
export function sourceDetail(item:GitSourceView):string[]{
 return [...sourcesTable([item]),...item.ssh?.publicKey?['공개 키 (호스트에 등록하세요):',item.ssh.publicKey]:[],...item.ssh&&!item.ssh.hostKeyFingerprint?['호스트 키를 고정하세요: agentos git host-keys '+item.ssh.hostname+' --port '+item.ssh.port+' → agentos git pin '+item.id+' SHA256:…']:[],
  ...item.status?.error?['시험: '+item.status.error]:[]];
}

/** A token without echo from a terminal, or the first line of piped standard input. */
async function readToken(fromStdin:boolean,io:CliIo):Promise<string>{
 const input=process.stdin;
 if(fromStdin||!input.isTTY){const chunks:Buffer[]=[];for await(const chunk of input)chunks.push(chunk as Buffer);return Buffer.concat(chunks).toString('utf8').split(/\r?\n/)[0]!.trim();}
 io.err('토큰 (입력이 보이지 않습니다): ');
 return new Promise((resolve,reject)=>{
  let value='';input.setRawMode(true);input.resume();
  const done=(result:string|null)=>{input.setRawMode(false);input.pause();input.off('data',onData);io.err('');if(result===null)reject(new Error('취소했습니다.'));else resolve(result.trim());};
  const onData=(chunk:Buffer)=>{for(const char of chunk.toString('utf8')){if(char==='\r'||char==='\n')return done(value);if(char==='\u0003')return done(null);if(char==='\u007f'){value=value.slice(0,-1);continue;}if(char>=' ')value+=char;}};
  input.on('data',onData);
 });
}

export async function gitCommand(argv:readonly string[],{home,io}:{home:string;io:CliIo}):Promise<number>{
 const args=[...argv];
 const homeIndex=args.indexOf('--home');if(homeIndex>=0)args.splice(homeIndex,2);
 for(let index=args.length-1;index>=0;index--)if(args[index]!.startsWith('--home='))args.splice(index,1);
 const takeAll=(name:string)=>{const values:string[]=[];for(let index=args.indexOf(name);index>=0;index=args.indexOf(name)){const value=args[index+1];if(value===undefined||value.startsWith('--'))throw new Error(name+' 뒤에 값이 필요합니다.');values.push(value);args.splice(index,2);}return values;};
 const take=(name:string)=>takeAll(name).at(-1);
 const flag=(name:string)=>{const index=args.indexOf(name);if(index<0)return false;args.splice(index,1);return true;};
 if(args.includes('--token'))throw new Error('토큰을 명령줄 인수로 넣지 마세요(셸 기록·ps에 남습니다). --token-stdin 이나 --token-ref 를 쓰세요.');
 const json=flag('--json');
 const [action='list',...rest]=args;
 if(action==='help'||action==='--help'||action==='-h'){io.out(usage);return 0;}
 const {client}=await ControlClient.forHome(home);
 const base='/api/cli/git-sources',at=(id:string)=>base+'/'+encodeURIComponent(id);
 const show=(item:GitSourceView)=>{io.out(json?JSON.stringify(item,null,2):sourceDetail(item).join('\n'));return 0;};
 const tokenFrom=async(stdin:boolean,ref:string|undefined)=>ref??await readToken(stdin,io);
 if(action==='list'||action==='ls'){
  const list=await client.call('GET',base,GitSourceList);
  if(json){io.out(JSON.stringify(list,null,2));return 0;}
  io.out([...sourcesTable(list.items),...list.recent.length?['','최근 사용:',...list.recent.slice(0,10).map(entry=>[entry.at.slice(0,19).replace('T',' '),entry.source??'?',entry.operation??entry.action,entry.path??'',entry.outcome,entry.reason??''].filter(Boolean).join('  '))]:[]].join('\n'));
  return 0;
 }
 if(action==='add'){
  const [kind]=rest;
  if(!kind||!(gitSourceKinds as readonly string[]).includes(kind)){io.err(usage);return 2;}
  const info=gitSourceKindInfo[kind as GitSourceKind],ssh=flag('--ssh');
  const body:Record<string,unknown>={kind,method:ssh?'ssh':'token',name:take('--name')??info.label};
  const host=take('--host');if(host)body.host=host;else if(!info.host){io.err(info.label+'은(는) --host 가 필요합니다.');return 2;}
  const scopes=takeAll('--scope'),protect=takeAll('--protect');
  if(scopes.length)body.scopes=scopes;
  if(flag('--no-protect'))body.protectedBranches=[];else if(protect.length)body.protectedBranches=protect;
  if(flag('--dev-hosts'))body.allowDevHosts=true;
  if(flag('--insecure-http'))body.allowInsecureHttp=true;
  const ca=take('--ca');if(ca)body.caBundle=ca;
  const username=take('--username');if(username)body.username=username;
  if(ssh){
   const keyPath=take('--key-path');body.keySource=keyPath?'path':'generated';if(keyPath)body.keyPath=keyPath;
   const user=take('--ssh-user');if(user)body.sshUser=user;
   const port=take('--ssh-port');if(port)body.sshPort=Number(port);
   const hostKey=take('--host-key');if(hostKey)body.confirmHostKey=hostKey;
  }else body.token=await tokenFrom(flag('--token-stdin'),take('--token-ref'));
  return show(await client.call('POST',base,GitSourceView,body));
 }
 if(action==='host-keys'){
  const [host]=rest;if(!host){io.err(usage);return 2;}
  const port=take('--port');
  const keys=await client.call('POST',base+'/host-keys',GitHostKeys,{host,...port?{port:Number(port)}:{}});
  io.out(json?JSON.stringify(keys,null,2):[keys.hostname+':'+keys.port,...keys.keys.map(key=>'  '+key.type+'  '+key.fingerprint)].join('\n'));
  return 0;
 }
 const [id]=rest;
 if(!id){io.err(usage);return 2;}
 if(action==='pin'){const fingerprint=rest[1];if(!fingerprint){io.err(usage);return 2;}return show(await client.call('PATCH',at(id),GitSourceView,{confirmHostKey:fingerprint}));}
 if(action==='test'){const repo=take('--repo');return show(await client.call('POST',at(id)+'/test',GitSourceView,repo?{repo}:{}));}
 if(action==='token')return show(await client.call('POST',at(id)+'/token',GitSourceView,{token:await tokenFrom(flag('--token-stdin'),take('--token-ref'))}));
 if(action==='key'){const key=await client.call('POST',at(id)+'/key',Key,{});io.out(json?JSON.stringify(key,null,2):['새 공개 키 (호스트에 다시 등록하세요):',key.publicKey,key.fingerprint].join('\n'));return 0;}
 if(action==='set'){
  const body:Record<string,unknown>={};const scopes=takeAll('--scope'),protect=takeAll('--protect');
  if(scopes.length)body.scopes=scopes;if(flag('--no-protect'))body.protectedBranches=[];else if(protect.length)body.protectedBranches=protect;
  if(flag('--dev-hosts'))body.allowDevHosts=true;if(flag('--no-dev-hosts'))body.allowDevHosts=false;
  return show(await client.call('PATCH',at(id),GitSourceView,body));
 }
 if(action==='rm'||action==='remove'){
  if(!flag('--yes')&&!flag('-y')){io.err(id+'을(를) 지우려면 --yes 를 붙이세요. 저장된 토큰과 AgentOS가 만든 키도 함께 지워집니다.');return 2;}
  await client.call('DELETE',at(id),Removed);io.out(id+' 삭제했습니다.');return 0;
 }
 io.err(usage);return 2;
}
