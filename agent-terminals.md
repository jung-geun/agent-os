---
title: 에이전트 터미널 (herdr·Ghostty)
nav_order: 30
---

# 에이전트 터미널: herdr-core 기반 에이전트 세션
{: .no_toc }

Claude Code·Codex 같은 CLI 에이전트, AgentOS 대화(`agentos chat`), 셸을 **계속 살아 있는 터미널**에서 돌리고, 작업 중·답 기다림·대기 상태를 한눈에 보며 직접 입력하거나 메인 에이전트가 제어하게 하는 기능이다. 데스크톱의 **에이전트 터미널** 앱(`/terminals`)에서 연다.
{: .fs-5 }

1. TOC
{:toc}

## 구조
- 런타임은 [herdr-core](https://github.com/herdrdev/herdr-core)(`hc`)다. 터미널 화면은 Ghostty의 VT 코어(libghostty-vt)로 그려지고, 아무도 붙어 있지 않아도 hc 서버 안에서 계속 돈다. AgentOS는 터미널을 새로 만들지 않고 `hc` CLI를 호출한다.
- AgentOS로 만든 터미널에는 라벨 `agentos=1`, `agentos.kind`(shell·agent·agentos), `agentos.by`(owner 또는 에이전트 세션 ID)가 붙는다. 이 Mac의 hc 서버에 있는 다른 터미널(herdr나 Ghostty에서 직접 만든 것)도 목록에 함께 보인다.
- hc가 없으면 앱이 설치 안내를 보여 준다: <https://herdr.dev>.
- 터미널 안의 프로그램은 **사용자 로그인 셸**(이 Mac은 zsh, `-l -i`)로 시작한다. 그래서 `~/.zshrc`·`~/.zprofile`에 둔 PATH(`~/.local/bin`, nvm 등)가 그대로 적용되어 `claude`, `codex`, `node`를 찾는다. 빈 셸 터미널도 로그인 셸이다. 다른 셸을 쓰려면 Control 환경 변수 `AGENTOS_TERMINAL_SHELL`.

## 웹 앱
- **목록**: 답 기다림 → 작업 중 → 대기 → 끝남 순서. 상태는 herdr의 working / blocked / idle 판정을 그대로 쓴다.
- **터미널 보기**: 화면을 1초마다 갱신하고, 아래 입력칸에 쓰고 Enter로 보낸다. 답을 기다리는 프로그램에는 입력이 질문의 답으로 들어간다. Enter·Esc·Ctrl+C·화살표·y/n 버튼이 있다.
- **모아 보기**: 실행 중인 터미널 전부의 마지막 몇 줄을 타일로 보여 준다.
- **새 터미널**: 종류(셸, CLI 에이전트, AgentOS 대화), 명령, 이름, 작업 폴더.
- **명령 복사 / Ghostty로 열기**: `hc attach t3` 명령을 복사해 아무 터미널에서나 붙을 수 있다. Ghostty.app이 설치돼 있으면 버튼 하나로 Ghostty 창이 그 터미널에 붙는다.

## 에이전트 `terminal` 도구
| action | 하는 일 |
|---|---|
| `list` | 터미널과 상태 |
| `create` | `{kind, command, name, cwd}`로 새 터미널 (예: `kind:"agent", command:"claude"`) |
| `read` | 화면과 최근 기록 |
| `send` | 글을 붙여 넣고 Enter (답 기다리는 중이면 `force` 필요) |
| `keys` | `ctrl+c`, `enter`, `esc`, `up`, `y` 등 정해진 키 |
| `wait` | 작업이 멈출 때까지(답 기다림·대기·끝남) 기다림 |
| `interrupt` / `kill` / `remove` | 중단, 끝내기, 끝난 터미널 지우기(AgentOS로 만든 것만) |

{: .warning }
> 터미널 안의 프로그램은 exec 샌드박스 밖에서 이 Mac 사용자 권한으로 돈다. 누가 도구를 쓸 수 있는지는 설정 `terminal.agents`로 정한다: `off`, `main`(기본, 메인 에이전트만), `all`(하위 에이전트도 — 자기가 만든 터미널만).
