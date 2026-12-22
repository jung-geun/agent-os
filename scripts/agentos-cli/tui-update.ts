import {join} from 'node:path';
import {PrivateStore} from '../../apps/control/src/config.ts';
import {PackageUpdateWatcher} from '../../apps/control/src/package-update.ts';
import {availableReleases,keptReleases,type AvailableRelease,type KeptRelease,type KeptReleases} from '../../apps/control/src/update-service.ts';
import type {Tone} from './text.ts';
import type {Modals} from './tui-app.ts';

/*
 * `/update [rollback [X]]` of the agent TUI (docs/tui.md): the same choice as 설정 › 업데이트 — the newest releases with their notes and
 * the kept releases to go back to — then the very `agentos update apply|rollback --version X --yes` the screen starts (the watcher's
 * operate: one at a time, its own process, result in <home>/update/state.json). The TUI runs as the installation owner on this machine,
 * so it reads <home> directly instead of the owner-only web routes (the CLI token covers /api/cli only).
 * Nothing here weakens the update path: draining runs, the health check and the automatic way back are `agentos update`'s.
 */

export interface UpdateCommandDeps {
 home:string;modal:Modals;
 aside(text:string,tone?:Tone):void;
 /** Tests: what would start `agentos update`. */
 watcher?:Pick<PackageUpdateWatcher,'applies'|'operate'|'operation'>;
 kept?:(home:string)=>Promise<KeptReleases>;
 releases?:(home:string)=>Promise<{items:AvailableRelease[]}|null>;
}

interface Choice {version:string;kind:'apply'|'rollback';down:boolean;notes:string|null;kept:KeptRelease|undefined}

/** Picks what to offer: every installable release of the list, then kept releases the list does not show. */
export function updateChoices(list:readonly AvailableRelease[],kept:KeptReleases):Choice[]{
 const keptOf=(version:string)=>kept.items.find(item=>item.version===version);
 const choices:Choice[]=[];
 for(const item of list){
  if(item.current||!item.installable)continue;
  const entry=keptOf(item.version);
  choices.push({version:item.version,kind:!item.newer&&entry?'rollback':'apply',down:!item.newer,notes:item.notes,kept:entry});
 }
 for(const item of kept.items)if(!item.current&&!choices.some(choice=>choice.version===item.version))choices.push({version:item.version,kind:'rollback',down:true,notes:null,kept:item});
 return choices;
}

const blockedReason=(choice:Choice)=>choice.down&&choice.kept?.compat&&!choice.kept.compat.ok?choice.kept.compat.reason??'DB 호환 불가':null;

export async function updateCommand(args:string,deps:UpdateCommandDeps):Promise<void>{
 const watcher=deps.watcher??new PackageUpdateWatcher({home:deps.home,store:new PrivateStore(join(deps.home,'private'))});
 if(!watcher.applies){deps.aside('이 설치는 agentos update 로 업데이트하지 않습니다(소스·컨테이너). 웹 콘솔의 설정 › 업데이트를 쓰세요.','warn');return;}
 const running=await watcher.operation().catch(()=>null);
 if(running?.running){deps.aside(running.version+(running.kind==='rollback'?'(으)로 되돌리기':' 설치')+' 진행 중입니다. 끝나면 agentos update status 로 결과를 보세요.','warn');return;}
 const [word,wanted]=args.trim().split(/\s+/);
 const kept=await (deps.kept??keptReleases)(deps.home);
 const current=kept.current??'지금 버전';
 let choices:Choice[];
 if(word==='rollback'){
  const version=wanted||kept.rollbackTarget;
  const entry=version?kept.items.find(item=>item.version===version&&!item.current):undefined;
  if(!version||!entry){deps.aside(version?version+'은(는) 보관된 이전 릴리스가 아닙니다. /update 목록에서 고르세요.':'되돌릴 수 있는 보관된 이전 릴리스가 없습니다.','error');return;}
  choices=[{version,kind:'rollback',down:true,notes:null,kept:entry}];
 }else if(word&&word!=='list'){deps.aside('쓰는 법: /update (목록에서 골라 설치·되돌리기) · /update rollback [버전]','warn');return;}
 else{
  const list=await (deps.releases??(home=>availableReleases({home,limit:8})))(deps.home).catch(error=>{deps.aside('릴리스 목록을 읽지 못했습니다(보관된 릴리스만 보여 줍니다): '+(error instanceof Error?error.message.split('\n')[0]:String(error)),'warn');return null;});
  choices=updateChoices(list?.items??[],kept);
  if(!choices.length){deps.aside('설치하거나 되돌릴 다른 버전이 없습니다. 지금 버전: '+current+'.');return;}
 }
 let choice=choices[0]!;
 if(choices.length>1||word!=='rollback'){
  const picked=await deps.modal.choose({title:'AgentOS 업데이트 · 지금 '+current,body:['버전을 고르면 변경 내용과 함께 확인을 묻습니다. 자동 업데이트 설정: agentos settings set update.auto …'],
   items:choices.map(item=>({label:item.version+' — '+(item.down?(item.kind==='rollback'?'되돌리기(보관됨)':'이 버전으로 내리기'):'설치'),detail:blockedReason(item)?'불가: '+blockedReason(item):item.kept?.previous?'바로 전 버전':item.down?'':'새 버전'}))});
  if(picked===null)return;
  choice=choices[picked]!;
 }
 const blocked=blockedReason(choice);
 if(blocked){deps.aside(choice.version+'(으)로 되돌릴 수 없습니다: '+blocked+' — 이 버전은 지금 DB를 읽지 못할 수 있습니다(터미널에서 agentos update rollback --version '+choice.version+' --force 로만 강행).','error');return;}
 const notes=(choice.notes??'').split('\n').filter(line=>line.trim()).slice(0,12);
 const body=[current+' → '+choice.version+(choice.down?' 이전 버전으로 되돌립니다.':' 설치합니다.'),
  '진행 중인 에이전트 작업은 지금 버전에서 끝까지 마무리하고 새 요청부터 '+choice.version+'(이)가 받습니다(무중단). 무중단 전환을 쓸 수 없는 설치에서 작업이 진행 중이면 멈추지 않고 미룹니다. 헬스 확인에 실패하면 자동으로 '+current+'(으)로 돌아옵니다.',
  ...choice.down?['DB 마이그레이션은 되돌리지 않습니다. 전환 전에 DB 스냅샷을 남깁니다(private/update-backups).']:[],
  ...notes.length?['','변경 내용:',...notes]:[]];
 const ok=await deps.modal.confirm({title:choice.version+(choice.down?' 되돌리기':' 설치'),body,action:choice.down?'되돌리기':'설치',...choice.down?{word:choice.version}:{}});
 if(!ok)return;
 try{
  await watcher.operate(choice.kind,choice.version);
  deps.aside((choice.down?choice.version+'(으)로 되돌리기':choice.version+' 설치')+'를 시작했습니다. 이 TUI 연결이 잠시 끊길 수 있습니다. 결과: agentos update status · 로그: <홈>/update/apply.log','info');
 }catch(error){deps.aside('시작하지 못했습니다: '+(error instanceof Error?error.message:String(error)),'error');}
}
