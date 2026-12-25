#!/usr/bin/env python3
"""Release notes from CHANGELOG.md: everything since the last good release, withdrawn versions in between included.

release-notes.py VERSION --since PREVIOUS [--repo OWNER/NAME] [--changelog FILE]
"""
import argparse
from pathlib import Path
import re

LIMIT = 120_000  # GitHub refuses a body over 125,000 characters


def key(version):
    return tuple(int(part) for part in version.split('-')[0].split('.'))


def sections(text):
    found = re.split(r'^## \[(\d+\.\d+\.\d+[^\]]*)\][^\n]*\n', text, flags=re.M)
    return [(found[i], found[i + 1].strip()) for i in range(1, len(found), 2)]


def notes(text, version, since, repo):
    if key(since) >= key(version):
        raise ValueError(f'{since} is not older than {version}')
    items = [(v, body) for v, body in sections(text) if key(since) < key(v) <= key(version)]
    if not items or items[0][0] != version or not items[0][1]:
        raise ValueError(f'CHANGELOG.md has no changes for {version}')
    out = [f'## {since} 이후 바뀐 점', '']
    withdrawn = [v for v, _ in items[1:]]
    if withdrawn:
        out += [f'마지막 정상 릴리스인 {since} 이후의 전체 변경 사항입니다. 정식 릴리스로 남아 있지 않은 {", ".join(withdrawn)}의 변경도 포함합니다.', '']
    for v, body in items:
        if withdrawn:
            out += [f'### {v}에서 바뀐 점', '']
        # Links into the repository do not resolve on the release page.
        out += [re.sub(r'\]\((?!https?://|#)([^)\s]+)\)', rf'](https://github.com/{repo}/blob/v{version}/\1)', body), '']
    tail = ['## 설치', '', '```sh', f'curl -fsSL https://github.com/{repo}/releases/download/v{version}/install.sh | sh -s -- --version {version}', '```', '',
            f'전체 비교: https://github.com/{repo}/compare/v{since}...v{version}', '']
    head, end = '\n'.join(out), '\n'.join(tail)
    if len(head) + len(end) > LIMIT:
        head = head[:LIMIT - len(end) - 200].rsplit('\n', 1)[0] + f'\n\n(이하 생략: https://github.com/{repo}/blob/v{version}/CHANGELOG.md)\n\n'
    return head.rstrip('\n') + '\n\n' + end


if __name__ == '__main__':
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument('version')
    p.add_argument('--since', required=True)
    p.add_argument('--repo', default='jung-geun/agent-os')
    p.add_argument('--changelog', type=Path, default=Path(__file__).resolve().parents[1] / 'CHANGELOG.md')
    a = p.parse_args()
    print(notes(a.changelog.read_text(), a.version.removeprefix('v'), a.since.removeprefix('v'), a.repo), end='')
