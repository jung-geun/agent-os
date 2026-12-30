#!/usr/bin/env python3
"""Linux-only bridge idle/wait benchmark. Use a disposable, locally built binary."""
import argparse
import os
import signal
import socket
import subprocess
import tempfile
import time

parser = argparse.ArgumentParser()
parser.add_argument('binary', help='absolute path to the host-bridge executable')
parser.add_argument('--waiting', action='store_true', help='connect a client without sending a request')
parser.add_argument('--seconds', type=float, default=10)
args = parser.parse_args()
if args.seconds <= 0:
    parser.error('--seconds must be positive')

with tempfile.TemporaryDirectory(prefix='tarsus-bridge-wait-') as home:
    proc = subprocess.Popen([os.path.abspath(args.binary)], env={**os.environ, 'AGENT_OS_HOME': home},
                            stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
    client = None
    try:
        ready = proc.stdout.readline().strip()
        if ready != 'AgentOS host bridge ready':
            raise RuntimeError(f'bridge did not start: {ready!r}; {proc.stderr.read()}')
        if args.waiting:
            client = socket.socket(socket.AF_UNIX)
            client.connect(os.path.join(home, 'private', 'host-bridge.sock'))
        time.sleep(0.5)  # allow startup and connection setup to settle, not a polling loop

        def sample():
            base = f'/proc/{proc.pid}'
            stat = open(base + '/stat').read().split()
            switches = {}
            for tid in os.listdir(base + '/task'):
                with open(f'{base}/task/{tid}/status') as status:
                    for line in status:
                        if line.startswith('voluntary_ctxt_switches:'):
                            switches[tid] = int(line.split()[1])
            return int(stat[13]) + int(stat[14]), switches

        start_cpu, start_switches = sample()
        started = time.monotonic()
        time.sleep(args.seconds)
        end_cpu, end_switches = sample()
        elapsed = time.monotonic() - started
        hz = os.sysconf('SC_CLK_TCK')
        print(f'mode={"waiting" if args.waiting else "idle"} seconds={elapsed:.3f} ticks={end_cpu-start_cpu} '
              f'cpu_percent={(end_cpu-start_cpu)/hz/elapsed*100:.3f} '
              f'voluntary_switches={[end_switches[t]-start_switches[t] for t in start_switches if t in end_switches]}')
    finally:
        if client is not None:
            client.close()
        if proc.poll() is None:
            proc.send_signal(signal.SIGTERM)
            try:
                proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait()
                raise RuntimeError('bridge did not stop after SIGTERM')
        if proc.returncode != 0:
            raise RuntimeError(f'bridge exited {proc.returncode}: {proc.stderr.read()}')
