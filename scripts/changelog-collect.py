#!/usr/bin/env python3
"""Moves the change notes of merged pull requests (changes/*.md) into CHANGELOG.md when a version is made.

changelog-collect.py VERSION [--date YYYY-MM-DD] [--root DIR] [--check]

Each pull request adds its own file, changes/<issue>-<name>.md, so two of them never conflict in CHANGELOG.md. The notes, and what
stands under "## Unreleased", become the section of VERSION; the files are removed. Everything older stays exactly as it was: the
script refuses to write a changelog that lost a line. --check only validates the files.
"""
import argparse
import datetime
from pathlib import Path
import re
import sys

NAME = re.compile(r'^(\d+)-[a-z0-9][a-z0-9-]*\.md$')
VERSION = re.compile(r'^\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?$')


def fragments(root):
    """The note files in order of their issue number; README.md explains the folder."""
    found = []
    for path in (root / 'changes').glob('*'):
        if path.name == 'README.md' or path.name.startswith('.'):
            continue
        match = NAME.match(path.name)
        if not match:
            raise ValueError(f'changes/{path.name}: name it <issue>-<name>.md (lower case, digits and hyphens)')
        body = path.read_text(encoding='utf-8').strip()
        if not body.startswith('- '):
            raise ValueError(f'changes/{path.name}: write list items ("- **제목**: 설명")')
        if re.search(r'^#', body, flags=re.M):
            raise ValueError(f'changes/{path.name}: no headings')
        found.append((int(match[1]), path.name, path, body))
    return [(path, body) for _, _, path, body in sorted(found)]


def collect(text, version, date, bodies):
    if re.search(rf'^## \[{re.escape(version)}\]', text, flags=re.M):
        raise ValueError(f'CHANGELOG.md already has {version}')
    first = re.search(r'^## \[', text, flags=re.M)
    if not first:
        raise ValueError('CHANGELOG.md has no released version')
    head, rest = text[:first.start()], text[first.start():]
    intro, _, unreleased = head.partition('## Unreleased')
    notes = [part for part in [unreleased.strip(), *bodies] if part]
    if not notes:
        raise ValueError(f'no changes for {version}')
    out = intro.rstrip('\n') + f'\n\n## [{version}] - {date}\n\n' + '\n'.join(notes) + '\n\n' + rest
    if not out.endswith(rest) or any(line not in out for line in unreleased.splitlines()):
        raise ValueError('a line of the changelog would be lost')
    return out


def main(argv=None):
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument('version', nargs='?')
    p.add_argument('--date', default=datetime.date.today().isoformat())
    p.add_argument('--root', type=Path, default=Path(__file__).resolve().parents[1])
    p.add_argument('--check', action='store_true')
    a = p.parse_args(argv)
    try:
        items = fragments(a.root)
        if a.check:
            print(f'{len(items)} change notes')
            return 0
        version = (a.version or '').removeprefix('v')
        if not VERSION.match(version):
            raise ValueError('give the version as X.Y.Z')
        path = a.root / 'CHANGELOG.md'
        path.write_text(collect(path.read_text(encoding='utf-8'), version, a.date, [body for _, body in items]), encoding='utf-8')
    except ValueError as error:
        print(error, file=sys.stderr)
        return 1
    for note, _ in items:
        note.unlink()
    print(f'{version}: {len(items)} change notes')
    return 0


if __name__ == '__main__':
    sys.exit(main())
