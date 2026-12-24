import {createInterface} from 'node:readline/promises';
import {autoModeBlockedLabel,autoModeByLabel,autoModeDefaults,AutoModeBlocked,AutoModeCritique,AutoModeDraft,autoModeSections,AutoModeView,autoModeWarning} from '@agent-os/contracts/auto-mode';
import type {CliIo} from '../agentos.ts';
import {ControlClient} from './client.ts';
import {commandArgs} from './argv.ts';

/*
 * `agentos auto-mode`: the classifier of the auto permission mode (docs/auto-mode.md) from the terminal, through /api/cli/auto-mode.
 *   defaults [--label 이름] · config · critique · reset [--yes] · setup [--cwd 폴더] [--yes] · blocked · approve ID · add 목록 문장
 * `defaults` needs no running AgentOS. There is no switch here: it is turned on in 설정 or with /permissions auto on.
 */
const usage='사용법: agentos auto-mode defaults [--label 이름] | config | critique | reset [--yes] | setup [--cwd 폴더] [--yes] | blocked [--json] | approve ID | add environment|allow|soft_deny|hard_deny 문장';
const base='/api/cli/auto-mode';
/** Yes only from a person at a terminal. */
async function agreed(question:string,yes:boolean,io:CliIo):Promise<boolean>{
 if(yes)return true;
 if(!process.stdin.isTTY){io.err('터미널이 아니라 물어볼 수 없습니다. 내용을 확인했으면 --yes를 붙이세요.');return false;}
 const line=createInterface({input:process.stdin,output:process.stderr});
 try{return /^(y|yes|예|네)$/i.test((await line.question(question+' [y/N] ')).trim());}finally{line.close();}
}

export async function autoModeCliCommand(argv:readonly string[],{home,io,confirm=agreed}:{home:string;io:CliIo;confirm?:typeof agreed}):Promise<number>{
 const {args,take,flag}=commandArgs(argv);
 for(let index=args.length-1;index>=0;index--)if(args[index]!.startsWith('--home='))args.splice(index,1);
 const json=flag('--json'),yes=flag('--yes'),label=take('--label'),cwd=take('--cwd'),[action='',...rest]=args;
 const print=(value:unknown)=>io.out(JSON.stringify(value,null,2));
 if(action==='defaults'&&!rest.length){print(autoModeByLabel(autoModeDefaults,label));return 0;}
 if(!['config','critique','reset','setup','blocked','approve','add'].includes(action)){io.err(usage);return 2;}
 const {client}=await ControlClient.forHome(home);
 switch(action){
  case 'config':{
   const view=await client.call('GET',base,AutoModeView);
   print({...autoModeByLabel(view.effective,label),classifyAllShell:view.settings.classifyAllShell,enabled:view.settings.enabled});
   if(view.problem)io.err('⚠ '+view.problem);
   return 0;
  }
  case 'critique':{
   const result=await client.call('POST',base+'/critique',AutoModeCritique,{});
   if(json)print(result);
   else io.out([...result.notes.map(note=>'- '+note),...result.review?['',result.review+(result.model?'\n('+result.model+')':'')]:[],...result.problem?['',result.problem]:[]].join('\n').trim());
   return 0;
  }
  case 'reset':{
   const {settings}=await client.call('GET',base,AutoModeView),own=autoModeSections.filter(section=>settings[section]);
   io.err('지울 것: '+([...own.map(section=>section+' '+settings[section]!.length+'항목'),...settings.classifyAllShell?['classifyAllShell']:[],...settings.enabled?['켜짐 상태(꺼집니다)']:[]].join(', ')||'없음 (이미 기본값)'));
   if(!await confirm('자동 모드 분류기 설정을 기본값으로 되돌릴까요?',yes,io))return 1;
   await client.call('POST',base+'/reset',AutoModeView,{});io.out('기본값으로 되돌렸습니다. 분류기는 꺼져 있습니다.');
   return 0;
  }
  case 'setup':{
   const draft=await client.call('POST',base+'/setup',AutoModeDraft,cwd?{cwd}:{});
   io.out('환경 초안 (아직 저장하지 않음)\n'+(draft.entries.map(item=>'- '+item).join('\n')||'(찾은 것이 없습니다)')+'\n읽은 것: '+draft.read.join(', '));
   if(!draft.entries.length||!await confirm('이 항목을 환경 목록에 더할까요?',yes,io))return draft.entries.length?1:0;
   await client.call('POST',base+'/setup/'+draft.id+'/accept',AutoModeView,{});io.out('더했습니다. '+autoModeWarning);
   return 0;
  }
  case 'blocked':{
   const {blocked}=await client.call('GET',base,AutoModeView);
   if(json)print(blocked);else io.out(blocked.map(item=>[item.id,item.at.slice(0,16).split('T').join(' '),item.tool,autoModeBlockedLabel(item),item.state==='blocked'?'':item.state==='approved'?'승인함':'다시 실행함'].filter(Boolean).join('  ')+'\n  '+item.reason+'\n    '+item.call.input.split('\n').join('\n    ')).join('\n')||'최근에 막은 호출이 없습니다.');
   return 0;
  }
  case 'approve':{
   if(rest.length!==1){io.err('사용법: agentos auto-mode approve ID');return 2;}
   const item=await client.call('POST',base+'/blocked/'+encodeURIComponent(rest[0]!)+'/approve',AutoModeBlocked,{});
   io.out('한 번 승인했습니다: '+item.tool+' ('+item.id+'). 에이전트에게 다시 시도하라고 알렸습니다.');
   return 0;
  }
  default:{
   const [section,...words]=rest,text=words.join(' ').trim();
   if(!section||!text){io.err(usage);return 2;}
   await client.call('POST',base+'/entries',AutoModeView,{section,text});io.out(section+' 목록에 더했습니다.');
   return 0;
  }
 }
}
