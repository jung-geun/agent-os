import {z} from 'zod';

/*
 * 보안 점검 (docs/security-check.md): a defensive check of the user's own code. Shared by Control (apps/control/src/security-*.ts), the web
 * screen, the CLI (`agentos security`) and the agent tool `security_check`. No view ever carries a secret's value: a found secret is
 * its type and its place. Fields added later must be optional (an older generation reads the same rows during an update).
 */
export const securitySeverities=['critical','high','medium','low','unknown'] as const;
export const SecuritySeverity=z.enum(securitySeverities);
export type SecuritySeverity=z.infer<typeof SecuritySeverity>;
export const securitySeverityLabels:Readonly<Record<SecuritySeverity,string>>={critical:'심각',high:'높음',medium:'보통',low:'낮음',unknown:'모름'};
export const securityKinds=['package','workflow','code','secret'] as const;
export const SecurityKind=z.enum(securityKinds);
export type SecurityKind=z.infer<typeof SecurityKind>;
export const securityKindLabels:Readonly<Record<SecurityKind,string>>={package:'패키지',workflow:'워크플로',code:'코드',secret:'비밀값'};
export const securityStates=['new','open','fixed','accepted'] as const;
export const SecurityState=z.enum(securityStates);
export type SecurityState=z.infer<typeof SecurityState>;
export const securityStateLabels:Readonly<Record<SecurityState,string>>={new:'새로 발견',open:'열림',fixed:'고쳐짐',accepted:'위험 수용'};
/** Shown on every finding whose exploitability nobody checked: the check finds known problems, it does not prove an attack. */
export const securityUnverified='확인 안 됨';
export const osvNotice='패키지 이름과 버전을 osv.dev로 보내 알려진 취약점을 찾습니다. 코드와 파일 경로는 보내지 않습니다.';
export const securityLimits={targets:100,reasonChars:500,acceptDays:365,notCheckedShown:200} as const;

export const SecurityOptions=z.object({
 /** Ask osv.dev about package names and versions. Off: lockfiles are listed as not checked. */
 osv:z.boolean().default(true),
 /** Read Dependabot, code scanning and secret scanning alerts with the registered Git source, when the repository is on GitHub. */
 github:z.boolean().default(true),
 /** The automation of the weekly check, once it was switched on. */
 schedule:z.string().optional(),
 /** The weekly check also prepares fixes of new high and critical package findings and opens their PRs. */
 autoFix:z.boolean().optional(),
});
export type SecurityOptions=z.infer<typeof SecurityOptions>;
export const SecurityTargetCreate=z.object({projectId:z.string().trim().min(1).max(80).optional(),path:z.string().trim().min(1).max(4096).optional(),name:z.string().trim().min(1).max(120).optional(),osv:z.boolean().optional(),github:z.boolean().optional()}).strict()
 .refine(value=>!!value.projectId!==!!value.path,'프로젝트나 폴더 가운데 하나를 고르세요.');
export const SecurityTargetUpdate=z.object({name:z.string().trim().min(1).max(120).optional(),osv:z.boolean().optional(),github:z.boolean().optional()}).strict();
export const SecurityScheduleInput=z.object({enabled:z.boolean(),autoFix:z.boolean().default(false)}).strict();
export const SecurityAccept=z.object({reason:z.string().trim().min(3,'이유를 적어 주세요.').max(securityLimits.reasonChars),days:z.number().int().min(1).max(securityLimits.acceptDays)}).strict();

/** A place a finding was seen. `path` is relative to the target, with control characters replaced. */
export const SecurityLocation=z.object({path:z.string(),line:z.number().int().nullable().default(null),version:z.string().nullable().default(null),direct:z.boolean().nullable().default(null),dev:z.boolean().nullable().default(null)}).loose();
export type SecurityLocation=z.infer<typeof SecurityLocation>;
export const SecurityFinding=z.object({
 id:z.string(),targetId:z.string(),kind:SecurityKind,severity:SecuritySeverity,state:SecurityState,title:z.string(),
 /** What is wrong and what to do, in short plain words. */
 explanation:z.string(),fix:z.string(),
 locations:z.array(SecurityLocation),
 /** Lines of the target that show the problem (secrets masked). */
 evidence:z.string().nullable(),
 /** Package findings: package, ecosystem, every known id and the first version that fixes it. */
 package:z.object({ecosystem:z.string(),name:z.string(),fixedVersion:z.string().nullable(),fixedVersions:z.array(z.string())}).loose().nullable(),
 ids:z.array(z.string()),links:z.array(z.object({label:z.string(),url:z.string()})),
 /** Where it came from: osv, dependabot, codeql, secret-scanning, rule:<id>, review. */
 sources:z.array(z.string()),
 confidence:z.enum(['high','medium','low']).nullable(),
 /** Exploitability in this code was checked (the default is that nobody did). */
 verified:z.boolean(),fixAvailable:z.boolean(),
 firstSeenAt:z.string(),lastSeenAt:z.string(),fixedAt:z.string().nullable(),
 accepted:z.object({reason:z.string(),until:z.string(),by:z.string()}).nullable(),
}).loose();
export type SecurityFinding=z.infer<typeof SecurityFinding>;

export const SecurityNotChecked=z.object({path:z.string(),reason:z.string(),kind:z.string().default('file')}).loose();
export type SecurityNotChecked=z.infer<typeof SecurityNotChecked>;
export const SecurityCounts=z.object({critical:z.number(),high:z.number(),medium:z.number(),low:z.number(),unknown:z.number()});
export type SecurityCounts=z.infer<typeof SecurityCounts>;
/** What a scan changed: ids of findings. `reopened`: fixed before and back again, or an acceptance that ran out. */
export const SecurityChanges=z.object({new:z.array(z.string()),reopened:z.array(z.string()),fixed:z.array(z.string())});
export type SecurityChanges=z.infer<typeof SecurityChanges>;
export const SecurityScan=z.object({
 id:z.string(),targetId:z.string(),kind:z.enum(['scan','review']).default('scan'),
 /** partial: it ended, but something listed in notChecked could not be read. */
 state:z.enum(['running','succeeded','partial','failed']),trigger:z.string(),startedAt:z.string(),finishedAt:z.string().nullable(),
 commit:z.string().nullable(),covered:z.array(z.object({path:z.string(),kind:z.string(),packages:z.number().optional()}).loose()),notChecked:z.array(SecurityNotChecked),notCheckedTotal:z.number(),
 changes:SecurityChanges.nullable(),error:z.string().nullable(),
 /** The conversation of a code review. */
 sessionId:z.string().nullable().optional(),
}).loose();
export type SecurityScan=z.infer<typeof SecurityScan>;
export const SecurityTarget=z.object({
 id:z.string(),name:z.string(),root:z.string(),projectId:z.string().nullable(),repo:z.object({kind:z.string(),host:z.string(),path:z.string(),public:z.boolean().nullable()}).nullable(),
 options:SecurityOptions,counts:SecurityCounts,openTotal:z.number(),lastScan:SecurityScan.nullable(),lastReview:SecurityScan.nullable().optional(),createdAt:z.string(),
 /** The weekly check, as its automation is now. */
 schedule:z.object({enabled:z.boolean(),autoFix:z.boolean(),automationId:z.string().nullable()}).loose().optional(),
}).loose();
export type SecurityTarget=z.infer<typeof SecurityTarget>;
/** How big a code review would be: shown before the owner starts one. */
export const SecurityReviewEstimate=z.object({files:z.number(),/** Code files a review would leave out. */filesLeft:z.number(),bytes:z.number(),tokens:z.number(),cost:z.enum(['small','medium','large']),/** Open code-scanning alerts it will not repeat. */codeAlerts:z.number()}).loose();
export type SecurityReviewEstimate=z.infer<typeof SecurityReviewEstimate>;
export const securityCostLabels={small:'적음',medium:'보통',large:'많음'} as const;
export const SecurityTargetList=z.object({items:z.array(SecurityTarget),projects:z.array(z.object({id:z.string(),name:z.string(),workDir:z.string()})).default([]),notice:z.string()}).loose();
export type SecurityTargetList=z.infer<typeof SecurityTargetList>;
/** publish: push the branch and open the PR/MR as soon as the change is ready; otherwise the user looks at it first. */
export const SecurityFixRequest=z.object({publish:z.boolean().default(false)}).strict();
export const SecurityFix=z.object({
 id:z.string(),findingId:z.string(),targetId:z.string(),
 /** ready: committed on a branch of its own on this computer; published: a PR/MR exists. AgentOS never merges. */
 state:z.enum(['preparing','ready','publishing','published','failed','discarded']),
 branch:z.string(),base:z.string(),title:z.string(),url:z.string().nullable(),error:z.string().nullable(),publish:z.boolean(),
 /** A PR may be opened: a Git source with a token exists and the finding may be told there. */
 canPublish:z.boolean(),sessionId:z.string().nullable(),
 /** confirmed: the record of the run shows that this command ended with 0. */
 tests:z.object({status:z.enum(['passed','failed','none']),command:z.string().nullable(),confirmed:z.boolean()}).loose().nullable(),
 files:z.array(z.string()),insertions:z.number(),deletions:z.number(),/** The vulnerable versions are gone from the lockfiles; null: could not be told. */resolved:z.boolean().nullable(),
 createdAt:z.string(),finishedAt:z.string().nullable(),
}).loose();
export type SecurityFix=z.infer<typeof SecurityFix>;
export const securityTestLabel=(tests:SecurityFix['tests'])=>!tests||tests.status==='none'?'돌릴 수 있는 테스트를 찾지 못했습니다':tests.status==='failed'?'테스트가 실패했습니다':tests.confirmed?'테스트 통과':'테스트가 통과했다고 하지만 실행 기록에서 확인하지 못했습니다';
export const SecurityDetail=z.object({target:SecurityTarget,findings:z.array(SecurityFinding),fixes:z.array(SecurityFix).optional()}).loose();
export type SecurityDetail=z.infer<typeof SecurityDetail>;

export const openStates:readonly SecurityState[]=['new','open'];
export const isOpenFinding=(finding:Pick<SecurityFinding,'state'>)=>openStates.includes(finding.state);
/** Highest first: severity, then exposure (runtime before dev, direct before transitive), then whether a fix exists. */
export function findingRank(finding:Pick<SecurityFinding,'severity'|'locations'|'fixAvailable'>):number{
 const severity=(securitySeverities.length-securitySeverities.indexOf(finding.severity))*100;
 const runtime=finding.locations.some(item=>item.dev!==true)?20:0,direct=finding.locations.some(item=>item.direct===true)?10:0;
 return severity+runtime+direct+(finding.fixAvailable?5:0);
}
export const exposureLabel=(locations:readonly Pick<SecurityLocation,'direct'|'dev'>[])=>{
 const direct=locations.some(item=>item.direct===true)?'직접 사용':locations.some(item=>item.direct===false)?'간접 사용':'';
 const dev=locations.length&&locations.every(item=>item.dev===true)?'개발용':locations.some(item=>item.dev===false)?'실행용':'';
 return [direct,dev].filter(Boolean).join(' · ');
};
