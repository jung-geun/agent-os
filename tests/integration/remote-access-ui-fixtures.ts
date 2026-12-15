// Realistic answers of the 원격 접속 page (apps/web/src/remote-access.tsx) for ui-window-audit.test.ts: Tailscale logged in with
// `tailscale serve` mapped, a named Cloudflare tunnel, trusted-proxy identity on, long user agents and a full audit list.
import type {RemoteAccessStatus,RemoteSession} from '@agent-os/contracts/remote-access';
const now=Date.parse('2026-12-09T09:30:00.000Z');
const iso=(minutesAgo=0)=>new Date(now-minutesAgo*60_000).toISOString();
const host='owner-mac.example.ts.net';

export const remoteAccessStatus:RemoteAccessStatus={
 controlPort:4310,localOrigin:'http://127.0.0.1:4310',
 publicOrigin:{stored:'https://'+host,running:'https://'+host,env:null,pendingRestart:false},
 tailscale:{installed:true,path:'/Applications/Tailscale.app/Contents/MacOS/Tailscale',version:'1.78.1',backendState:'Running',loggedIn:true,login:'owner@example.com',tailnet:'owner@example.com',magicDnsName:host,url:'https://'+host,
  serve:{entries:[{host:host+':443',path:'/',target:'http://127.0.0.1:4310',matchesControl:true,funnel:false},{host:host+':8443',path:'/grafana',target:'http://127.0.0.1:3000',matchesControl:false,funnel:false}],mapped:true,funnel:false},error:null},
 cloudflare:{installed:true,path:'/opt/homebrew/bin/cloudflared',version:'2024.11.1',tunnels:[{metrics:'127.0.0.1:20241',ready:true,connections:4,quickTunnel:null}],error:null},
 config:{tailscale:{trustIdentity:true,host:null},cloudflare:{trustIdentity:true,team:'example-homelab',audience:'4714c1358e65fe4b408ad6d432a5f878f08194bdb4752441fd56faefa9b2b6f2'},allowlist:['owner@example.com','owner.backup-account@another-domain.example']},
 commands:[
  {id:'tailscale-serve',provider:'tailscale',title:'tailnet에 콘솔 공개',description:'tailnet 안의 기기에서만 https://'+host+' 로 AgentOS 콘솔에 접속하게 합니다 (인터넷 공개 아님).',display:'/Applications/Tailscale.app/Contents/MacOS/Tailscale serve --bg --https=443 http://127.0.0.1:4310',runnable:true,blocked:null},
  {id:'tailscale-serve-off',provider:'tailscale',title:'공개 중지',description:'443 포트의 tailscale serve 연결을 끕니다.',display:'/Applications/Tailscale.app/Contents/MacOS/Tailscale serve --https=443 off',runnable:true,blocked:null},
  {id:'tailscale-serve-status',provider:'tailscale',title:'serve 상태 보기',description:'지금 tailscale serve가 연결한 주소를 보여 줍니다 (읽기 전용).',display:'/Applications/Tailscale.app/Contents/MacOS/Tailscale serve status',runnable:true,blocked:null},
  {id:'cloudflared-login',provider:'cloudflare',title:'Cloudflare 로그인',description:'브라우저에서 터널을 만들 도메인을 고릅니다.',display:'cloudflared tunnel login',runnable:false,blocked:'터미널에서 직접 실행하세요 (대화형이거나 계속 실행되는 명령입니다).'},
  {id:'cloudflared-create',provider:'cloudflare',title:'터널 만들기',description:'agentos라는 이름의 터널과 자격 증명 파일을 만듭니다.',display:'cloudflared tunnel create agentos',runnable:false,blocked:'터미널에서 직접 실행하세요 (대화형이거나 계속 실행되는 명령입니다).'},
  {id:'cloudflared-route',provider:'cloudflare',title:'도메인 연결',description:'공개 주소의 호스트 이름을 터널에 연결합니다. 먼저 Cloudflare Zero Trust에서 이 호스트에 Access 애플리케이션을 만드세요.',display:'cloudflared tunnel route dns agentos agentos.example-homelab.example',runnable:false,blocked:'터미널에서 직접 실행하세요 (대화형이거나 계속 실행되는 명령입니다).'},
  {id:'cloudflared-run',provider:'cloudflare',title:'터널 실행',description:'터널을 실행합니다. 상시 실행은 cloudflared service install을 참고하세요.',display:'cloudflared tunnel run --url http://127.0.0.1:4310 agentos',runnable:false,blocked:'터미널에서 직접 실행하세요 (대화형이거나 계속 실행되는 명령입니다).'},
 ],
 audit:[
  {at:iso(3),type:'login',summary:'Tailscale로 원격 로그인: owner@example.com (100.101.42.7)',via:'tailscale',identity:'owner@example.com'},
  {at:iso(40),type:'health',summary:'상태 확인 https://'+host+': AgentOS가 응답했습니다.'},
  {at:iso(41),type:'command',summary:'완료: /Applications/Tailscale.app/Contents/MacOS/Tailscale serve --bg --https=443 http://127.0.0.1:4310'},
  {at:iso(42),type:'command',summary:'실행: /Applications/Tailscale.app/Contents/MacOS/Tailscale serve --bg --https=443 http://127.0.0.1:4310'},
  {at:iso(90),type:'refused',summary:'허용 목록에 없는 Tailscale 로그인: guest-user-with-a-long-login@github',via:'tailscale',identity:'guest-user-with-a-long-login@github'},
  {at:iso(120),type:'ignored',summary:'신원 헤더를 믿지 않음: 이 Mac 자신의 tailnet 주소에서 온 요청입니다 (이 Mac에서는 비밀번호로 로그인하세요).',via:'tailscale',identity:'owner@example.com'},
  {at:iso(300),type:'settings',summary:'신뢰 프록시 설정: Tailscale 끔 · Cloudflare 끔 · 허용 0명 → Tailscale 켬 · Cloudflare 켬 · 허용 2명'},
  {at:iso(301),type:'public-origin',summary:'공개 주소: (없음) → https://'+host},
 ],
 candidates:['https://'+host,'https://agentos.example-homelab.example'],
 checkedAt:iso(0),
};
export const remoteSessions:{items:RemoteSession[]}={items:[
 {id:'5f0c2b7e-9a41-4c55-8d0e-3b1f6a2c9d10',via:'password',identity:null,createdAt:iso(30),expiresAt:iso(-10050),client:'127.0.0.1',userAgent:'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.2 Safari/605.1.15',current:true},
 {id:'8d3e1f42-1b7a-4f0e-9c3d-6a5b4e2d1c0f',via:'tailscale',identity:'owner@example.com',createdAt:iso(3),expiresAt:iso(-10077),client:'100.101.42.7',userAgent:'Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.2 Mobile/15E148 Safari/604.1',current:false},
 {id:'2a9b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d',via:'cloudflare',identity:'owner.backup-account@another-domain.example',createdAt:iso(1440),expiresAt:iso(-8640),client:'203.0.113.45',userAgent:'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',current:false},
]};
