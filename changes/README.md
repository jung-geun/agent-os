# 변경 기록 조각

PR마다 `CHANGELOG.md`를 고치는 대신 이 폴더에 파일을 하나 추가합니다. 그래서 여러 PR이 같은 줄에서 충돌하지 않습니다.

- 파일 이름: `<이슈 번호>-<짧은 이름>.md` (소문자, 숫자, 하이픈). 예: `112-discord-click.md`
- 내용: 사용자가 알아야 할 변화를 목록 항목으로 씁니다. 제목(`#`)은 쓰지 않습니다.

```md
- **Discord 버튼 시간 초과 수정**: 확인 카드의 버튼이 바로 답을 받습니다. ([#112](https://github.com/jung-geun/agent-os/issues/112))
```

버전을 올릴 때 `python3 scripts/changelog-collect.py X.Y.Z`가 조각과 `## Unreleased` 내용을 새 버전 항목으로 모으고 파일을 지웁니다. 이전 버전의 기록은 바꾸지 않습니다. `--check`는 형식만 확인합니다.
