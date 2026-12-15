---
title: 시스템 리소스·메모리·디스크 정리
nav_order: 20
---

# 시스템 리소스·메모리·디스크 정리
{: .no_toc }

1. TOC
{:toc}

## 리소스 위젯

소유자 리소스 위젯과 상세 화면은 호스트 가동 시간, macOS 커널의 메모리 압력(녹색·노란색·빨간색)과 호스트의 외부 공인 IP를 표시한다.

공인 IP 확인 시 AgentOS 호스트가 `https://api64.ipify.org`에 직접 요청하므로 해당 서비스에 호스트의 외부 IP가 전달된다. 결과와 실패는 5분간 캐시하며 실패 시 확인 불가로 표시한다. 에이전트 API·화면에는 공인 IP를 제공하지 않는다.

## 메모리·디스크 지표

상시 CPU/GPU/RAM/디스크/네트워크/전력 위젯과 상세는 단일 5초 stream을 공유한다.

- RAM 사용·가용 추정·캐시·Free는 같은 값이 아니며 캐시를 가용에 다시 더하지 않는다.
- 전력은 SMC PSTR 시스템 전력이지 벽전력 추정이 아니다.
- 위젯의 가동 시간은 호스트 기준이며 메모리 압력 녹색·노랑·빨강은 macOS 커널 표본을 따른다.

### 프로세스 상세

상세 화면 상단의 CPU·메모리·디스크·네트워크 탭에서 프로세스 이름/PID/UID 검색과 열 정렬을 제공한다.

- libproc의 논리 코어당 CPU 사용률(1코어 100%), 누적 CPU 시간, 스레드, RSS, 디스크 읽기·쓰기와 `nettop`의 프로세스별 네트워크 바이트·패킷을 표시한다.
- 디스크·네트워크는 표본 간 전송률과 관측 카운터를 구분한다.
- `nettop`은 관측 중인 소켓의 귀속량이므로 프로세스 전체 수명 합계나 물리 `en*` 호스트 그래프와 같지 않으며 소켓 종료로 줄어들 수 있다.
- 사용자 정보는 계정 이름이 아니라 유효 UID다.
- 프로세스 정보는 실제 소유자에게만 제공하며 에이전트 도구와 화면에는 전달하지 않는다. 명령 인자·파일 경로·연결 주소는 수집하지 않는다.
- 첫 표본, 권한 부족, PID 재사용, counter 초기화나 네트워크 미관측은 측정 불가로 남기며 0으로 만들지 않는다.
- Apple Silicon macOS에서 `pnpm metrics:build`로 호스트 helper를 다시 빌드해야 한다. `pnpm build`만으로는 helper가 갱신되지 않는다.

## 메모리·디스크 예산

compute 예산은 `max(0, Docker MemTotal - max(1024MiB, unmanaged RSS + 512MiB))`다.

- 실제 spec/generation 예약과 15초 표본 TTL을 유지한다.
- macOS critical(level 4)은 차단하고 warning(level 2)은 측정한 free+회수 가능한 file/purgeable cache가 요청+512MiB 이상일 때만 허용한다.
- speculative 중복·wired·compressed·swap을 가용으로 세지 않고 측정 실패는 fail-closed다. VM 안 가용량이 호스트에 반환된 RAM이라는 뜻은 아니다.

Docker disk reserve는 5GiB이며 실제 DockerRootDir/containerd backing mount와 Mac backing 볼륨의 **즉시** 여유 중 작은 값이다. APFS ImportantUsage 회수 포함 가용 추정은 이 하드 reserve와 다르다. 스냅샷·이미지·build cache를 자동 prune하지 않는다.

## 리소스 정리

```sh
node --import tsx scripts/clean-resources.ts
```

기본적으로 정리 후보를 미리 보여준다. `--apply`는 미리보기의 확인 문자열을 대화식으로 입력해야 하며, 24시간 이상 된 소유자의 안전한 npm 콘텐츠 캐시 파일 중 신원·크기·시간이 유지된 항목만 삭제한다.

- pnpm 저장소·사용자 파일·설치 의존성·백업·Docker 객체·APFS 스냅샷은 삭제하지 않는다.
- 선택된 할당량과 실제 가용 용량 변화는 별개이며 APFS 회수 가능 추정량의 강제 삭제를 보장하지 않는다.
- 메모리 sync/purge는 기존 소유자 승인과 별도의 저널을 따른다.
- 정리 전 `pnpm metrics:build`로 호스트용 native helper를 빌드해야 한다.
- helper는 파일을 전용 격리 디렉터리로 원자 이동한 뒤 inode를 재확인해 삭제한다. 경합으로 다른 파일이 잡히면 삭제하지 않고 복원하거나 격리 경로와 함께 보존하므로 소유자가 확인해야 한다.
- 실행 중인 패키지 관리자 탐지는 관측 시점 검사이며 외부 프로세스의 시작을 원천적으로 잠그지는 않는다.
