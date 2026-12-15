---
title: Docker 콘솔
nav_order: 19
---

# Docker 소유자 콘솔
{: .no_toc }

1. TOC
{:toc}

`/docker`의 기본 **호스트 엔진** 보기는 AgentOS 객체뿐 아니라 선택된 Docker 엔진의 다른 프로젝트도 표시한다.

## 표시 항목

- 엔진 버전·컨텍스트·CPU/메모리 한도와 실제 Docker 데이터 디스크/호스트 backing 여유를 구분한다. 엔진의 메모리 한도는 Mac 전체 RAM이나 VM의 실제 상주량이 아니다.
- 컨테이너 이름/이미지/ID/서비스 검색, 프로젝트·상태 필터, 상태 검사, 공개 포트, CPU·RAM·PID 수를 표시한다. CPU 100%는 논리 코어 1개 기준이고 미측정은 0이 아니다.
- 상세에서 마운트·네트워크·재시작 정책을 읽는다. 환경변수·명령/secret 배열은 DTO에 반환하지 않는다.
- 이미지·네트워크·볼륨은 별도 탭에서 실제 엔진의 제한된 목록과 관찰된 컨테이너 참조를 표시한다. 수집 실패와 미제공 용량은 빈 목록이나 0이 아니라 확인 불가로 표시한다. 이 리소스를 삭제하거나 prune하지 않는다.
- 로그는 명시 버튼으로만 조회하며 최근 200줄과 bounded 출력이다. stdout/stderr framing을 해석하고 잘림을 알린다. 로그는 신뢰되지 않는 텍스트로 escape해 표시한다.

## 제어와 보호

- **시작·중지·재시작**은 정확한 컨테이너 이름 확인과 관찰한 시작 시각을 요구한다. full 64 hex ID를 사용하며 이름 변경·재시작·상태 충돌을 서버가 다시 검사한다. 불확실한 응답은 자동 재전송하지 않는다.
- AgentOS control-plane DB, AgentOS/OpenShell-managed runtime은 보호 이유와 함께 변경을 거부한다. 개별 런타임의 journal/종료 확인을 raw Docker 조작으로 우회하지 않는다.
- 호스트 범위에 임의 API passthrough·exec·생성·삭제·prune·임의 endpoint/context 선택을 제공하지 않는다. 기존 **AgentOS 격리 객체** 탭의 tenant-scoped 이미지/볼륨/네트워크 기능은 별도 경계로 유지한다.

## 갱신 정책

목록/리소스는 single-flight·bounded sample과 5초 UI 갱신을 사용한다. 숨김·비활성 창·인증 오류에는 자동 조회를 중지한다. one-shot stats의 연속 CPU counter를 비교하므로 큰 엔진에서도 목록 끝 객체가 계속 미측정으로 남지 않는다.

## API

실제 owner 세션 전용이며 mutation에는 session-bound CSRF가 필요하다. owner-shaped delegated principal도 중앙 route policy와 별도 guard에서 거부한다.

```text
GET  /api/docker/host
GET  /api/docker/host/containers/:id
GET  /api/docker/host/containers/:id/logs?tail=200
POST /api/docker/host/containers/:id/actions
     {action:"start"|"stop"|"restart",confirmName,expectedStartedAt}
```
