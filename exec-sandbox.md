---
title: exec 샌드박스 (Docker·경량 VM)
nav_order: 32
---

# exec 샌드박스: OS 샌드박스·Docker·경량 VM
{: .no_toc }

에이전트의 `exec`(명령 실행)를 어디서 격리할지 고른다. 설정 `agent.execSandbox`.
{: .fs-5 }

| 값 | 동작 |
|---|---|
| `auto` (기본) | OS 샌드박스(macOS sandbox-exec, Linux Landlock)가 되면 그것, 안 되면 Docker, 그다음 경량 VM. 모두 안 되면 exec를 끄고 설치 안내 |
| `os` | OS 샌드박스만 |
| `docker` | 명령마다 짧게 사는 컨테이너 |
| `lightvm` | macOS: Apple `container`(컨테이너마다 경량 VM), Linux: Docker의 Kata·gVisor 런타임 |

## Docker 백엔드
- 작업 폴더만 같은 절대경로로 마운트한다. 루트는 읽기 전용, `/tmp`는 tmpfs, 모든 capability 제거, `no-new-privileges`, 프로세스·메모리·CPU 상한, 내 uid:gid로 실행한다.
- 컨테이너에는 HOME·PATH·LANG·TERM·TMPDIR만 넘어간다. AgentOS의 비밀 환경변수는 넘어가지 않는다.
- 기계 전체 모드에서는 홈을 읽기 전용으로 마운트하고 AgentOS 보호 경로는 빈 tmpfs로 가린다.
- 이미지 `agent.execSandboxImage`(기본 `node:24-bookworm-slim`), 네트워크 `agent.execSandboxNetwork`(`bridge` 또는 `none`).
- 명령당 약 0.3~0.5초가 더 든다.
