#!/usr/bin/env python3
"""Run GitHub CI and neo staging (in parallel, or neo first with --tests full); resume and publish explicitly."""
import argparse
from concurrent.futures import ThreadPoolExecutor
import fcntl
import json
from pathlib import Path
import re
import subprocess
import sys
import time

ROOT = Path(__file__).resolve().parents[1]


def require(condition, message):
    if not condition:
        raise ValueError(message)


def matches(pattern, value):
    return isinstance(value, str) and re.fullmatch(pattern, value) is not None


def validate(ci, neo, run):
    require(all(isinstance(record, dict) for record in (ci, neo, run)), 'Invalid verification records')
    require(ci.get('ok') is True and ci.get('command') == 'ci'
            and matches(r'ci/[A-Za-z0-9._/-]+', ci.get('branch'))
            and matches(r'[0-9a-f]{40}', ci.get('commit'))
            and matches(r'[0-9a-f]{64}', ci.get('sourceHash')), 'Invalid CI push record')
    require(neo.get('ok') is True and neo.get('health') == 'ready' and neo.get('tests') == 'passed'
            and neo.get('sourceHash') == ci['sourceHash'], 'neo did not pass on the same source')
    require(run.get('status') == 'completed' and run.get('conclusion') == 'success'
            and run.get('event') == 'push' and run.get('headSha') == ci['commit']
            and run.get('headBranch') == ci['branch'], 'GitHub CI did not pass for this candidate')


def save(path, value, *, compact=False):
    tmp = path.with_suffix('.tmp')
    options = {'separators': (',', ':')} if compact else {}
    tmp.write_text(json.dumps(value, **options) + '\n')
    tmp.replace(path)


def load(path):
    return json.loads(path.read_text())


def last_json(path):
    last = None
    with path.open() as stream:
        for line in stream:
            if line.startswith('{'):
                last = line
    return json.loads(last) if last else {}


def step(state, name, command):
    result = state / (name + '.json')
    if result.exists():
        return load(result)
    log = state / (name + '.log')
    with log.open('w') as output:
        rc = subprocess.run(command, stdout=output, stderr=subprocess.STDOUT, check=False).returncode
    require(rc == 0, f'{name} failed ({rc}): {log}')
    value = last_json(log)
    require(value.get('ok') is True, f'{name} did not report success: {log}')
    save(result, value)
    return value


def verify_both(state, ci_command, neo_command, tests):
    # The full suite is there to catch a GitHub failure before anything is pushed: neo first, then the candidate.
    if tests == 'full':
        neo = step(state, 'neo', neo_command)
        return step(state, 'ci', ci_command), neo
    with ThreadPoolExecutor(max_workers=2) as pool:
        ci_job = pool.submit(step, state, 'ci', ci_command)
        neo_job = pool.submit(step, state, 'neo', neo_command)
        return ci_job.result(), neo_job.result()


def gh(repo, *args):
    return json.loads(subprocess.check_output(['gh', *args, '-R', repo], text=True, timeout=60))


def wait_for(query, done, seconds):
    end = time.monotonic() + seconds
    while True:
        value = query()
        if done(value):
            return value
        left = end - time.monotonic()
        if left <= 0:
            raise TimeoutError('Still pending on GitHub; rerun the same command and --state to continue')
        time.sleep(min(30, left))


def check_assets(repo, state, tag, seconds):
    expected = {f'agentos-{tag[1:]}-{platform}.tar.gz' for platform in
                ('darwin-arm64', 'linux-arm64', 'linux-x64')} | {'install.sh', 'SHA256SUMS'}
    fields = 'databaseId,status,conclusion,headSha,headBranch,event,url'
    runs = wait_for(lambda: gh(repo, 'run', 'list', '--workflow', 'release-binaries.yml',
                               '--branch', tag, '--commit', state['commit'], '--event', 'push',
                               '-L', '5', '--json', fields), bool, seconds)
    run = wait_for(lambda: gh(repo, 'run', 'view', str(runs[0]['databaseId']), '--json', fields),
                   lambda value: value.get('status') == 'completed', seconds)
    require(run.get('conclusion') == 'success' and run.get('headSha') == state['commit']
            and run.get('headBranch') == tag and run.get('event') == 'push',
            f'Release workflow did not pass for {tag}: {run.get("url")}')
    release = gh(repo, 'release', 'view', tag, '--json', 'tagName,isDraft,isPrerelease,assets,url')
    require(release['tagName'] == tag and not release['isDraft'] and not release['isPrerelease']
            and expected <= {asset['name'] for asset in release['assets'] if asset['size'] > 0},
            'Release or expected assets are missing')
    print(f'Published: {release["url"]} (3 platforms, install.sh, SHA256SUMS)')


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument('action', choices=['verify', 'status', 'publish', 'check-assets'])
    p.add_argument('--state', type=Path, required=True, help='run directory outside the source tree')
    p.add_argument('--source', type=Path, default=ROOT)
    p.add_argument('--repo', default='jung-geun/agent-os')
    p.add_argument('--host', default='neo')
    p.add_argument('--tests', help='Vitest file list, or "full": every candidate-ci check on neo before the CI branch is pushed (required on first verify)')
    p.add_argument('--wait', type=int, default=0, metavar='SECONDS', help='bounded GitHub wait; default is one check')
    p.add_argument('--tag', help='required for publish, e.g. v0.1.47')
    a = p.parse_args()
    require(a.wait >= 0, '--wait must not be negative')
    state = a.state.resolve()
    source = a.source.resolve()
    require(state != source and source not in state.parents, '--state must be outside --source')
    require(re.fullmatch(r'[\w.-]+/[\w.-]+', a.repo), 'Invalid GitHub repository')
    require(re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9.-]*', a.host), 'Invalid SSH alias')
    state.mkdir(mode=0o700, parents=True, exist_ok=True)
    with (state / 'lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        config = state / 'run.json'
        if config.exists():
            cfg = load(config)
            require(cfg['source'] == str(source) and cfg['repo'] == a.repo and cfg['host'] == a.host
                    and (a.tests is None or a.tests == cfg['tests']), 'Run parameters changed; use a new --state')
        else:
            require(a.action == 'verify' and a.tests and a.tests.strip(), 'First run requires verify --tests')
            cfg = dict(source=str(source), repo=a.repo, host=a.host, tests=a.tests)
            save(config, cfg)
        if a.action == 'check-assets':
            record = load(state / 'tag.json')
            check_assets(a.repo, record, record['tag'], a.wait)
            return
        deploy = ['bash', str(ROOT / 'scripts/deploy-staging.sh')]
        promote = ['bash', str(ROOT / 'scripts/promote.sh')]
        tree = ['--source', str(source), '--base', 'none']
        remote = ['--remote', 'git@github.com:' + a.repo + '.git']
        if a.action == 'verify':
            for previous in (state / 'ci.json', state / 'neo.json'):
                if previous.exists():
                    current = json.loads(subprocess.check_output(deploy + ['--hash-only'] + tree, text=True))
                    require(current['sourceHash'] == load(previous).get('sourceHash'),
                            'Source changed; verify again in a new --state')
                    break
            ci, neo = verify_both(state,
                                  promote + ['ci'] + tree + remote,
                                  deploy + [a.host, str(source), '--base', 'none', '--tests', cfg['tests']],
                                  cfg['tests'])
        else:
            ci, neo = load(state / 'ci.json'), load(state / 'neo.json')
        runs = wait_for(lambda: gh(a.repo, 'run', 'list', '--workflow', 'candidate-ci.yml', '--branch', ci['branch'], '--commit', ci['commit'], '--event', 'push', '-L', '5', '--json', 'databaseId,status,conclusion,headSha,headBranch,event,url'), bool, a.wait)
        run_id = str(runs[0]['databaseId'])
        query = lambda: gh(a.repo, 'run', 'view', run_id, '--json', 'status,conclusion,headSha,headBranch,event,url')
        print(f'CI: {runs[0]["url"]}; neo: {state / "neo.log"}', flush=True)
        run = wait_for(query, lambda v: v.get('status') == 'completed', a.wait if a.action != 'status' else 0)
        validate(ci, neo, run)
        if a.action != 'publish':
            print('Verified: both passed on the same source. No release was published.')
            return
        require(a.tag and re.fullmatch(r'v\d+\.\d+\.\d+', a.tag), 'publish requires an explicit stable --tag')
        require('v' + load(source / 'package.json')['version'] == a.tag, '--tag does not match package.json')
        current = json.loads(subprocess.check_output(deploy + ['--hash-only'] + tree, text=True))
        require(current['sourceHash'] == ci['sourceHash'], 'Source changed; verify again in a new --state')
        # The notes the release workflow will publish: a missing CHANGELOG section stops here, not after the tag.
        last = gh(a.repo, 'release', 'view', '--json', 'tagName')['tagName']
        if last != a.tag:
            subprocess.run([sys.executable, '-B', str(source / 'scripts/release-notes.py'), a.tag, '--since', last, '--repo', a.repo],
                           stdout=subprocess.DEVNULL, check=True)
        # promote.sh expects the compact one-line format emitted by deploy-staging.sh.
        # Normalize even when resuming a run saved by an older release-flow.
        evidence = state / 'neo-promote.json'
        save(evidence, neo, compact=True)
        promoted = step(state, 'promote', promote + ['push', '--staging-result', str(evidence)] + tree + remote)
        for commit in [ci['commit'], promoted['commit']]:
            require(re.fullmatch(r'[0-9a-f]{40}', commit), 'Invalid commit')
        def commit_tree(commit):
            return json.loads(subprocess.check_output(['gh', 'api', f'repos/{a.repo}/git/commits/{commit}'], text=True, timeout=60))['tree']['sha']
        require(commit_tree(ci['commit']) == commit_tree(promoted['commit']), 'Promoted Git tree differs from tested commit; refusing tag')
        record = step(state, 'tag', promote + ['tag', a.tag, '--commit', promoted['commit']] + remote)
        require(record.get('tag') == a.tag and record.get('commit') == promoted['commit'], 'Tag record mismatch')
        print(f'Tag pushed: {a.tag}. Checking release assets (resume with check-assets).', flush=True)
        check_assets(a.repo, record, a.tag, a.wait)


if __name__ == '__main__':
    try:
        main()
    except TimeoutError as exc:
        sys.exit(f'Pending: {exc}')
    except (ValueError, OSError, subprocess.SubprocessError) as exc:
        sys.exit(f'Release flow stopped: {exc}')
