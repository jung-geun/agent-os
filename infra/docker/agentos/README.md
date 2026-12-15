# AgentOS Docker 이미지

`ghcr.io/jung-geun/agentos` — npm 패키지(`scripts/build-npm-package.ts`, [docs/release.md](../../../docs/release.md))를
`node:24 bookworm-slim`에 설치한 이미지입니다. 코드는 Linux 네이티브 에디션 그대로이고, 설치 방식(`installMethod`)이 `container`입니다
([docs/editions.md](../../../docs/editions.md)). 데이터(설정·비밀·DB·볼트·작업 공간)는 모두 `/data` 볼륨에 있습니다.

| 태그 | 언제 |
|---|---|
| `edge`, `dev` | dev 브랜치에 push할 때마다 |
| `latest`, `main` | main 브랜치에 push할 때마다 |
| `X.Y.Z`, `X.Y` | 태그 `vX.Y.Z` (베타 태그 `vX.Y.Z-beta.N`은 그 이름만) |
| `sha-<짧은 커밋>` | 모든 빌드 |

플랫폼: `linux/amd64`, `linux/arm64`. 빌드: [Containerfile](Containerfile), 워크플로: [infra/github/workflows/docker-publish.yml](../../github/workflows/docker-publish.yml)
(dev 미러가 `.github/workflows/`로 복사합니다).

## 실행

```sh
docker run -d --name agentos --restart unless-stopped --stop-timeout 120 \
  -p 127.0.0.1:4310:4310 -v agentos-data:/data ghcr.io/jung-geun/agentos:edge
```

- 브라우저에서 **http://127.0.0.1:4310** 을 엽니다. 다른 호스트 포트나 `localhost` 이름을 쓰려면 그 주소를 알려 주세요:
  `-p 127.0.0.1:8080:4310 -e AGENT_OS_ORIGIN=http://localhost:8080` (Control은 요청의 Host/Origin이 이 값과 같을 때만 받습니다).
- `-p 127.0.0.1:…` 처럼 **이 컴퓨터의 루프백에만** 게시하세요. 다른 기기에서 쓰려면 HTTPS 역방향 프록시(Caddy, Tailscale, Cloudflare)를 앞에 두고
  웹 콘솔의 원격 접속 설정(`publicUrl`, HTTPS만)을 쓰세요. `AGENT_OS_ORIGIN`은 http 루프백 이름(localhost, 127.0.0.1, [::1])만 받습니다.
- `--stop-timeout 120`: `docker stop`이 보내는 SIGTERM에 감독 프로세스가 Control을 멈춤 상태로 만들고 진행 중인 일을 정리한 뒤 끝냅니다(보통 몇 초).
  기본 10초가 지나면 Docker가 강제 종료하므로 넉넉히 줍니다.
- `--network host`는 쓰지 마세요: 이미지가 `AGENT_OS_LISTEN_HOST=0.0.0.0`이라 호스트의 모든 인터페이스에 열립니다(그때는 `-e AGENT_OS_LISTEN_HOST=127.0.0.1`).

Compose:

```yaml
services:
  agentos:
    image: ghcr.io/jung-geun/agentos:edge
    restart: unless-stopped
    stop_grace_period: 120s
    ports: ["127.0.0.1:4310:4310"]
    volumes: ["agentos-data:/data"]
volumes:
  agentos-data: {}
```

## 첫 설정 — 소유자 계정

첫 시작 때 컨테이너가 `/data`를 설정합니다(비밀 값, bootstrap secret, 볼트 `/data/vault`). 소유자 계정은 **컨테이너 안에서** 만듭니다:

```sh
docker exec -it agentos agentos owner bootstrap        # 아이디·이름·비밀번호를 묻습니다 (비밀번호는 화면에 안 보임)
```

그다음 http://127.0.0.1:4310 에서 로그인합니다. 스크립트에서는 `docker exec -i agentos agentos owner bootstrap --username me --password-stdin < pwfile`.

왜 웹 첫 화면에서 바로 등록하지 않나: 첫 등록과 복구(`/api/owner/bootstrap`, `/recover`)는 **직접 루프백 연결**(소켓 상대 주소 127.0.0.1)과
0600 `private/bootstrap-secret`을 함께 요구합니다. 게시한 포트로 들어온 연결은 컨테이너 안에서 브리지 게이트웨이 주소(예: 172.17.0.1)로 보여서
이 조건을 만족하지 못합니다 — 이 규칙은 컨테이너라고 풀지 않았습니다. `docker exec`는 컨테이너 안의 루프백에서 보내므로 조건이 그대로 지켜지고,
`docker exec`를 할 수 있는 사람(= 호스트의 Docker 권한자)만 등록할 수 있습니다. 웹 첫 화면도 이 명령을 안내합니다.

비밀번호를 잊으면: `docker exec -it agentos node --import /usr/local/lib/node_modules/@agentos-ai/agentos/node_modules/tsx/dist/loader.mjs /usr/local/lib/node_modules/@agentos-ai/agentos/scripts/agent-os.ts reset-password --home /data`,
로그인 보안(2차 인증·토큰) 잠김은 `docker exec -it agentos agentos auth reset`.

## 모델 연결

웹 콘솔의 설정 → 모델 연결에서 API 키(OpenAI, Anthropic, 호환 API 등)를 넣습니다. 키는 `/data/private/model-providers`에 0600으로 저장됩니다.
구독 로그인(Claude Code, Codex CLI 등)의 자격 증명은 컨테이너의 `HOME=/data/home` 아래에 남아 볼륨과 함께 유지됩니다.

## 업데이트 = 이미지 교체

컨테이너 안의 설치본은 고치지 않습니다. `agentos update`, 에이전트의 `agentos_upgrade` 제안·승인, 릴리스 태그 자동 적용은 모두
"이미지를 새 태그로 교체하세요"(409 `container_image_update`)로 거부합니다.

```sh
docker pull ghcr.io/jung-geun/agentos:edge
docker stop -t 120 agentos && docker rm agentos
docker run -d --name agentos … (위와 같은 옵션, 같은 -v agentos-data:/data) ghcr.io/jung-geun/agentos:edge
```

새 버전은 시작할 때 DB 마이그레이션을 적용합니다. 되돌리기는 이전 태그(`sha-…` 또는 `X.Y.Z`)로 다시 만드는 것이지만, 새 버전이 DB를 바꿨다면
옛 버전이 읽지 못할 수 있으니 **교체 전에 백업**하세요.

## 백업

컨테이너를 멈춘 상태에서 볼륨을 통째로 묶습니다(비밀 값이 들어 있으니 안전한 곳에, 권한 0600으로).

```sh
docker stop -t 120 agentos
docker run --rm -v agentos-data:/data:ro -v "$PWD":/backup debian:bookworm-slim tar -C /data -czf /backup/agentos-data-$(date +%Y%m%d).tgz .
docker start agentos
# 복원: 새 볼륨에 tar -xzf 로 풀고(소유자 uid 940 유지: tar --same-owner, root로 실행), 같은 이미지로 시작
```

바인드 마운트(`-v /srv/agentos:/data`)를 쓰면 그 폴더는 uid 940 소유·0700이어야 합니다: `sudo install -d -m 0700 -o 940 -g 940 /srv/agentos`.

## 제한 (Linux 네이티브 규칙: 없는 것은 꺼진 채로 시작)

- **Docker·VM 기능 없음**: 이미지에 Docker CLI·소켓이 없어 Linux 컴퓨터(Docker), 격리 브라우저, Mem0, 샌드박스 gateway, VM은 꺼져 있습니다.
  호스트의 `/var/run/docker.sock`을 넣지 마세요(호스트 root와 같은 권한이 됩니다).
- **브라우저 엔진 없음**: Chromium을 넣지 않았습니다(약 400 MB). 웹 검색·가져오기(web_search/web_fetch)는 됩니다.
- **에이전트 범위는 작업 공간**: 컨테이너로 판별되어 exec는 `/data/native-workspace` 안에서 Landlock 격리(`native-exec-sandbox`)로 실행됩니다.
  `agentos doctor`의 Landlock 항목은 securityfs를 못 읽어 경고로 보이지만 격리 자체는 동작합니다.
- 데스크톱 기능(음성 출력, 키체인/Secret Service, 로그인 시 자동 시작)은 없습니다. 자동 시작은 `--restart unless-stopped`.
- 포함한 도구: git, curl, poppler(pdftotext), ps. 그 밖의 도구가 필요하면 이 이미지를 FROM 으로 한 이미지를 만드세요.

## 직접 빌드

```sh
docker buildx build -f infra/docker/agentos/Containerfile -t agentos:local --load .     # 저장소 루트에서, 이 컴퓨터의 아키텍처
docker buildx build --platform linux/amd64,linux/arm64 -f infra/docker/agentos/Containerfile -t <레지스트리>/agentos:tag --push .
```

빌드 인자: `AGENTOS_VERSION`(패키지 버전, 기본 package.json 버전 + `+g<커밋>`), `AGENTOS_REVISION`(커밋), `NODE_VERSION`(기본 24.22.1).
빌드 컨텍스트에서 빠지는 것은 [Containerfile.dockerignore](Containerfile.dockerignore)가 정합니다(루트 `.dockerignore` 대신). `vendor/openshell-sdk-0.1.6.tgz`가
컨텍스트에 있어야 합니다(dev 브랜치에는 있음).
