import {z} from 'zod';

/** Owner web login modes (apps/control/src/login-security.ts). 'password' is the default and the behaviour before login security. */
export const LoginMode=z.enum(['password','password+2fa','passkey-only','token','token+2fa']);
export type LoginMode=z.infer<typeof LoginMode>;
export const loginModeLabel:Record<LoginMode,string>={
 'password':'비밀번호',
 'password+2fa':'비밀번호 + 2차 인증',
 'passkey-only':'패스키만',
 'token':'로그인 토큰',
 'token+2fa':'로그인 토큰 + 2차 인증',
};
export const loginTokenPrefix='aos_login_';
export const modeNeedsSecondFactor=(mode:LoginMode)=>mode==='password+2fa'||mode==='token+2fa';
export const modeUsesToken=(mode:LoginMode)=>mode==='token'||mode==='token+2fa';

/** GET /api/auth/login/options (no session needed): what the sign-in page asks for first. */
export interface LoginOptions {
 mode:LoginMode;
 /** First step the page shows: identity + password, the login token, or a passkey button. */
 firstStep:'password'|'token'|'passkey';
 /** WebAuthn is usable on this origin (a domain name over https, or localhost). */
 passkeySupported:boolean;
}
export type SecondFactorMethod='totp'|'passkey'|'backup-code';
/** Answer of a login step: either signed in (session cookie set) or a second factor is still needed (pending cookie set, 5 minutes). */
export type LoginStepResult=
 |{signedIn:true;redirect:string|null}
 |{signedIn:false;secondFactor:SecondFactorMethod[];expiresAt:string};

export interface PasskeyView {id:string;name:string;createdAt:string;lastUsedAt:string|null;confirmed:boolean;userVerified:boolean;transports:string[]}
export interface TrustedDeviceView {id:string;label:string;createdAt:string;expiresAt:string;lastUsedAt:string|null;current:boolean}
export interface LoginSessionView {id:string;createdAt:string;expiresAt:string;client:string|null;userAgent:string|null;current:boolean}
export interface LoginAuditView {at:string;type:string;summary:string}
export interface ModeAvailability {mode:LoginMode;allowed:boolean;reason:string|null}
/** GET /api/owner/security (owner web session only; never agents). No secret value is ever part of it. */
export interface LoginSecurityStatus {
 mode:LoginMode;
 modes:ModeAvailability[];
 totp:{enabled:boolean;confirmedAt:string|null};
 passkeys:PasskeyView[];
 passkeySupport:{available:boolean;rpId:string|null;reason:string|null};
 backupCodes:{remaining:number;total:number};
 token:{issued:boolean;createdAt:string|null};
 trustedDevices:TrustedDeviceView[];
 sessions:LoginSessionView[];
 /** Until when this session may change login security without confirming again (ISO), or null. */
 reauthenticatedUntil:string|null;
 /** What the owner must enter to confirm (reauthenticate) in the current mode. */
 reauthNeeds:{password:boolean;token:boolean;secondFactor:boolean;passkey:boolean};
 remote:{active:boolean;reasons:string[];warning:string|null};
 audit:LoginAuditView[];
}

const Assertion=z.object({id:z.string().max(1400),rawId:z.string().max(1400).optional(),type:z.string().max(20),
 response:z.object({clientDataJSON:z.string().max(12000),authenticatorData:z.string().max(12000),signature:z.string().max(3000),userHandle:z.string().max(200).nullable().optional()}).strip(),
}).strip();
export const PasskeyAssertion=Assertion;
export const PasskeyRegistration=z.object({id:z.string().max(1400),rawId:z.string().max(1400).optional(),type:z.string().max(20),
 response:z.object({clientDataJSON:z.string().max(12000),attestationObject:z.string().max(60000),transports:z.array(z.string().max(20)).max(8).optional()}).strip(),
}).strip();
/** Proof of the current login factors (reauthentication) — which fields are needed depends on the current mode. */
export const ReauthInput=z.object({
 password:z.string().min(1).max(128).optional(),
 token:z.string().min(1).max(200).optional(),
 totp:z.string().min(6).max(10).optional(),
 backupCode:z.string().min(10).max(20).optional(),
 passkey:Assertion.optional(),
}).strict();
export const ModeChangeInput=z.object({mode:LoginMode,revokeOtherSessions:z.boolean().default(true),acknowledgeRemoteRisk:z.boolean().optional()}).strict();
