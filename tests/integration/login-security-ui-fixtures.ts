import type {LoginSecurityStatus} from '@agent-os/contracts/login-security';

/** GET /api/owner/security as the 로그인 보안 page sees it on a busy install (long names, many sessions, remote access open). */
export const loginSecurityStatus:LoginSecurityStatus={
 mode:'password+2fa',
 modes:[
  {mode:'password',allowed:true,reason:null},
  {mode:'password+2fa',allowed:true,reason:null},
  {mode:'passkey-only',allowed:false,reason:'사용자 확인(PIN·생체 인식)으로 한 번 확인된 패스키가 필요합니다.'},
  {mode:'token',allowed:true,reason:null},
  {mode:'token+2fa',allowed:true,reason:null},
 ],
 totp:{enabled:true,confirmedAt:'2026-12-11T01:00:00.000Z'},
 passkeys:[
  {id:'7d1f0c1e-2b0a-4c55-9d43-1c2b3a4d5e61',name:'MacBook Pro Touch ID (회사 노트북, 아주 긴 이름 테스트)',createdAt:'2026-12-10T01:00:00.000Z',lastUsedAt:'2026-12-12T03:00:00.000Z',confirmed:true,userVerified:true,transports:['internal']},
  {id:'7d1f0c1e-2b0a-4c55-9d43-1c2b3a4d5e62',name:'YubiKey 5C',createdAt:'2026-12-11T01:00:00.000Z',lastUsedAt:null,confirmed:false,userVerified:false,transports:['usb']},
 ],
 passkeySupport:{available:true,rpId:'agentos.example.com',reason:null},
 backupCodes:{remaining:7,total:10},
 token:{issued:false,createdAt:null},
 trustedDevices:[{id:'0b5b7c55-7f3a-4a7e-8f0c-2a3c4d5e6f70',label:'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36',createdAt:'2026-12-11T02:00:00.000Z',expiresAt:'2027-01-10T02:00:00.000Z',lastUsedAt:'2026-12-12T02:00:00.000Z',current:true}],
 sessions:[
  {id:'s-current',createdAt:'2026-12-12T01:00:00.000Z',expiresAt:'2026-12-19T01:00:00.000Z',client:'100.101.102.103',userAgent:'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36',current:true},
  {id:'s-phone',createdAt:'2026-12-11T01:00:00.000Z',expiresAt:'2026-12-18T01:00:00.000Z',client:'2001:db8:85a3::8a2e:370:7334',userAgent:'Mozilla/5.0 (iPhone; CPU iPhone OS 19_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/19.1 Mobile/15E148 Safari/604.1',current:false},
 ],
 reauthenticatedUntil:null,
 reauthNeeds:{password:true,token:false,secondFactor:true,passkey:false},
 remote:{active:true,reasons:['공개 주소 agentos.example.com로 이 콘솔에 접속할 수 있습니다.'],warning:null},
 audit:[
  {at:'2026-12-12T03:00:00.000Z',type:'login.succeeded',summary:'비밀번호 + 2차 인증 로그인 (비밀번호+OTP) 100.101.102.103'},
  {at:'2026-12-12T02:59:00.000Z',type:'login.failed',summary:'OTP 실패: 코드 불일치 (100.101.102.103)'},
  {at:'2026-12-11T01:00:00.000Z',type:'mode.changed',summary:'로그인 방식: 비밀번호 → 비밀번호 + 2차 인증 (다른 세션 2개 종료)'},
 ],
};
