# AgentOS v0.1.52 마이그레이션 통합 인계

이 디렉터리는 새 로컬 사본 `notes/iso/agentos-0152-integration`에만 있다. 기준은 `notes/iso/agentos-0151`의 **작업 트리**(`package.json` 0.1.51, 마지막 마이그레이션 `0062_native_manual_titles.sql`)이며, 그 소스 파일을 로컬 커밋 `8a29b38aba5ba01c025a13d50cf8bfb5662387cf`에 고정했다. 원본의 HEAD `d80cd51`은 더 오래된 버전이므로 기준으로 사용하지 않았다. 후보 메타데이터, 원본 Git, 런타임 상태는 복사하지 않았다. 이 저장소에는 원격이 없다.

**반영 범위:** `packages/db/migrations/`에 SQL 세 개를 추가했다. 루트 사본에 기능 코드는 병합하지 않았다. `integration/patches/`는 기능 코드 본체를 나중에 별도로 병합하기 위한 산출물이다.

| 기능 | 작업자 사본 ID | 독립 기능 diff 기준 → 끝 | 원본 이름 → 통합 이름 |
|---|---|---|---|
| 작업 게시판 | `9eb21a5d` | `5d742b0` → `ab30c0a` | `0061_native_agent_boards.sql` → `0063_native_agent_boards.sql` |
| 작업공간 프로젝트 | `6d9bc6ac` | `f28419c` → `ea242cc` | `0064_workspace_projects.sql` 유지 |
| 콘텐츠 전달 | `1e6cde6a` | `4831ad0` → `86d96ed` | `0061_content_forwarding.sql` → `0065_content_forwarding.sql`; `-- aos:compat expand` 추가 |

게시판은 기존 `0060_native_task_graphs.sql`의 테이블을 참조한다. `0062`까지 기존 SQL 파일은 수정하지 않았다. `compatMarkerSince='0042'`는 호환 표식 도입 시점으로, 마지막 버전 번호가 아니므로 그대로 두었다. 실행 코드에서 두 옛 `0061` 파일명을 상수로 참조하지 않는다. 게시판의 SQL 테스트와 그래프 테스트는 `0063`을 참조하도록 패치했고, 그래프 테스트는 기존 `0058 → 0060` 인접성 및 `0060 < 0063`을 모두 확인한다. 작업공간의 `0064` 테스트 상수와 문서 참조는 유지했다.

## 패치 적용

- `patches/migrations.patch`: SQL 통합만. 이 사본에는 이미 반영되어 있다.
- `patches/{board,workspace,delivery}.v0151.patch`: 위 로컬 v0.1.51 소스 기준으로 조정한 **비SQL** 패치. 세 개 모두 각각 `git apply --check` 통과. SQL을 빼 두어 중복 생성하지 않는다.
- `patches/*.feature.patch`: 작업자 기준~끝 diff의 비SQL 참조본(옛 파일명 참조 교체). `*.files.tsv`는 파일 인벤토리, `overlap.tsv`는 기능 간 공통 수정 파일이다. 실제 적용은 `.v0151.patch`를 사용한다.
- 게시판 패치 조정: v0.1.51의 하위 세션 제목 처리 방식을 유지하고 `boardQuiet` 가드만 더했다. 프로젝트 TODO의 UI 진단도 유지하고 게시판 픽스처를 별도로 반영했다. 작업공간 패치 조정: v0.1.51 변경 기록을 보존하고 새 항목만 삽입했다.
- 폐기한 임시 체크아웃에서 SQL → 게시판 → 작업공간 → 전달 순으로 `git apply --3way`를 확인했다. 작업공간 `CHANGELOG.md`만 충돌했다. **두 항목을 모두 보존**해 해결한다. 이후 전달의 적용 가능성을 보기 위해 시험에서만 충돌 파일의 작업공간 쪽 항목을 제외했다. 기능 통합 빌드/동작 시험이 아니며, `overlap.tsv`의 공통 파일(특히 `main.ts`, `native-agent.ts`, `run-taint.ts`, 라우트 정책)은 최종 병합에서 동작을 검증해야 한다. 작업공간 작업자 범위에는 TUI 시작 및 Discord/Slack 커넥터 연결 전체가 포함되어 있지 않다.

## 업그레이드 지원 범위 및 검증

지원·검증 출발점은 v0.1.51(`0062`까지 적용, 미배포 `0061` 변형 미적용)이다. `aos_migrations.name`은 **전체 파일명** 기본키다. 과거 두 파일은 같은 숫자를 썼지만 같은 이력 키가 아니었다. 옛 `0061_native_agent_boards.sql` 또는 `0061_content_forwarding.sql`을 이미 적용한 작업자 개발 DB는 새 이름의 SQL이 다시 실행되어 기존 테이블과 충돌할 수 있으므로 **지원하지 않는다**. 이력 삭제·이름 바꾸기·덮어쓰기 또는 이를 숨기는 `IF NOT EXISTS` 변경을 하지 않았다.

`node integration/verify-upgrade.ts` (Node v24.22.1)로 실제 `SqliteDatabase.migrate()` 실행. 세 개의 별도 Node 프로세스로 합성 SQLite DB 생성/종료 → 업그레이드/종료 → 재시작/재호출을 각각 수행했다. Control 서버 전체나 운영 서비스를 재기동한 것이 아니다. 합성 DB는 `integration/tmp/upgrade-*`에만 생성하고 종료 후 정리한다.

- 이력 55 → 58 → 58개. 신규 적용 순서 `0063 → 0064 → 0065`, 기존 이력 및 타임스탬프 보존, 재시작 시 신규 이력도 그대로 유지.
- 합성 프로젝트 2개·세션 3개(수동 제목 포함), 실행·이벤트·할당·TODO 이력·그래프 및 노드의 행 전체와 기존 스키마 객체 정의를 비교했다. 새 테이블은 처음엔 비어 있었으며 이후 삽입한 게시판·작업공간 연결·전달·자동화 클레임의 행도 재시작 뒤 보존됐다.
- 세 SQL을 Control의 `classifyMigration`으로 `expand` 판정. FK 위반·유일 제약 위반 입력 거부, `PRAGMA foreign_key_check` 0행, `PRAGMA integrity_check` `ok`.
- 실행 근거: `logs/upgrade.log`, `logs/normalized-patches.log`, `logs/*.combined.log`, `logs/build.log`, `logs/vitest-migrations.log`.
- Node v24.22.1에서 `tsc --noEmit && vite build --config apps/web/vite.config.ts` 통과(번들 경고만). `vitest run tests/integration/zero-downtime-migrations.test.ts tests/integration/native-task-graph.test.ts -t 'migration|Migration'`은 4개 통과, 31개 필터 제외. 앞선 무필터 실행은 120초 도구 제한으로 종료됐으며 전체 테스트 통과를 의미하지 않는다.
