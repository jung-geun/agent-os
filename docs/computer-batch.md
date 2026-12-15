# 빠른 화면 조작 ①: 스크린샷 왕복 제거와 동작 묶음

OpenAI Skydive(2026-12)는 화면을 모델에 연속으로 보내 "스크린샷 요청 → 동작 → 다시 스크린샷" 왕복을 없앴다. AgentOS에는 실시간 영상 입력이
없으므로 같은 효과를 세 가지로 낸다. 구현: `apps/control/src/computer-batch.ts`(공통), `computer-guest.ts`(게스트 컴퓨터), `png-scale.ts`.

## 대상과 도구

| 대상 | 도구(누가) | 구현 |
|---|---|---|
| 공유 데스크톱 화면(격리 Chromium이 AgentOS 웹 데스크톱을 띄움) | `agent_os_screen` (외부 에이전트: Hermes/Codex MCP, OpenClaw 플러그인) | `shell-screen.ts` |
| macOS VM(VZ) · Linux 컴퓨터(컨테이너) | `agent_os_macos_vm` `input` | `vz-sandbox-service.ts`, `linux-computer-service.ts` → `computer-guest.ts` |
| 브라우저(실제 Chrome, 안 되면 샌드박스 Chromium) | 네이티브 에이전트 `browser` | `native-agent-tools.ts` |

## 동작

1. **결과에 화면 자동 첨부.** 동작 뒤 화면이 멈출 때까지(두 번 연속 같은 캡처, 속도별 상한 0.8~2.5초) 기다려 결과에 이미지를 붙인다.
   에이전트가 마지막으로 본 화면과 같으면 이미지 없이 "변화 없음"만 보낸다. 좌표가 이미지 픽셀에 묶이지 않는 대상(브라우저 ref, VM의 논리
   1280x800 좌표)은 이미지를 1280x800 안으로 줄인다. 공유 데스크톱 화면은 좌표 = 이미지 픽셀이라 크기를 그대로 둔다.
2. **동작 묶음.** 한 호출에 최대 20단계. 첫 실패에서 멈추고 몇 번째 단계가 왜 실패했는지와 그 시점 화면을 돌려준다.
   - `browser`: `{action:"batch", actions:[{action:"fill",ref:"e3",text:"…"}, …]}` — goto/back/forward/reload/click/type/fill/select/hover/check/uncheck/key/scroll/wait.
   - `agent_os_screen`: `{action:"batch", frameId, actions:[{action:"click",x,y}, {action:"double_click",x,y}, {action:"wait",ms}, …]}`.
   - `agent_os_macos_vm`: `{action:"input", id, leaseId, actions:[{kind:"click",x,y}, {kind:"wait",ms}, …]}` (`input` 대신).
   - 묶음은 확인을 건너뛰지 못한다: 공유 데스크톱 화면은 모든 단계의 좌표·risk를 입력 전에 검사(외부 연결의 risk 단계가 하나라도 있으면 전체 거절),
     VM은 단계마다 기존 `input`(리스·소유자 제어·권한 재확인)을 그대로 거친다. 네이티브 `browser`는 권한 모드·안전 확인 카드에 모든 단계를
     나열한다(`browser`에는 읽기 전용 동작이 없어 단계별 판단 = 호출 판단).
3. **속도** `computer.actionSpeed` (slow | normal | fast, 기본 normal): 단계 사이 쉬는 시간(0.6초/0.08초/0), slow에서 커서 이동 애니메이션,
   화면 안정 대기 상한.
4. **사용자 우선.** 공유 데스크톱에서 사람이 포인터를 움직이거나 데스크톱을 바꾸면(`SharedDesktopService.ownerActivityAt`) 진행 중 묶음이 다음
   단계 전에 멈추고 "사용자가 조작해 멈춤"을 돌려준다. VM·Linux는 소유자가 제어권을 가져가 단계가 거절되면, 샌드박스 브라우저는 소유자 제어 중
   거절되면 같은 결과로 멈춘다. 실제 Chrome 창에서 사람이 직접 조작하는 것은 감지하지 못한다.
5. **컨텍스트 정리.** 화면 도구 결과의 이미지는 최신 3장만 남기고 오래된 것은 `[이전 화면 이미지: …생략됨]`으로 바꾼다. 자르는 지점은 4장마다만
   움직여 캐시된 프롬프트 앞부분이 그 사이 그대로다. 사용자 사진·다른 도구는 건드리지 않고 기록(트랜스크립트)은 그대로 둔다.

## 측정

`tests/integration/computer-batch-measure.test.ts` (가짜 모델·가짜 화면, 실제 도구 코드). 5단계 폼 채우기:
브라우저 8 → 3 모델 호출, 게스트 컴퓨터 12 → 7(입력마다 화면) → 3(묶음). `COMPUTER_BATCH_REPORT=<파일>`로 표를 남긴다.
