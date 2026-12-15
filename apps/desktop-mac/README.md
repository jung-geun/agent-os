# AgentOS for macOS (apps/desktop-mac)

AgentOS 웹 데스크톱을 macOS 네이티브 앱으로 띄우는 셸입니다. SwiftUI·AppKit에 WKWebView를 쓰고, 외부 의존성 없는 SwiftPM 패키지입니다(macOS 14 이상).

## 기능

| 기능 | 내용 |
| --- | --- |
| 웹 데스크톱 | Control 주소(기본 `http://127.0.0.1:4310`, 설정에서 변경)를 창 하나 또는 전체 화면(⌃⌘F)으로 엽니다. 로그인 세션 쿠키는 WebKit 기본 저장소(`WKWebsiteDataStore.default()`)에만 있습니다. |
| 링크 | Control과 같은 origin만 앱 안에 남고, 다른 사이트(http/https)는 기본 브라우저로 엽니다. 같은 origin의 새 창(내보내기, 미리 보기)은 세션을 공유하는 앱 창으로 엽니다. 다운로드는 `~/Downloads`에 저장합니다. |
| 메뉴 막대 아이콘 | 작업 중(SF Symbol `sparkles`)/대기(`sparkle`)/로그인 필요/연결 안 됨 상태와 기다리는 질문·승인 수. 클릭하면 빠른 채팅 팝오버, 오른쪽 클릭하면 메뉴. |
| 빠른 입력(런처) | 전역 단축키 ⌥Space(설정에서 ⌃⌥Space, ⇧⌘Space, 끔 선택), 앱 안에서는 ⇧⌘K. 입력을 새 대화로 에이전트에게 보내거나(↩, ⌘↩는 보내고 채팅 열기), 앱 이름(`/vault`, `자동화` …)을 입력해 웹 데스크톱 앱을 엽니다. |
| 알림 센터 | 웹 페이지의 `new Notification(…)`(에이전트 채팅 알림)이 macOS 알림 센터로 갑니다. 앱이 직접 확인하는 새 질문·MCP 승인도 창이 뒤에 있을 때 알립니다. 알림을 누르면 그 대화를 엽니다. |
| Dock 배지 | 기다리는 질문 + MCP 승인 수(20초마다 확인, 웹이 `badge`를 보내면 그 값). |
| 기타 | 로그인 시 자동 실행(SMAppService), 시스템 다크 모드 따르기(또는 라이트/다크 고정), 창 크기·위치·전체 화면·마지막 페이지 복원, Dock 메뉴, 확대/축소, 뒤로/앞으로, 웹 검사기(설정에서 켤 때만). 창을 닫아도 앱은 메뉴 막대에 남고 ⌘Q로 종료합니다. |

### 인증

앱은 자격 증명을 저장하지 않습니다. 로그인은 앱 창의 웹 로그인 화면에서 하고, 메뉴 막대 상태와 빠른 입력은 그 세션 쿠키를 요청 시점에 WebKit 저장소에서 읽어 웹과 같은 방식으로 Control API를 부릅니다(`Origin` 헤더 = Control origin, 쓰기 요청은 `/api/owner/session`의 CSRF 토큰). 쿠키는 메모리에만 있고 URLSession은 쿠키 저장소·캐시 없이(ephemeral) 리디렉션을 따르지 않습니다.

Control에 공개 주소(`https://…`)가 설정되어 있으면 로컬 주소(`127.0.0.1:4310`)로는 로그인 API가 `403 Unexpected request host`로 거절됩니다. 앱은 시작할 때 이를 감지해 공개 주소를 입력하라는 화면을 보여 줍니다. 빌드할 때 `--url`로 미리 넣을 수도 있습니다.

## 웹 ↔ 네이티브 브리지

`window.webkit.messageHandlers.agentos.postMessage({v:1, type, …})`로 세 가지만 받습니다. 앱은 **최상위 문서이면서 설정된 Control origin**에서 온 메시지만 처리하고, 키 목록·길이·형식을 다시 검사합니다(`Sources/DesktopCore/BridgeMessage.swift`).

| type | 필드 | 제한 |
| --- | --- | --- |
| `notify` | `title`, `body?`, `tag?`, `sessionId?` | 제목 200자, 본문 1000자, 제어 문자·bidi 제거, tag `[A-Za-z0-9:._-]{1,128}`, sessionId UUID, 10초에 8개 |
| `badge` | `count` | 0–99999 정수, 0이면 지움 |
| `openExternal` | `url` | http/https, 호스트 필수, 사용자 이름·비밀번호 금지, 2048자, 10초에 5개 |

웹 쪽 모듈은 `apps/web/src/native-bridge.ts`(`nativeNotify`, `nativeBadge`, `nativeOpenExternal`, `isNativeShell`, `subscribeNativeCommands`)입니다. 앱 밖(일반 브라우저)에서는 모든 호출이 `false`를 돌려주는 no-op입니다.

앱은 문서 시작 시 작은 사용자 스크립트(`BridgeScript.swift`)를 Control origin의 최상위 문서에만 넣습니다: `window.agentosNative`, 알림 센터로 이어지는 `Notification` 대체 클래스(서비스 워커 알림은 거절해 `new Notification`으로 돌아가게 함), 알림 클릭을 페이지에 돌려주는 함수. 확인용으로 `AgentOS --print-bridge-script <origin>`이 그 스크립트를 출력합니다.

## 빌드·설치

필요한 것: macOS 14+, Xcode 또는 Command Line Tools(`xcode-select --install`), Swift 6.

```sh
# 테스트 + 빌드 → apps/desktop-mac/.build/app/AgentOS.app (ad-hoc 서명)
scripts/desktop-mac-build.sh --test

# 공개 주소를 기본값으로 넣고 ~/Applications 에 설치한 뒤 실행
scripts/desktop-mac-build.sh --url https://agent.example.com --install --open

# Developer ID로 서명(hardened runtime + timestamp)
scripts/desktop-mac-build.sh --identity "Developer ID Application: …"
```

- 빌드 결과는 `apps/desktop-mac/.build/`(업그레이드 계획이 무시하는 숨김 경로)에만 생깁니다. 아이콘은 빌드 때 `apps/web/public/icon-512.png`로 만듭니다(소스 트리에 바이너리 없음).
- `--install`은 `~/Applications/AgentOS.app`이 이 앱(`ai.agentos.desktop`)일 때만 교체합니다.
- ad-hoc 서명은 이 Mac에서만 문제없이 열립니다. 다른 Mac에 배포하려면 Developer ID 서명과 공증(`xcrun notarytool submit … --wait`, `xcrun stapler staple`)이 필요합니다.
- 에이전트 셸처럼 sandbox 안에서 빌드하면 스크립트가 SwiftPM의 manifest sandbox를 끕니다(`--disable-sandbox`, 이 패키지는 의존성이 없음).

### 테스트

```sh
swift test --package-path apps/desktop-mac            # 설정 저장, Control 주소, URL 허용 규칙, 브리지 메시지, API 파서, 런처
pnpm vitest run tests/integration/native-bridge.test.ts   # 웹 브리지 모듈
```

Command Line Tools만 있으면 swift-testing 매크로 플러그인 경로가 필요할 수 있습니다: `scripts/desktop-mac-build.sh --test`가 알아서 붙입니다.

### 실행 확인(자동)

```sh
apps/desktop-mac/.build/app/AgentOS.app/Contents/MacOS/AgentOS --exit-after 10 --snapshot /tmp/agentos.png
```

10초 뒤 스스로 종료하고, 그 전에 창 내용을 PNG로 저장합니다(웹 페이지 또는 연결 안내 화면). `open --args`로는 인자가 전달되지 않는 환경이 있어 실행 파일을 직접 부릅니다.

## 설정 저장 위치

`defaults read ai.agentos.desktop`: Control 주소, 단축키, 메뉴 막대·상태 확인·알림 켜기, 화면 모드, 웹 검사기, 마지막 페이지 경로(쿼리·프래그먼트 제외, 로그인·API 경로 제외), 전체 화면 여부, 창 위치. 쿠키·토큰·비밀번호는 저장하지 않습니다. 로그인 세션을 지우려면 앱에서 로그아웃하거나 `~/Library/WebKit/ai.agentos.desktop`을 지웁니다.

## 소스 구성

- `Sources/DesktopCore/` — UI 없는 규칙(테스트 대상): `ControlAddress`(주소 검증·origin 비교), `NavigationPolicy`(앱 안/브라우저/거절, 기억할 경로), `BridgeMessage`(브리지 검증·속도 제한), `BridgeScript`(주입 스크립트), `Settings`(UserDefaults 저장), `AgentAPI`(요청 헤더, 응답 파서, 쿠키 매칭, 상태·알림 계산, 런처 목록), `LauncherAction`.
- `Sources/AgentOS/` — 앱: `AppDelegate`, `MainWindowController`(WKWebView·탐색·다운로드·대화상자·브리지), `StatusItemController`·`QuickChat`(메뉴 막대·팝오버), `Launcher`(패널·전역 단축키), `NotificationService`, `SettingsWindow`(설정·로그인 항목), `MainMenu`, `AgentClient`, `AppModel`.
- `Resources/Info.plist`. 서명용 entitlements(hardened runtime일 때 마이크·카메라: 웹 음성 대화·사진 첨부)는 저장소에 두지 않고 빌드 스크립트가 빌드 때 만듭니다(AgentOS 자체 업그레이드는 entitlements 파일을 받지 않음).
