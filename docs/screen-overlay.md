# 화면 표시층 (Skydive식 ③)

웹 공유 데스크톱의 **AgentOS 내부 화면**과 **게스트 컴퓨터(VZ/Linux)** 뷰어 위에 에이전트의 그림·동작 표시·정지 UI를 겹칩니다.
실제 Mac 화면(투명 창)은 하지 않습니다. 표시층은 저장하지 않는 일회성 정보이며 공유 데스크톱 문서에는 들어가지 않습니다.

## 전달 경로
`ScreenOverlay`(apps/control/src/screen-overlay.ts) → `SharedDesktopService.emit` → 공유 데스크톱 SSE(`/api/shared-desktop/events`)의
`overlay` / `agent-signal` 이벤트(소유자 연결에만) → `SharedDesktopClient.onEvent` → `screen-overlay-store.ts` → `ScreenOverlayLayer`.
새로 연결한 화면에는 아직 사라지지 않은 그림이 한 번 다시 보내집니다.

## 에이전트 도구 `screen_overlay` (선택 도구: `enable_tools`로 불러옴)
```
{target?:'screen'|'computer', computerId?:uuid, width, height,     // 좌표가 가리키는 스크린샷 크기
 shapes:[{type:'point',x,y,label?} | {type:'circle',x,y,r?=28,label?} | {type:'rect',x,y,w,h,label?}
        | {type:'arrow',x,y,x2,y2} | {type:'text',x,y,text}],      // 최대 16개, 좌표는 스크린샷 픽셀
 pin?:boolean, ttlSec?:1..60, clear?:boolean}                       // 기본: 설정 시간(6초) 뒤 자동으로 사라짐; pin이면 고정; clear만 보내면 지우기
```
`target:'computer'`에서 `computerId`를 생략하면 모든 게스트 컴퓨터 뷰어에 보입니다.

## 동작 자동 표시
에이전트가 성공한 클릭·이동·드래그·입력·키·스크롤은 그 위치에 커서(클릭은 파문)를 약 2초 보여 줍니다.
- 게스트 컴퓨터: `ScreenOverlay.observeComputerInput`이 서비스의 `input`을 감쌉니다(에이전트 접근만).
- AgentOS 화면: `observeScreen`이 `shellScreen.computer`와 `externalComputer`를 감쌉니다(main.ts). shell-screen.ts는 바꾸지 않았습니다.

## 정지
동작 중(그림·동작 표시 후 8초, 또는 AgentOS 화면 모니터가 `agent` 모드)이면 표시층에 **정지** 단추가 나오고 **Esc 두 번**(0.9초 안)이 같은 일을 합니다.
기존 취소 경로를 그대로 씁니다: native 실행 `POST /api/native-agent/runs/:id/cancel`, Pi 실행 `POST /api/runs/:id/cancel`, 외부 화면 연결은 소유자 `POST /api/shell/screen/control {action:'stop'}`.
이벤트의 `run`(`native`|`run`|`screen`)이 어떤 경로를 쓸지 정합니다.

## ①(동작 묶음·자동 첨부)과의 계약: 사람 입력 신호
사람이 조작 가능한 뷰어(게스트 컴퓨터)에서 에이전트가 동작 중일 때 포인터·휠·키(Esc 제외) 입력이 있으면 웹이 초당 1회 이하로
`POST /api/screen-overlay/human-input {target:'screen'|'computer', computerId?}`(소유자 세션+CSRF, 에이전트 deny)를 보냅니다. 서버는
1. 공유 데스크톱 버스에 `agent-signal` 이벤트를 보냅니다: `{signal:'pause', reason:'human-input', target, computerId?, at(ms), pauseMs:3000}`
   (웹은 "사람 입력 감지 · 에이전트 일시정지"를 표시).
2. 같은 프로세스의 소비자를 위해 `ScreenOverlay.onHumanInput(listener)`, `humanInputAt(target,computerId?)`, `humanPaused(target,computerId?)`를 제공합니다.

**이 계층은 신호만 보냅니다.** 에이전트의 다음 동작을 실제로 멈추거나 재개하는 것은 ①의 몫입니다: 동작을 실행하기 전에 `humanPaused(...)`가 true인지 보고
(`pauseMs` 동안 또는 `at`보다 새 신호가 없을 때까지) 기다리거나 사람에게 되묻도록 하세요. 신호는 저장되지 않으며 서버 재시작 시 사라집니다.

## 설정 (agentos_settings, 소유자·manager)
- `computer.overlay.enabled` (기본 true) — 그림과 동작 표시 전체. 정지 단추/Esc는 동작 중이면 항상 나옵니다.
- `computer.overlay.ttlSeconds` (1~60, 기본 6)
- `computer.overlay.color` (`auto`=콘솔 테마 강조색 `--screen-overlay-accent`, 기본 #1266dc, 또는 `#rrggbb`)
- `computer.overlay.textBackground` (`auto`=`--screen-overlay-surface` 흰색, 또는 `#rrggbb`)
