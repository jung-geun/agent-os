# 배포

AgentOS를 설치하고 운영하는 방법을 한곳에 모았다. 자세한 절차는 각 문서를 본다.

| 방법 | 대상 | 문서 |
|---|---|---|
| 바로 설치 (`install.sh`, 릴리스 번들) | macOS arm64, Linux x64·arm64 | [README](README.md), [docs/release.md](docs/release.md) |
| 소스에서 설치 (개발용) | macOS arm64, Linux | [README](README.md), [docs/install.md](docs/install.md) |
| 컨테이너 (GHCR) | Docker | [infra/docker/agentos/README.md](infra/docker/agentos/README.md) |
| OS 이미지 (Fedora bootc) | x86_64 미니 PC·VM | [docs/editions.md](docs/editions.md) |

## 운영 원칙

- **개발과 운영 분리:** 변경은 개발 서버에 먼저 배포해 확인한다(`scripts/deploy-staging.sh`). 확인된 트리만 `dev` 브랜치에 올리고(`scripts/promote.sh push`), 안정되면 태그를 단다(`scripts/promote.sh tag vX.Y.Z`). 운영 인스턴스는 새 태그를 감지해 백업 → 적용 → 확인 → 실패 시 롤백 순서로 스스로 업데이트한다. 절차: [docs/release.md](docs/release.md), [docs/staging.md](docs/staging.md).
- **공개 저장소:** 공개 트리에는 개인정보·실제 운영 값이 들어가지 않는다. `scripts/sync-dev-branch.sh`는 push 전에 비밀값과 소유자가 정한 공개 금지 패턴(`AGENTOS_PUBLISH_DENY`, 기본 `~/.config/agentos/publish-deny.txt`)을 트리 전체에서 검사한다.
- **원격 접속·TLS:** 웹 콘솔은 127.0.0.1에서만 듣는다. 다른 기기에서는 SSH 로컬 터널, Tailscale Serve, Cloudflare Tunnel 같은 프록시를 쓴다. 설정은 제어판 › 원격 접속에서 한다.
