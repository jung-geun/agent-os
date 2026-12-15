---
title: CLI 에이전트 엔진 (Antigravity·Muse Code)
nav_order: 9
---

# CLI 에이전트 엔진: Google Antigravity와 Meta Muse Code
{: .no_toc }

공식 벤더 CLI(Antigravity `agy`, Muse Code `muse`)를 설치해 두면 메인 에이전트가 `spawn_agent`의 `engine`으로 작업 전체를 그 CLI에 맡길 수 있다. 이 CLI들은 **모델 프로바이더가 아니다**. AgentOS는 공식 바이너리를 수정 없이 헤드리스 모드로 실행하고 표준 출력만 읽는다.
{: .fs-5 }

1. TOC
{:toc}

## 이용약관 경계

- AgentOS는 CLI의 OAuth 토큰이나 자격 증명 파일을 읽거나 복사하거나 재사용하지 않는다(CLI가 자기 자격 증명을 직접 읽는다).
- CLI의 모델을 프록시하지 않는다. CLI가 자기 도구로 작업을 끝내고 AgentOS는 최종 답 텍스트만 받는다.
- 로그인은 **본인 터미널**에서 한다. AgentOS를 통해 로그인하지 않는다.

## 설치와 로그인

설치·업데이트·상태 확인은 제어판의 모델 연결(AI 프로바이더) 화면의 프로바이더 추가 흐름에 있는 CLI 항목에서 한다. 터미널에서 직접 설치해도 된다.

| | Antigravity | Muse Code |
|---|---|---|
| 실행 파일 | `agy` | `muse` |
| 설치 | `curl -fsSL https://antigravity.google/cli/install.sh \| bash` | `curl -fsSL https://dev.meta.ai/install.sh \| bash` |
| 위치 | `~/.local/bin/agy` | `~/.local/bin/muse` |
| 로그인 | 터미널에서 `agy` 실행 → Google 계정 로그인 → `/exit` | 터미널에서 `muse` 실행 → 브라우저 로그인(또는 `/login`) |
| 업데이트 | `agy update` | 공식 설치 스크립트 재실행 |
| 헤드리스 실행 | `agy -p "<프롬프트>" --output-format stream-json` | `muse exec --json --workspace <폴더> --prompt-file <파일>` |

AgentOS가 설치·업데이트할 때는 위 공식 스크립트 URL만 https로 내려받고 다른 호스트로의 리다이렉트는 거부한다. 설치 상태(설치 여부, 버전, 로그인 상태 `로그인됨/로그인 필요/확인 불가/설치 안 됨`, 최신 버전)가 화면에 나온다. 벤더가 로그인 상태 명령을 공식 문서화하지 않아 로그인 확인은 `확인 불가`로 나올 수 있다(Antigravity는 `agy usage`로 대신 확인).

## 쓰는 법

에이전트에게 요청하거나 `spawn_agent`에 `engine`을 지정한다.

```text
"Antigravity로 이 저장소의 린트 오류를 고치게 해 줘"
→ spawn_agent {role:"coding", engine:"antigravity", cwd:"/Users/me/project", task:"…"}
```

- 엔진은 `native`(기본, AgentOS 에이전트), `antigravity`, `muse-code` 중 하나다. 소유자가 요청했을 때만 쓰도록 에이전트에게 안내되어 있다.
- CLI는 `cwd`에서 헤드리스로 돌고 자기 모델·자기 도구를 쓴다. AgentOS의 도구는 넘겨지지 않고 `tier`·`model`·`effort`는 적용되지 않으며 자동 재시도도 하지 않는다. 최종 답이 하위 에이전트의 결과가 된다.
- 설정(화면에서 변경): 실행 파일 경로, 모델, 실행 인자 템플릿, 제한 시간(기본 30분, 10초~6시간), 출력 상한(기본 4 MB), **자동 업데이트**(24시간마다 확인, CLI가 실행 중이 아닐 때만 적용, 기본 꺼짐).

## 보안·주의

- 실행 환경은 최소 환경이다. Control의 자격 증명은 전달되지 않고 벤더가 문서화한 API 키 변수(`GEMINI_API_KEY`, `META_API_KEY`)만 Control 환경에 있을 때 해당 CLI에게 전달된다. CLI는 별도 프로세스 그룹에서 돌고, 멈추면 그 하위 프로세스까지 종료된다.
- 에이전트를 **작업공간 제한 모드**(`agent.restrictToWorkspace`)로 쓰면 CLI가 AgentOS의 실행 제한 밖에서 돌게 되므로 CLI 엔진을 쓸 수 없다고 표시된다.
- CLI 에이전트도 같은 사용자 권한으로 파일을 수정하고 명령을 실행할 수 있다. 신뢰하는 저장소에서만 맡긴다.
- 벤더 CLI의 옵션·출력 형식은 바뀔 수 있다. Muse Code의 `--json` 이벤트 형식은 문서화되어 있지 않아 AgentOS가 느슨하게 읽고 안 되면 일반 텍스트로 처리한다.
