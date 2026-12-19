# 웹 콘솔 UI 토큰과 공통 규칙

웹 콘솔(apps/web)의 모든 창·셸이 따르는 색·크기 토큰과 버튼·입력·카드 규칙입니다. 토큰 정의는 `apps/web/src/style.css` 한 곳에만 있고, 앱 스타일시트는 토큰을 **읽기만** 합니다(같은 이름을 다시 정의하지 않음). 새 화면이나 다른 작업은 이 문서를 기준으로 맞춥니다.

## 테마 (라이트 · 다크)

- 설정 > 표시 > **외형 > 테마**: `시스템 따라가기`(기본) · `라이트` · `다크`. 구현은 `apps/web/src/color-scheme.ts`입니다.
- 저장: 브라우저 프로필마다 `localStorage['agent-os.color-scheme.v1']`(`light`|`dark`, 시스템이면 키 없음)에 저장합니다. 같은 출처의 창(데스크톱 셸, 모바일 셸, 따로 연 창, 다른 탭, Mac 앱 창)은 모두 같은 값을 읽고, `storage` 이벤트로 바로 따라 바뀝니다. 서버에는 저장하지 않습니다. 공유 데스크톱은 여러 기기가 함께 보는 화면이라 기기마다 다른 밝기 선택을 한 문서에 넣지 않았고, 첫 화면을 그리기 전에 적용하려면 로컬 값이 있어야 하기 때문입니다.
- 적용: `<html data-color-scheme="light|dark">`. `apps/web/index.html`의 인라인 스크립트(`colorSchemeBootScript`와 똑같은 내용이며 테스트로 확인)가 첫 프레임을 그리기 전에 붙이고, `main.tsx`의 `installColorSchemeSync()`가 이후 바뀌는 것(시스템 설정 변경, 다른 창에서 고른 값)을 따라갑니다. `meta[name=theme-color]`도 같이 바꿉니다(라이트 `#edf3f9`, 다크 `#121417`).
- Mac 앱: `시스템 따라가기`는 WKWebView가 알려 주는 `prefers-color-scheme`, 곧 Mac 앱 자체의 모양 설정(시스템/라이트/다크)을 따릅니다.
- 메뉴바 빠른 토글은 두지 않습니다. 한 번 정하면 잘 바꾸지 않는 설정이고, 기본값이 이미 OS(또는 Mac 앱)를 따르며, 모바일 상단바에는 자리가 없습니다. Spotlight에서 "외형"을 찾으면 설정이 열립니다.
- 어떤 요소에든 `data-color-scheme="light"`나 `"dark"`를 붙이면 그 아래만 다른 테마가 됩니다(테마 미리보기가 이렇게 그립니다). 다만 이렇게 되는 것은 토큰과 `light-dark()`뿐이고, `[data-color-scheme="dark"] .x` 같은 범위 규칙은 문서 루트를 기준으로 적용됩니다.

## 색 토큰

| 토큰 | 역할 |
|---|---|
| `--bg` | 창 뒤 바탕 |
| `--surface` | 창, 카드, 입력 칸 |
| `--surface-2` | 차분한 채움: 코드, 표 머리, 안쪽 카드, 그래프 바탕 |
| `--surface-3` | 호버·눌림 채움, 비활성 버튼 |
| `--text` · `--text-strong` | 본문 · 제목 |
| `--muted` | 보조 글자(`--surface`, `--surface-2` 위에서 4.5:1 이상) |
| `--border` · `--border-strong` | 구분선 · 입력/버튼 테두리, 그래프 축 |
| `--accent` | 주 버튼·선택 채움 |
| `--accent-text` | 강조색 글자·링크(`--surface` 위에서 읽힘). 글자에는 `--accent`가 아니라 이것을 씁니다 |
| `--accent-ink` | `--accent` 위의 글자 |
| `--accent-soft` | 옅은 강조 채움: 보조 버튼 호버, 선택된 행 |
| `--error` · `--success` · `--warning` | 상태 글자색(`--surface`와 각 `-soft` 위에서 읽힘) |
| `--error-soft` · `--success-soft` · `--warning-soft` | 상태 바탕 |
| `--error-fill` | 파괴적 동작 채움(흰 글자) |
| `--focus` | 포커스 링 |
| `--selection` · `--selection-ink` | 텍스트 선택 |

macOS 스타일 앱 키트(`mac-app/`)의 `--mac-*`는 다크에서 위 토큰을 그대로 씁니다(`mac-app.css`).

### 토큰이 아닌 색

- 앱 스타일시트에서 토큰이 아닌 색은 `light-dark(라이트, 다크)`로 씁니다. 그 앞에 라이트 값만 쓴 같은 선언을 한 번 더 둡니다(`light-dark()`를 모르는 엔진을 위한 대비책). 예: `color:#3d5468;color:light-dark(#3d5468,#b3bec9)`.
- 사용자 정의 속성(`--x:…`)에는 `light-dark()`를 쓰지 않고 `[data-color-scheme="dark"] .범위{--x:…}` 규칙으로 다크 값을 둡니다. 예: 작업 관리자 `--tm-*`, 기록 그래프 `--mh-series-*`, 사용량 통계 `--usage-*`, 아이콘 타일 `.tone-*`.
- SVG `stroke`/`fill`도 같습니다. 밝은 선·채움(격자, 그래프 바탕, 글자 테두리)이 다크에서 그대로 남지 않게 토큰이나 `light-dark()`를 씁니다. `color-mix(…, white)`는 다크에서 밝은 상자가 되므로 `var(--surface)`와 섞습니다.
- 데이터 계열 색(그래프 선, 막대)은 다크에서 더 밝은 값으로 바꿔 `--surface-2` 위에서 3:1 이상(글자로도 쓰이면 4.5:1 이상)이 되게 합니다.
- 다른 창 범위에서 남의 부품 색을 덮는 임시 규칙(`[data-color-scheme="dark"] .내창 .남의부품{…}`)은 만들지 않습니다. 그 부품의 스타일시트를 고칩니다.

## 크기 토큰

| 토큰 | 값 | 쓰는 곳 |
|---|---|---|
| `--control-h` | 42px | 페이지 안의 버튼·입력 |
| `--control-h-sm` | 30px | 툴바, 표, 행 안의 버튼 |
| `--control-r` | 5px | 버튼 모서리 |
| `--field-r` | 4px | 입력 칸 모서리 |
| `--card-r` | 8px | 카드, 그룹 상자 |

글자: 창 제목 18px, 구역 제목(h2) 16px, 본문 14px, 보조 12–13px. 창 안쪽 여백 18/22px.

## 버튼

| 역할 | 클래스 | 모양 |
|---|---|---|
| 주 버튼 | `<button>`(클래스 없음) · `<MacButton>` | `--accent` 채움, `--accent-ink` 글자 |
| 보조 | `.secondary` · `<MacButton role="secondary">` | `--surface` 바탕, `--border-strong` 테두리, `--accent-text` 글자(키트는 `--mac-text`). 호버 `--accent-soft` |
| 위험 | `.danger` · `<MacButton role="destructive">` | `--surface` 바탕, `--error` 테두리·글자. 호버 `--error-soft`. 채운 빨강이 필요하면 `--error-fill` |
| 링크형 | `.link` | 테두리·바탕 없음, `--accent-text` 밑줄 글자, 높이 제한 없음 |
| 소형 | `.mac-small`(`<MacButton small>`), 표·툴바 안 버튼 | `--control-h-sm` 30px, 13px 글자 |
| 링크인 버튼 | `a.button`(`.secondary` 가능) | 다른 앱·페이지를 여는 링크를 버튼 모양으로 |
| 비활성 | `:disabled` | 창 안에서는 `--surface-3` 바탕, `--muted` 글자(대비 2.5:1 이상) |

- 모든 앱 버튼은 위 역할 중 하나이고, 크기는 `--control-h`이거나 툴바·표·행 안이면 `--control-h-sm`입니다. 버튼마다 높이·글자 크기를 따로 정하지 않습니다.
- 아이콘만 있는 버튼은 `<MacIconButton label>`(접근 가능한 이름과 툴팁이 같음)을 씁니다.

## 입력

`input`, `select`, `textarea`: `--surface` 바탕, `--border` 테두리, `--field-r` 모서리, 안쪽 여백 9px 11px, 높이는 `--control-h`에 맞춥니다. 자리표시자 글자는 `--muted`, 커서는 `--accent-text`, 포커스는 `--focus` 3px 링입니다. 키트의 팝업(`select.mac-popup`)은 다크에서 화살표가 따로 있습니다.

## 카드 · 그룹 상자

`--surface`(창 바탕이 `--surface`이면 `--surface-2`) 바탕, `--border` 1px 테두리, `--card-r` 모서리. 키트의 그룹(`<MacGroup>`)은 `--mac-group-bg`/`--mac-group-border`를 쓰고, 이 값은 다크에서 토큰을 따릅니다.

- 다크에서 카드(키트 그룹 상자 `.mac-group-box`, 표 상자 `.mac-table-scroll`, 설정 구역 `.settings-detail>section` 등)는 창보다 한 단계 밝은 `--surface-2`입니다. 그 안에서는 `--surface`·`--surface-2`·`--surface-3`이 한 단계씩 올라갑니다(`style.css`). 라이트에서 흰 카드 위의 흰 입력·표 행·안쪽 패널이 다크에서 카드보다 어둡게 가라앉지 않게 하기 위해서입니다(명도 역전).
- 그래서 라이트에서 흰색인 면은 다크 값을 숫자로 박지 않고 `light-dark(#fff,var(--surface))`로 씁니다. 그러면 카드 안에서도 카드 색을 따릅니다.
- 라이트에서 옅은 회색 위에 놓인 흰 카드는 다크에서 바깥보다 살짝 어두워집니다(밝은 면일수록 어두운 쪽으로 뒤집기 때문). 이런 카드가 눈에 띄게 가라앉으면 바깥을 `--surface`로, 카드를 `--surface-2`로 맞춥니다.

## 확인 방법

- `tests/integration/ui-window-audit.test.ts`: 모든 창을 데스크톱 420/760/1200/1600, 모바일 390/768 폭에서 잽니다. `UI_AUDIT_SCHEME=light|dark|system-dark|system-light`(콘솔과 같은 방식으로 적용하고 루트 속성까지 확인), Chrome이 없는 개발 서버에서는 `UI_AUDIT_CHROMIUM=1`을 씁니다.
- `tests/integration/mobile-shell-browser.test.ts`: 셸 전체(상단바, Dock, 탭바, 계정·알림·런처·메뉴바 팝오버)를 다크로 열어 첫 프레임 속성, 글자 대비 4.5:1, 밝게 남은 상자를 확인합니다.
- `tests/integration/color-scheme.test.ts`: 저장·해석 규칙, index.html 부트 스크립트, 외형 화면(창 사이 동기화, 시스템 변경 따라가기)을 확인합니다.
- 눈으로 확인: `scripts/ui-shots.sh <폴더> [dark,light]`(개발 서버에서 약 15–20분)이 모든 창을 420·1200px로, 데스크톱 셸 장면(여러 창 겹침, 메뉴바·Dock·리소스 위젯, 팝오버, 스포트라이트, 420px 모바일 셸)을 테마마다 찍습니다. 폴더마다 접촉 인쇄 `sheet-NN.png`, 밝은 칸 목록 `bright.md`(다크에서 16px 칸 90% 이상이 밝으면 밝은 상자), 명도 문자 지도 `*.map.txt`(`' '`=`--bg`, `.`=`--surface`, `:`=`--surface-2`, …, `@`=밝음)가 생기고, 창의 `report.json`에는 화면 스캔(`visual`: 밝은 상자·밝은 테두리·밝은 그림자·SVG 색·명도 역전·큰 면 목록, `tests/integration/ui-visual-scan.ts`)이 붙습니다. 숫자 감사가 0건이어도 흰 패널 안 어두운 카드, 밝게 남은 테두리·구분선, 라이트용 그래프·아이콘 색, 그림자 안의 흰 줄은 이것으로 찾습니다. `UI_SHOTS_COMPARE=<전 폴더>:<후 폴더>`로 같은 테마 두 묶음의 픽셀 차이를 냅니다(라이트 회귀 확인).
