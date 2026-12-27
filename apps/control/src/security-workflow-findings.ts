import type {SecuritySeverity} from '@agent-os/contracts/security-check';
import {coverKey,fingerprint,type FindingInput} from './security-findings.ts';
import type {SnapshotCheck} from './security-check.ts';
import {shownPath,workflowsInWorker} from './security-snapshot.ts';
import type {WorkflowHit,WorkflowRule} from './security-workflows.ts';

/** What each workflow rule means and how to fix it (rules: security-workflows.ts). */
export const workflowRules:Readonly<Record<WorkflowRule,{title:(what:string)=>string;explanation:string;fix:string}>>={
 'write-all':{title:what=>'워크플로 토큰에 모든 쓰기 권한이 있음 ('+what+')',
  explanation:'permissions: write-all이면 이 워크플로에서 도는 모든 액션과 스크립트가 저장소를 바꿀 수 있습니다. 액션 하나만 악성으로 바뀌어도 코드와 릴리스가 바뀔 수 있습니다.',
  fix:'맨 위에 permissions: contents: read를 두고, 더 필요한 job에만 그 권한을 적으세요.'},
 'no-permissions':{title:()=>'워크플로 토큰의 권한을 정하지 않음',
  explanation:'permissions가 없으면 저장소 설정의 기본값을 씁니다. 오래된 저장소와 조직은 기본값이 읽기·쓰기인 곳이 많습니다.',
  fix:'맨 위에 permissions: contents: read를 적고, 더 필요한 job에만 권한을 더하세요.'},
 'unpinned-action':{title:what=>'커밋으로 고정하지 않은 외부 액션: '+what,
  explanation:'태그나 브랜치는 만든 사람이 언제든 다른 코드로 옮길 수 있습니다. 그 계정이 뚫리면 다음 실행부터 이 저장소의 비밀값과 토큰으로 그 코드가 돕니다.',
  fix:'uses의 @ 뒤를 40자리 커밋 SHA로 바꾸고 버전은 주석으로 남기세요(도커 이미지는 @sha256). Dependabot이 SHA도 올려 줍니다.'},
 'target-checkout':{title:what=>'외부 PR의 코드를 비밀값이 있는 권한으로 받음 (job '+what+')',
  explanation:'pull_request_target, workflow_run, issue_comment는 저장소의 비밀값과 쓰기 토큰으로 돕니다. 여기서 PR 쪽 코드를 받아 빌드나 테스트를 하면, PR을 보낸 누구나 그 권한으로 코드를 실행할 수 있습니다.',
  fix:'PR 코드를 받아 돌리는 일은 pull_request로 옮기고, 비밀값이 필요한 일은 PR 코드를 받지 않는 별도 워크플로로 나누세요.'},
 'script-injection':{title:what=>'외부 사람이 쓴 글이 명령에 그대로 들어감 ('+what+')',
  explanation:'${{ }} 값은 셸이 읽기 전에 글자 그대로 끼워 넣어집니다. 이슈·PR 제목, 본문, 브랜치 이름에 셸 문법을 적으면 명령으로 실행됩니다.',
  fix:'값을 env:에 넣고 스크립트에서는 "$이름"으로 쓰세요. 예: env: TITLE: ${{ github.event.issue.title }} → run: echo "$TITLE"'},
 'fork-secrets':{title:what=>'외부 PR로 시작되는 job이 비밀값을 씀 (job '+what+')',
  explanation:'이 이벤트는 포크에서 온 PR에도 비밀값을 넘깁니다. 이 job에는 보낸 사람이나 저장소를 확인하는 조건(if)이 보이지 않습니다.',
  fix:'비밀값이 필요 없는 일은 pull_request로 옮기세요. 필요하면 환경(environment) 승인이나, 같은 저장소에서 온 PR인지 확인하는 if를 두세요.'},
 'self-hosted':{title:what=>'공개 저장소에서 자체 러너를 씀 (job '+what+')',
  explanation:'공개 저장소의 자체 러너에서는 포크 PR의 코드가 그 컴퓨터에서 돌 수 있고, 다음 작업에도 흔적이 남을 수 있습니다.',
  fix:'GitHub 호스팅 러너를 쓰거나, 작업마다 새로 만드는 러너를 쓰고 외부 기여자의 실행은 승인하도록 설정하세요.'},
};
const unknownPublic=' 이 저장소가 공개인지는 확인하지 못했습니다. 비공개라면 위험이 낮습니다.';

export function workflowFindings(hits:readonly WorkflowHit[],files:ReadonlyMap<string,string>,publicRepo:boolean|null):FindingInput[]{
 const out=new Map<string,FindingInput>();
 for(const hit of hits){
  const rule=workflowRules[hit.rule],path=shownPath(hit.path),what=shownPath(hit.what);
  // One action used in ten files is one finding with ten places; everything else belongs to its file.
  const id=hit.rule==='unpinned-action'?fingerprint('workflow',hit.rule,hit.what):fingerprint('workflow',hit.rule,hit.path,hit.what),known=out.get(id);
  const place={path,line:hit.line,version:null,direct:null,dev:null},source=hit.line?files.get(hit.path)?.split(/\r?\n/)[hit.line-1]?.trim().slice(0,300):'';
  if(known){known.locations.push(place);known.coverage.push(coverKey('workflow',hit.path));continue;}
  out.set(id,{kind:'workflow',fingerprint:id,severity:hit.severity as SecuritySeverity,title:rule.title(what),explanation:rule.explanation+(hit.rule==='self-hosted'&&publicRepo===null?unknownPublic:''),fix:rule.fix,
   locations:[place],coverage:[coverKey('workflow',hit.path)],evidence:source||null,sources:['rule:'+hit.rule],confidence:'high',fixAvailable:true});
 }
 return [...out.values()];
}
export const workflowCheck:SnapshotCheck=async(snapshot,{repo})=>{
 const files=snapshot.files.filter(file=>file.kind==='workflow');
 if(!files.length)return {found:[],covered:[],keys:[],notChecked:[]};
 const context={owner:repo?.path.split('/')[0]??null,public:repo?.public??null},out=await workflowsInWorker(files,context);
 return {found:workflowFindings(out.hits,new Map(files.map(file=>[file.path,file.text])),context.public),covered:out.checked.map(path=>({path:shownPath(path),kind:'workflow'})),
  keys:out.checked.map(path=>coverKey('workflow',path)),notChecked:out.failed.map(file=>({path:shownPath(file.path),reason:file.reason,kind:'workflow'}))};
};
