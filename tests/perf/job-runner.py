#!/usr/bin/env python3
"""Disposable Linux runner benchmark: run with the repo root as cwd.

Usage: python3 tests/perf/job-runner.py /path/to/node /path/to/job-runner
Idle RSS is runner-only /proc VmRSS (summed, not PSS); idle CPU is runner-only tick delta.
Heavy peak RSS and total CPU come from GNU time (reaped descendants included in CPU).
Startup is wall time from spawn to an empty marker created by its shell. Bulk starts
measure sequential submissions to a live cohort, not OS fork throughput.
"""
import json
import os
import pathlib
import statistics
import subprocess
import sys
import tempfile
import time
import uuid

HZ = os.sysconf('SC_CLK_TCK')


def reading(pid):
    stat = pathlib.Path(f'/proc/{pid}/stat').read_text().rsplit(')', 1)[1].split()
    lines = pathlib.Path(f'/proc/{pid}/status').read_text().splitlines()
    values = {line.split(':')[0]: int(line.split()[1]) for line in lines if line.startswith(('VmRSS:', 'VmHWM:'))}
    return (values['VmRSS'], values['VmHWM'], (int(stat[11]) + int(stat[12])) / HZ)


def launch(argv, root, script, drain=False, usage=None):
    path = root / str(uuid.uuid4())
    ready = root / (path.name + '.ready')
    header = dict(file='/bin/sh', args=['-c', ': > "$READY"; ' + script], env={'PATH': '/usr/bin:/bin', 'READY': str(ready)}, cwd=str(root),
                  stdin='ignore', timeoutMs=30000, dir=str(path), keep=True, mask=[])
    start = time.perf_counter()
    prefix = ['/usr/bin/time', '-f', '%M %U %S', '-o', str(usage), '/usr/bin/setsid'] if usage else []
    process = subprocess.Popen([*prefix, *argv, '--aos-job=' + path.name], stdin=subprocess.PIPE, stdout=subprocess.PIPE if drain else subprocess.DEVNULL,
                               stderr=subprocess.PIPE, start_new_session=True)
    process.stdin.write((json.dumps(header) + '\n').encode())
    process.stdin.flush()
    deadline = time.monotonic() + 10
    while not ready.exists():
        assert process.poll() is None and time.monotonic() < deadline
        time.sleep(.00025)
    return process, path, (time.perf_counter() - start) * 1000


def summarize_start(samples):
    return f'{statistics.median(samples):.2f} / {max(samples):.2f} ms (median/max)'


def idle(argv, root, count):
    jobs = []
    try:
        for _ in range(count):
            jobs.append(launch(argv, root, 'exec sleep 30'))
        initial = [reading(p.pid) for p, _, _ in jobs]
        t = time.monotonic()
        time.sleep(3)
        final = [reading(p.pid) for p, _, _ in jobs]
        elapsed = time.monotonic() - t
        cpu = sum(end[2] - start[2] for start, end in zip(initial, final))
        rss = sum(r[0] for r in final)
        print(f'{count:2} idle: {rss:7} KiB total / {rss/count:.0f} avg; {cpu:.3f} CPU s / {elapsed:.2f} wall s; start {summarize_start([m for _,_,m in jobs])}', flush=True)
    finally:
        for p, _, _ in jobs:
            if p.poll() is None:
                os.killpg(p.pid, 15)
        for p, _, _ in jobs:
            p.communicate(timeout=10)


def heavy(argv, root):
    usage = root / 'heavy.usage'
    p, path, start = launch(argv, root, 'head -c 104857600 /dev/zero; printf end; sleep 0.5', drain=True, usage=usage)
    pid = json.loads((path / 'pid.json').read_text())['pid']
    t = time.monotonic()
    dumped = 0
    while dumped < 104857603:
        data = p.stdout.read(min(1 << 16, 104857603 - dumped))
        assert data
        dumped += len(data)
    transfer = time.monotonic() - t
    rss, hwm, self_cpu = reading(pid)
    # GNU time is a small native parent, so pre-exec Python RSS cannot inflate the peak.
    assert p.wait(timeout=30) == 0 and (path / 'output.txt').read_bytes().endswith(b'end')
    peak, user, system = map(float, usage.read_text().split())
    print(f'100 MiB: {rss} KiB after transfer, {max(hwm, int(peak))} KiB peak; '
          f'{self_cpu:.3f} runner CPU s through transfer, {user+system:.3f} total CPU s incl startup/snapshot; '
          f'{transfer:.3f} wall s transfer; start {start:.2f} ms', flush=True)


if __name__ == '__main__':
    node, rust = (str(pathlib.Path(p).resolve()) for p in sys.argv[1:])
    for name, argv in [('Node', [node, 'apps/control/src/native-job-runner.mjs']), ('Rust', [rust])]:
        argv = [str(pathlib.Path(p).resolve()) for p in argv]
        print(name, flush=True)
        with tempfile.TemporaryDirectory(prefix='aos-rss-') as folder:
            root = pathlib.Path(folder)
            for n in (1, 10, 50):
                idle(argv, root, n)
            heavy(argv, root)
