#!/usr/bin/python3
"""One bounded X11 operation over Docker exec stdin; no host display or clipboard."""
import base64
import json
import os
import signal
import subprocess
import sys
import time
from qualify import capture


def run(*args, data=None):
    return subprocess.run(args, input=data, check=True, stdout=subprocess.DEVNULL,
                          stderr=subprocess.DEVNULL, timeout=8)


def main():
    if os.getuid() != 1000:
        raise ValueError('guest_desktop_identity_required')
    signal.signal(signal.SIGALRM, lambda *_: os._exit(124))
    signal.alarm(12)
    request = json.loads(sys.stdin.buffer.read(32768))
    kind = request.get('kind')
    if kind == 'screenshot':
        print(json.dumps({'mimeType': 'image/png', 'data': base64.b64encode(capture()).decode('ascii'),
                          'width': 1280, 'height': 800, 'capturedAt': time.time()}))
        return
    if kind in ('click', 'move', 'drag'):
        x, y = request['x'], request['y']
        if not isinstance(x, (int, float)) or not isinstance(y, (int, float)) or not 0 <= x < 1280 or not 0 <= y < 800:
            raise ValueError('outside_guest_display')
        point = [str(min(1279, round(x))), str(min(799, round(y)))]
        if kind == 'drag':
            start = request['start']
            if not 0 <= start['x'] < 1280 or not 0 <= start['y'] < 800:
                raise ValueError('outside_guest_display')
            run('/usr/bin/xdotool', 'mousemove', str(round(start['x'])), str(round(start['y'])), 'mousedown', '1')
            try:
                motion = []
                for step in range(1, 13):
                    fraction = step / 12
                    motion.extend(('mousemove', str(round(start['x'] + (x - start['x']) * fraction)),
                                   str(round(start['y'] + (y - start['y']) * fraction)), 'sleep', '0.015'))
                run('/usr/bin/xdotool', *motion)
            finally:
                run('/usr/bin/xdotool', 'mouseup', '1')
        else:
            run('/usr/bin/xdotool', 'mousemove', *point)
            if kind == 'click':
                button = {'left': '1', 'right': '3'}[request.get('button', 'left')]
                clicks = request.get('clicks', 1)
                if clicks not in (1, 2):
                    raise ValueError('invalid_click_count')
                run('/usr/bin/xdotool', 'click', '--repeat', str(clicks), '--delay', '100', button)
    elif kind == 'scroll':
        delta = request['deltaY']
        if not isinstance(delta, (int, float)) or not -1000 <= delta <= 1000:
            raise ValueError('invalid_scroll')
        if delta:
            run('/usr/bin/xdotool', 'click', '--repeat', str(min(20, max(1, round(abs(delta) / 40)))), '--delay', '15', '5' if delta > 0 else '4')
    elif kind == 'key':
        key = {'enter': 'Return', 'tab': 'Tab', 'escape': 'Escape', 'backspace': 'BackSpace',
               'delete': 'Delete', 'home': 'Home', 'end': 'End', 'pageup': 'Prior', 'pagedown': 'Next',
               'arrowleft': 'Left', 'arrowright': 'Right', 'arrowup': 'Up', 'arrowdown': 'Down',
               'cmd+a': 'ctrl+a', 'cmd+c': 'ctrl+c', 'cmd+v': 'ctrl+v', 'cmd+l': 'ctrl+l',
               'cmd+w': 'ctrl+w', 'cmd+q': 'ctrl+q', 'cmd+tab': 'alt+Tab',
               'cmd+space': 'alt+F2', 'ctrl+c': 'ctrl+c', 'shift+tab': 'shift+Tab'}[request['key']]
        run('/usr/bin/xdotool', 'key', '--clearmodifiers', key)
    elif kind == 'type':
        text = request['text']
        if not isinstance(text, str) or not 1 <= len(text) <= 4096:
            raise ValueError('invalid_text')
        # A guest-local selection avoids temporary Unicode keymap/IME races.
        # Shift+Insert pastes in both GTK editors and terminals; neither selection
        # reads or writes the host clipboard.
        data = text.encode('utf-8')
        run('/usr/bin/xclip', '-selection', 'clipboard', '-in', data=data)
        run('/usr/bin/xclip', '-selection', 'primary', '-in', data=data)
        run('/usr/bin/xdotool', 'key', '--clearmodifiers', 'shift+Insert')
    elif kind == 'reset':
        run('/opt/agent-os/input-reset')
    else:
        raise ValueError('unknown_guest_operation')
    print(json.dumps({'delivered': True}))


if __name__ == '__main__':
    try:
        main()
    except Exception:
        print('guest_display_operation_failed', file=sys.stderr)
        sys.exit(1)
