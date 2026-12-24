import {z} from 'zod';

/*
 * Progress of an update of a package or release-bundle install (docs/install.md "진행 상황"). `agentos update` — started by a terminal,
 * by 설정 › 업데이트 or by update.auto=apply — writes <home>/update/progress.json as it goes (apps/control/src/update-progress.ts), so
 * whoever looks (the web console through any Control generation, `agentos update status`, the TUI) sees the same stages, also across the
 * restart of Control. Nothing decides by this file: the update's checks, its health check and its way back do not read it.
 *
 * Readers and writers may be of different versions (the updater is the OLD release's, the page may be the new one's): a file or an
 * answer that cannot be read counts as "no stages known", stage names a reader does not know are left out, and a missing file while an
 * update runs is shown as an update without stages.
 */
export const updateStageNames=['check','download','verify','install','self_check','start','health','switch','restart','drain','rollback'] as const;
export type UpdateStageName=typeof updateStageNames[number];
export const updateStageLabels:Record<UpdateStageName,string>={check:'확인',download:'다운로드',verify:'무결성 검사',install:'설치 · 파일 배치',self_check:'새 버전 자체 검사',
 start:'새 버전 시작',health:'헬스 확인',switch:'전환(무중단)',restart:'서비스 재시작',drain:'이전 작업 마무리',rollback:'이전 버전으로 되돌리기'};
export const isUpdateStageName=(name:string):name is UpdateStageName=>(updateStageNames as readonly string[]).includes(name);

/** zero_downtime: the supervisor starts the new release beside the running one; restart: stop → switch → start. */
export type UpdateMode='zero_downtime'|'restart';
const prepareStages:readonly UpdateStageName[]=['check','download','verify','install','self_check'];
/** The stages an update goes through, in order; without a mode (not known yet, or no service runs) only the ones that prepare it. */
export const updatePlan=(mode:UpdateMode|null):readonly UpdateStageName[]=>mode==='zero_downtime'?[...prepareStages,'start','health','switch','drain']:mode==='restart'?[...prepareStages,'restart','start','health']:prepareStages;

export const UpdateStageState=z.enum(['pending','active','done','failed','skipped']);
export type UpdateStageState=z.infer<typeof UpdateStageState>;
export const UpdateStage=z.object({name:z.string().max(40),state:UpdateStageState,startedAt:z.string().nullable().default(null),endedAt:z.string().nullable().default(null)}).strip();
export type UpdateStage=z.infer<typeof UpdateStage>;
/** Bytes received; `total` only when the server said how many there are (never guessed), so a percentage is shown only with it. */
export const UpdateDownload=z.object({received:z.number().int().nonnegative(),total:z.number().int().positive().nullable()}).strip();
export type UpdateDownload=z.infer<typeof UpdateDownload>;
export const UpdateTrigger=z.enum(['automatic','screen','terminal']);
export type UpdateTrigger=z.infer<typeof UpdateTrigger>;
/** deferred: nothing was switched and a later try may go through (agent work in progress, an older generation still finishing). */
export const UpdateFinishState=z.enum(['succeeded','rolled_back','failed','deferred']);
export type UpdateFinishState=z.infer<typeof UpdateFinishState>;

/** <home>/update/progress.json (0600). `updatedAt` is refreshed every few seconds while the writer lives. */
export const UpdateProgressFile=z.object({
 format:z.literal(1),id:z.string().min(8).max(80),pid:z.number().int().positive(),
 kind:z.enum(['apply','rollback']),trigger:UpdateTrigger,
 from:z.string().max(80).nullable(),to:z.string().max(80).nullable(),
 mode:z.enum(['zero_downtime','restart']).nullable().default(null),
 state:z.union([z.literal('running'),UpdateFinishState]),
 stages:z.array(UpdateStage).max(30),
 download:UpdateDownload.nullable().default(null),
 /** The terminal asks "apply it?" and nobody has answered yet. */
 waiting:z.boolean().default(false),
 /** Whether the services run the new version now (false: they were off and start it next time). Null until it succeeded. */
 restarted:z.boolean().nullable().default(null),
 reason:z.string().max(2000).nullable().default(null),
 startedAt:z.string(),updatedAt:z.string(),finishedAt:z.string().nullable().default(null),
}).strip();
export type UpdateProgressFile=z.infer<typeof UpdateProgressFile>;

/**
 * GET /api/plugins/agent-update/progress (owner only). `update`: the running update, or the last one while it is recent.
 * interrupted: the updater went away without a result. detailed: false when the updater told no stages (an older release's).
 */
export const UpdateActivity=z.object({
 id:z.string(),kind:z.enum(['apply','rollback']),trigger:UpdateTrigger.nullable(),
 from:z.string().nullable(),to:z.string().nullable(),mode:z.enum(['zero_downtime','restart']).nullable(),
 state:z.union([z.literal('running'),z.literal('interrupted'),UpdateFinishState]),
 detailed:z.boolean(),stages:z.array(UpdateStage),download:UpdateDownload.nullable(),waiting:z.boolean(),restarted:z.boolean().nullable(),
 /** Why it failed, was taken back or waits — without paths or credentials. */
 reason:z.string().nullable(),
 startedAt:z.string().nullable(),finishedAt:z.string().nullable(),
}).strip();
export type UpdateActivity=z.infer<typeof UpdateActivity>;
export const UpdateProgressView=z.object({
 format:z.literal(1),
 /** The server's clock: elapsed times are counted against it, not against the browser's. */
 now:z.string(),
 /** The version of the Control that answered, read when it started — not the installed one. */
 running:z.string().nullable(),
 update:UpdateActivity.nullable(),
 /** An older generation that still finishes the runs it owns (docs/zero-downtime-update.md). */
 drain:z.object({version:z.string(),runs:z.number().int().nonnegative(),since:z.string().nullable()}).strip().nullable(),
 /** Why no other version can be installed or gone back to right now; null when one can. */
 blocked:z.string().nullable(),
}).strip();
export type UpdateProgressView=z.infer<typeof UpdateProgressView>;

/** Whole percent of the download, or null when the size is not known. */
export function downloadPercent(download:UpdateDownload|null|undefined):number|null{
 return download?.total?Math.min(100,Math.floor(download.received/download.total*100)):null;
}
const megabytes=(bytes:number)=>(bytes/1048576).toFixed(bytes<10*1048576?1:0);
/** "45% (54 / 120 MB)", or "54 MB 받음" when the size is not known. */
export function downloadText(download:UpdateDownload):string{
 const percent=downloadPercent(download);
 return percent===null?megabytes(download.received)+' MB 받음':percent+'% ('+megabytes(download.received)+' / '+megabytes(download.total!)+' MB)';
}
/** The stage under way (or the one that failed). */
export const currentUpdateStage=(stages:readonly UpdateStage[]):UpdateStage|null=>stages.find(stage=>stage.state==='failed')??stages.findLast(stage=>stage.state==='active')??null;
export const updateStageLabel=(name:string):string=>isUpdateStageName(name)?updateStageLabels[name]:'진행 중';
/** What runs, in a few words: "다운로드 45% (54 / 120 MB)", "헬스 확인", "진행 중" (no stages known). */
export function updateStageText(update:Pick<UpdateActivity,'stages'|'download'|'waiting'>):string{
 if(update.waiting)return '터미널에서 확인을 기다리는 중';
 const stage=currentUpdateStage(update.stages);
 if(!stage)return '진행 중';
 return updateStageLabel(stage.name)+(stage.name==='download'&&stage.state==='active'&&update.download?' '+downloadText(update.download):'');
}
