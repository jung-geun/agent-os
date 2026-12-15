#!/usr/bin/python3
import base64
import ctypes
import json
import os
import signal
import struct
import subprocess
import sys
import zlib

class XImage(ctypes.Structure):
    _fields_ = [('width', ctypes.c_int), ('height', ctypes.c_int), ('xoffset', ctypes.c_int),
                ('format', ctypes.c_int), ('data', ctypes.c_void_p), ('byte_order', ctypes.c_int),
                ('bitmap_unit', ctypes.c_int), ('bitmap_bit_order', ctypes.c_int),
                ('bitmap_pad', ctypes.c_int), ('depth', ctypes.c_int), ('bytes_per_line', ctypes.c_int),
                ('bits_per_pixel', ctypes.c_int), ('red_mask', ctypes.c_ulong),
                ('green_mask', ctypes.c_ulong), ('blue_mask', ctypes.c_ulong)]

def chunk(kind, data):
    return struct.pack('>I', len(data)) + kind + data + struct.pack('>I', zlib.crc32(kind + data))

def capture():
    library = ctypes.CDLL('libX11.so.6')
    library.XOpenDisplay.argtypes = [ctypes.c_char_p]
    library.XOpenDisplay.restype = ctypes.c_void_p
    library.XDefaultRootWindow.argtypes = [ctypes.c_void_p]
    library.XDefaultRootWindow.restype = ctypes.c_ulong
    library.XGetImage.argtypes = [ctypes.c_void_p, ctypes.c_ulong, ctypes.c_int, ctypes.c_int, ctypes.c_uint, ctypes.c_uint, ctypes.c_ulong, ctypes.c_int]
    library.XGetImage.restype = ctypes.POINTER(XImage)
    library.XDestroyImage.argtypes = [ctypes.POINTER(XImage)]
    library.XSync.argtypes = [ctypes.c_void_p, ctypes.c_int]
    library.XCloseDisplay.argtypes = [ctypes.c_void_p]
    display = library.XOpenDisplay(None)
    if not display:
        raise ValueError('x11_unavailable')
    image = None
    try:
        root = library.XDefaultRootWindow(display)
        library.XSync(display, False)
        image = library.XGetImage(display, root, 0, 0, 1280, 800, ctypes.c_ulong(-1).value, 2)
        if not image:
            raise ValueError('x11_capture_failed')
        info = image.contents
        if (info.width, info.height, info.depth, info.bits_per_pixel, info.byte_order, info.red_mask, info.green_mask, info.blue_mask) != (1280, 800, 24, 32, 0, 0xff0000, 0xff00, 0xff):
            raise ValueError('unexpected_display_format')
        data = ctypes.string_at(info.data, info.bytes_per_line * info.height)
        rows = bytearray()
        for y in range(info.height):
            source = data[y * info.bytes_per_line:y * info.bytes_per_line + 1280 * 4]
            row = bytearray(1280 * 3)
            row[0::3], row[1::3], row[2::3] = source[2::4], source[1::4], source[0::4]
            rows.extend(b'\x00')
            rows.extend(row)
        header = struct.pack('>IIBBBBB', 1280, 800, 8, 2, 0, 0, 0)
        return b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', header) + chunk(b'IDAT', zlib.compress(rows)) + chunk(b'IEND', b'')
    finally:
        if image:
            library.XDestroyImage(image)
        library.XCloseDisplay(display)

def main():
    if os.getuid() != 1000 or len(sys.argv) != 1:
        raise ValueError('invalid_identity')
    signal.signal(signal.SIGALRM, lambda *_: os._exit(124))
    signal.alarm(25)
    proof = subprocess.run(['/usr/local/bin/node', '/opt/agent-os/chromium-sandbox.mjs'], check=True, timeout=18, stdout=subprocess.PIPE)
    if json.loads(proof.stdout) != {'sandbox': True, 'namespace': True, 'seccomp': True}:
        raise ValueError('invalid_sandbox_proof')
    png = capture()
    print(json.dumps({'x11': True, 'png': base64.b64encode(png).decode('ascii'), 'width': 1280, 'height': 800, 'sandbox': True}))
    signal.alarm(0)

if __name__ == '__main__':
    try:
        main()
    except Exception:
        print('{"error":"desktop_qualification_failed"}', file=sys.stderr)
        sys.exit(1)
