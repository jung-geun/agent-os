#!/usr/bin/python3
import os
import signal
import stat
import subprocess
import sys
import time

children = []
stopping = False

def stop(*_):
    global stopping
    stopping = True

def launch(argv):
    child = subprocess.Popen(argv, start_new_session=True)
    children.append(child)
    return child

def main():
    if os.getuid() != 1000 or os.getgid() != 1000:
        raise ValueError('nonroot_required')
    os.umask(0o077)
    os.environ.update({'HOME': '/home/agent', 'DISPLAY': ':99', 'XAUTHORITY': '/run/agent-os/xauth/Xauthority',
                       'XDG_RUNTIME_DIR': '/tmp/runtime-1000', 'GTK_IM_MODULE': 'ibus',
                       'QT_IM_MODULE': 'ibus', 'XMODIFIERS': '@im=ibus', 'LANG': 'C.UTF-8'})
    os.mkdir('/tmp/runtime-1000', 0o700)
    info = os.stat(os.environ['XAUTHORITY'], follow_symlinks=False)
    if not stat.S_ISREG(info.st_mode) or stat.S_IMODE(info.st_mode) != 0o400 or info.st_uid != 1000:
        raise ValueError('xauthority_required')
    launch(['/usr/bin/Xvfb', ':99', '-screen', '0', '1280x800x24', '-nolisten', 'tcp',
            '-auth', os.environ['XAUTHORITY'], '-noreset', '+extension', 'XTEST', '+extension', 'MIT-SHM'])
    deadline = time.monotonic() + 15
    while time.monotonic() < deadline:
        if any(child.poll() is not None for child in children) or stopping:
            raise ValueError('x11_start_failed')
        try:
            ready = subprocess.run(['/usr/bin/xdpyinfo', '-display', ':99'], stdout=subprocess.DEVNULL,
                                   stderr=subprocess.DEVNULL, timeout=2).returncode == 0
        except subprocess.TimeoutExpired:
            ready = False
        if ready:
            break
        time.sleep(0.1)
    else:
        raise ValueError('x11_start_timeout')
    # DesktopRuntime qualifies Chromium after startup. A second boot probe would
    # compete with that probe inside the same bounded CPU and memory cgroup.
    if os.environ.get('AOS_LINUX_COMPUTER') != '1':
        launch(['/usr/bin/socat', 'TCP4-LISTEN:3128,bind=127.0.0.1,reuseaddr,fork', 'UNIX-CONNECT:/run/agent-os/proxy/http.sock'])
    launch(['/usr/bin/dbus-run-session', '--', '/bin/sh', '/opt/agent-os/xfce-session.sh'])
    while not stopping:
        if any(child.poll() is not None for child in children):
            raise ValueError('desktop_process_exited')
        time.sleep(0.2)

signal.signal(signal.SIGTERM, stop)
signal.signal(signal.SIGINT, stop)
try:
    main()
except Exception as error:
    print('desktop_gui_failed:' + type(error).__name__, file=sys.stderr)
    sys.exitcode = 1
finally:
    for child in reversed(children):
        try:
            os.killpg(child.pid, signal.SIGTERM)
        except ProcessLookupError:
            pass
    deadline = time.monotonic() + 5
    for child in reversed(children):
        try:
            child.wait(timeout=max(0.01, deadline - time.monotonic()))
        except subprocess.TimeoutExpired:
            try:
                os.killpg(child.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            child.wait()
sys.exit(getattr(sys, 'exitcode', 0))
