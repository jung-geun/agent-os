import {z} from 'zod';
import {StudioKind,studioLimits} from './studio.ts';

/*
 * Sharing an artifact by link with signed-in viewers (docs/artifacts.md "Sharing"). Two separate audiences:
 *  - the owner's routes under /api/studio/* (sharing, viewer accounts, access log),
 *  - the viewers' routes under /shared, the only ones a viewer session reaches.
 */

/**
 * Whether the hostile artifacts of tests/integration/studio-frame-browser.test.ts are known to stay inside the frame in each of these
 * browsers. While one is false nothing can be shared and every viewer route refuses (StudioShares.open). Change it only by hand, after both
 * engines passed every hostile test AND a security review with the browsers as they are shipped; never from a setting or a request.
 *
 * 2026-12-28: false. Playwright's WebKit 27.2 and Firefox 157.0 are not the shipped Safari and Firefox, and an independent review kept the
 * gate closed: until that day the tests saw requests only, not names looked up or connections opened without one (docs/artifacts.md).
 */
export const studioFrameIsolation:Readonly<Record<'safari'|'firefox',boolean>>={safari:false,firefox:false};
export const studioIsolationVerified=(isolation:Readonly<Record<'safari'|'firefox',boolean>>=studioFrameIsolation)=>isolation.safari===true&&isolation.firefox===true;
export const studioSharingLockedMessage='아직 공유를 켤 수 없습니다. 아티팩트를 가두는 프레임이 Safari와 Firefox에서 안전한지 확인이 끝나지 않았습니다.';

/** Reserved server-created approval card; not an ask_user parameter. */
export const studioDeliveryCardTool='artifact_share';
export const studioDeliveryDays={default:7,max:30} as const;

export const studioShareLimits={viewers:100,passwordMin:12,passwordMax:128,inviteHours:72,sessionHours:24,idleHours:4,sessionsPerViewer:5,logDays:90,logEntries:4_000,logFailures:1_000,logPage:200} as const;

/** The name a viewer signs in with (an email address or a short name); stored in lower case. */
export const StudioViewerLogin=z.string().trim().toLowerCase().min(3).max(120).regex(/^[a-z0-9][a-z0-9._@+-]*$/,'로그인 이름은 이메일 주소나 영문 소문자·숫자·. _ @ + - 입니다.');
export const StudioViewerPassword=z.string().min(studioShareLimits.passwordMin,'비밀번호는 '+studioShareLimits.passwordMin+'자 이상이어야 합니다.').max(studioShareLimits.passwordMax);

// ---- the owner's side ----------------------------------------------------------------------------------------------------------------

export const StudioViewerCreate=z.object({login:StudioViewerLogin}).strict();
export const StudioViewerPatch=z.object({disabled:z.boolean()}).strict();
/** PUT /api/studio/artifacts/:id/share: switches sharing on, or changes what it allows. The whole share, every time. */
export const StudioShareInput=z.object({
 viewerIds:z.array(z.uuid()).min(1,'볼 수 있는 사람을 한 명 이상 고르세요.').max(studioShareLimits.viewers).transform(ids=>[...new Set(ids)]),
 /** null: no expiry. */
 expiresAt:z.iso.datetime().nullable(),
 /** A fixed version, or null for the newest one at any time. */
 version:z.number().int().min(1).max(studioLimits.versions).nullable(),
}).strict();
export type StudioShareInput=z.input<typeof StudioShareInput>;

export const StudioViewerState=z.enum(['invited','invite-expired','active','disabled']);
export const StudioViewerAccount=z.object({id:z.uuid(),login:z.string(),state:StudioViewerState,createdAt:z.string(),inviteExpiresAt:z.string().nullable(),lastSignInAt:z.string().nullable(),sessions:z.number().int(),shares:z.number().int()});
export type StudioViewerAccount=z.infer<typeof StudioViewerAccount>;
/** The invite link is in the answer of the request that made it and nowhere else. */
export const StudioInvite=z.object({viewer:StudioViewerAccount,url:z.string(),expiresAt:z.string()});
export type StudioInvite=z.infer<typeof StudioInvite>;
export const StudioShare=z.object({id:z.uuid(),url:z.string(),viewerIds:z.array(z.uuid()),expiresAt:z.string().nullable(),expired:z.boolean(),messenger:z.literal(true).optional(),version:z.number().int().nullable(),createdAt:z.string()});
export type StudioShare=z.infer<typeof StudioShare>;
export const StudioLogType=z.enum(['sign-in','sign-in-failed','sign-in-locked','sign-out','password-set','opened','refused']);
export type StudioLogType=z.infer<typeof StudioLogType>;
export const StudioLogEntry=z.object({at:z.string(),type:StudioLogType,viewer:z.string().nullable(),artifactId:z.uuid().nullable(),address:z.string()});
export type StudioLogEntry=z.infer<typeof StudioLogEntry>;
/** What the console knows about sharing in general. `publicOrigin` null: the console has no public address, links work on this computer only. */
export const StudioSharingState=z.object({open:z.boolean(),reason:z.string().nullable(),publicOrigin:z.string().nullable(),viewers:z.array(StudioViewerAccount)});
export type StudioSharingState=z.infer<typeof StudioSharingState>;
export const StudioShareState=z.object({share:StudioShare.nullable()});
export const StudioLog=z.object({items:z.array(StudioLogEntry)});

// ---- the viewers' side -----------------------------------------------------------------------------------------------------------------

/** Page, API and cookie path of the viewers. The browser never sends the viewers' cookie anywhere else. */
export const viewerRoot='/shared';
export const viewerApi=viewerRoot+'/api';
export const viewerItemPath=(shareId:string)=>viewerApi+'/items/'+encodeURIComponent(shareId);
/** Sent with every change; a form of another site cannot set it. */
export const viewerHeader='x-agentos-viewer',viewerCsrfHeader='x-agentos-viewer-csrf';
export const viewerTokenPrefix='aos_viewer_',inviteTokenPrefix='aos_invite_';

export const ViewerSignIn=z.object({login:z.string().min(1).max(200),password:z.string().min(1).max(studioShareLimits.passwordMax)}).strict();
export const ViewerInviteAccept=z.object({token:z.string().min(1).max(100),password:StudioViewerPassword}).strict();
export const ViewerInviteAccepted=z.object({login:z.string()});
export const ViewerSession=z.object({login:z.string(),csrfToken:z.string()});
export type ViewerSession=z.infer<typeof ViewerSession>;
/**
 * All a viewer learns about an artifact: its title and kind, and what the renderers need. `files`: the source for the kinds our own code
 * draws; none for web pages and designs, which only the frame shows. `revision` changes with the content and says nothing else.
 */
export const ViewerItem=z.object({title:z.string(),kind:StudioKind,entry:z.string(),files:z.record(z.string(),z.string()),framed:z.boolean(),revision:z.string()});
export type ViewerItem=z.infer<typeof ViewerItem>;
