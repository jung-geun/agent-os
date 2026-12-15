import {z} from 'zod';

/*
 * 활동: the owner's own activity on this Mac, kept only on this Mac to help with personal work (apps/control/src/activity*.ts,
 * apps/web/src/activity.tsx). Everything is off until the owner switches each kind on in the web console:
 *   apps          — which app is in front (name and bundle id), for time per app;
 *   windowTitles  — the title of the front window (needs the macOS Accessibility permission);
 *   idle          — time since the last keyboard/mouse input, to tell active from idle time and measure focus;
 *   browserDomains— the host name (never the full URL) of the active tab of a Chromium browser (needs the macOS Automation permission).
 * Never collected: keystrokes, screen contents, the clipboard. Records are spans (app, title?, domain?, start, end, idle) in Control's
 * database, kept `retentionDays` days, deleted or exported (JSON/CSV) by the owner. Agents read at most a summary (agentAccess).
 */

export const activityKinds=['apps','windowTitles','idle','browserDomains'] as const;
export type ActivityKind=typeof activityKinds[number];
export const activityKindLabels:Record<ActivityKind,string>={apps:'앱 사용 시간',windowTitles:'창 제목',idle:'유휴·집중 시간',browserDomains:'브라우저 탭 도메인'};
export const ActivityAgentAccess=z.enum(['off','summary']);
export type ActivityAgentAccess=z.infer<typeof ActivityAgentAccess>;

export const activityLimits={
 minIntervalSec:15,maxIntervalSec:60,defaultIntervalSec:20,
 minIdleSec:60,maxIdleSec:1800,defaultIdleSec:120,
 minFocusMinutes:5,maxFocusMinutes:180,defaultFocusMinutes:25,
 minRetentionDays:1,maxRetentionDays:365,defaultRetentionDays:30,
 maxPatterns:200,maxPatternLength:200,maxTitleLength:300,
 minTimerMinutes:5,maxTimerMinutes:240,maxTimerHistory:50,
 maxRangeDays:31,maxTimeline:5000,
} as const;

/** Password managers, bank sites and private browsing are left out by default (the owner may edit every list). */
export const defaultActivityExclusions={
 apps:['com.1password.1password','com.agilebits.onepassword7','com.agilebits.onepassword-osx','1Password*','com.bitwarden.desktop','Bitwarden','com.apple.Passwords','Passwords','암호','com.apple.keychainaccess','Keychain Access','키체인 접근','com.lastpass.LastPass','org.keepassxc.keepassxc','KeePass*','com.dashlane.*','in.sinew.Enpass-Desktop','Enpass'],
 domains:['*bank*','kbstar.com','shinhan.com','wooribank.com','hanabank.com','ibk.co.kr','nonghyup.com','kakaobank.com','toss.im','paypal.com','1password.com','bitwarden.com','lastpass.com','accounts.google.com'],
 titles:['*password*','*비밀번호*','*암호*','*은행*','*bank*','*뱅킹*','*Incognito*','*시크릿*','*InPrivate*','*Private Browsing*','*사생활 보호*','*개인 정보 보호 브라우징*'],
} as const;

const Pattern=z.string().trim().min(1).max(activityLimits.maxPatternLength).refine(value=>!/[\u0000-\u001f]/.test(value),'제어 문자는 쓸 수 없습니다.');
const Patterns=z.array(Pattern).max(activityLimits.maxPatterns);
export const ActivityExclusions=z.object({apps:Patterns,domains:Patterns,titles:Patterns});
export type ActivityExclusions=z.infer<typeof ActivityExclusions>;

const int=(min:number,max:number)=>z.number().int().min(min).max(max);
export const ActivitySettings=z.object({
 /** Master switch: nothing is read or stored while it is off, whatever the kinds say. */
 enabled:z.boolean(),
 collect:z.object({apps:z.boolean(),windowTitles:z.boolean(),idle:z.boolean(),browserDomains:z.boolean()}),
 intervalSec:int(activityLimits.minIntervalSec,activityLimits.maxIntervalSec),
 idleThresholdSec:int(activityLimits.minIdleSec,activityLimits.maxIdleSec),
 focusMinMinutes:int(activityLimits.minFocusMinutes,activityLimits.maxFocusMinutes),
 retentionDays:int(activityLimits.minRetentionDays,activityLimits.maxRetentionDays),
 exclude:ActivityExclusions,
 /** Titles and domains of private browser windows are never kept; a browser window whose mode is unknown keeps no title. */
 excludePrivateBrowsing:z.boolean(),
 /** What agents may read: nothing, or the summary of the `activity` tool (never raw spans or window titles). */
 agentAccess:ActivityAgentAccess,
 /** Writes yesterday's summary (app times, focus) to the Agent Vault journal once a day. */
 vaultJournal:z.boolean(),
});
export type ActivitySettings=z.infer<typeof ActivitySettings>;
export const defaultActivitySettings:ActivitySettings={
 enabled:false,collect:{apps:false,windowTitles:false,idle:false,browserDomains:false},
 intervalSec:activityLimits.defaultIntervalSec,idleThresholdSec:activityLimits.defaultIdleSec,focusMinMinutes:activityLimits.defaultFocusMinutes,
 retentionDays:activityLimits.defaultRetentionDays,
 exclude:{apps:[...defaultActivityExclusions.apps],domains:[...defaultActivityExclusions.domains],titles:[...defaultActivityExclusions.titles]},
 excludePrivateBrowsing:true,agentAccess:'off',vaultJournal:false,
};
/** A change of some settings (PUT /api/activity/settings): collect and exclude may be partial. */
export const ActivitySettingsPatch=ActivitySettings.extend({
 collect:ActivitySettings.shape.collect.partial(),
 exclude:ActivityExclusions.partial(),
}).partial().strict();
export type ActivitySettingsPatch=z.infer<typeof ActivitySettingsPatch>;

export const ActivityPermission=z.enum(['granted','needed','unknown','not_required']);
export type ActivityPermission=z.infer<typeof ActivityPermission>;
export const ActivityFocusSession=z.object({startedAt:z.number(),endsAt:z.number(),endedAt:z.number().nullable(),plannedMinutes:z.number(),label:z.string(),completed:z.boolean()});
export type ActivityFocusSession=z.infer<typeof ActivityFocusSession>;
export const ActivityStatus=z.object({
 settings:ActivitySettings,
 collector:z.object({
  platform:z.string(),
  /** Whether this host has a collector (macOS now; Linux has the interface only). */
  supported:z.boolean(),
  state:z.enum(['off','running','unsupported']),
  lastSampleAt:z.number().nullable(),
  lastError:z.string().nullable(),
  /** Window titles: the macOS Accessibility permission of the program that runs Control. */
  accessibility:ActivityPermission,
  /** Browser domains: the Automation (Apple Events) permission per browser, by bundle id. */
  automation:z.record(z.string(),ActivityPermission),
  /** The program to allow in System Settings (Control's node binary). */
  program:z.string(),
 }),
 storage:z.object({spans:z.number(),oldest:z.number().nullable(),location:z.string()}),
 focus:z.object({current:ActivityFocusSession.nullable(),recent:z.array(ActivityFocusSession)}),
});
export type ActivityStatus=z.infer<typeof ActivityStatus>;

export const ActivityAmount=z.object({key:z.string(),label:z.string(),ms:z.number()});
export type ActivityAmount=z.infer<typeof ActivityAmount>;
export const ActivitySpanView=z.object({start:z.number(),end:z.number(),idle:z.boolean(),app:z.string().nullable(),bundleId:z.string().nullable(),title:z.string().nullable(),domain:z.string().nullable()});
export type ActivitySpanView=z.infer<typeof ActivitySpanView>;
export const ActivityDay=z.object({date:z.string(),from:z.number(),to:z.number(),activeMs:z.number(),idleMs:z.number(),focusMs:z.number(),apps:z.array(ActivityAmount)});
export const ActivitySummary=z.object({
 range:z.enum(['day','week']),date:z.string(),from:z.number(),to:z.number(),
 activeMs:z.number(),idleMs:z.number(),
 apps:z.array(ActivityAmount),domains:z.array(ActivityAmount),
 /** Window titles with their time (owner only; never given to agents). */
 titles:z.array(ActivityAmount.extend({app:z.string()})),
 focus:z.object({totalMs:z.number(),longestMs:z.number(),blocks:z.array(z.object({start:z.number(),end:z.number()}))}),
 days:z.array(ActivityDay),
 /** Active ms per local hour (day range: 24 entries). */
 hours:z.array(z.number()),
 timeline:z.array(ActivitySpanView),
 timelineTruncated:z.boolean(),
 focusSessions:z.array(ActivityFocusSession),
});
export type ActivitySummary=z.infer<typeof ActivitySummary>;
export const ActivitySummaryQuery=z.object({range:z.enum(['day','week']).default('day'),date:z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional()});
export const ActivityExportQuery=z.object({format:z.enum(['json','csv']).default('json'),from:z.coerce.number().int().min(0).optional(),to:z.coerce.number().int().min(0).optional()});
export const ActivityFocusInput=z.object({minutes:int(activityLimits.minTimerMinutes,activityLimits.maxTimerMinutes),label:z.string().trim().max(80).optional()}).strict();
export const ActivityToolInput=z.object({period:z.enum(['today','yesterday','week']).default('today')}).strict();
