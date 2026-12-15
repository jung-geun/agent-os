//! Releases every X11 key and pointer button of the desktop session and proves the result neutral.
//!
//! Exit codes are part of the contract with `computer-io.py` and must match the C helper this
//! replaces: 2 wrong invocation or uid, 3 no display, 4 no XTEST, 5/7 fake release refused,
//! 6 pointer mapping, 8/9 keymap not neutral, 10 XInput2 unavailable, 11 pointer query failed,
//! 12 bad button mask, 13 button still pressed, 14 an X error was reported, 124 deadline.
#![cfg(target_os = "linux")]

use std::ffi::{c_char, c_int, c_uint, c_ulong, c_void};
use std::ptr;
use std::sync::atomic::{AtomicBool, Ordering};

type Display = c_void;
type Window = c_ulong;

#[repr(C)]
struct XiButtonState {
    mask_len: c_int,
    mask: *mut u8,
}
#[repr(C)]
#[derive(Default)]
struct XiState {
    base: c_int,
    latched: c_int,
    locked: c_int,
    effective: c_int,
}

#[link(name = "X11")]
extern "C" {
    fn XOpenDisplay(name: *const c_char) -> *mut Display;
    fn XCloseDisplay(display: *mut Display) -> c_int;
    fn XSetErrorHandler(handler: extern "C" fn(*mut Display, *mut c_void) -> c_int) -> *const c_void;
    fn XDisplayKeycodes(display: *mut Display, first: *mut c_int, last: *mut c_int) -> c_int;
    fn XGetPointerMapping(display: *mut Display, map: *mut u8, count: c_int) -> c_int;
    fn XQueryKeymap(display: *mut Display, keys: *mut c_char) -> c_int;
    fn XSync(display: *mut Display, discard: c_int) -> c_int;
    fn XFree(data: *mut c_void) -> c_int;
}
#[link(name = "Xtst")]
extern "C" {
    fn XTestQueryExtension(display: *mut Display, event: *mut c_int, error: *mut c_int, major: *mut c_int, minor: *mut c_int) -> c_int;
    fn XTestFakeKeyEvent(display: *mut Display, keycode: c_uint, press: c_int, delay: c_ulong) -> c_int;
    fn XTestFakeButtonEvent(display: *mut Display, button: c_uint, press: c_int, delay: c_ulong) -> c_int;
}
#[link(name = "Xi")]
extern "C" {
    fn XIQueryVersion(display: *mut Display, major: *mut c_int, minor: *mut c_int) -> c_int;
    fn XIGetClientPointer(display: *mut Display, window: Window, device: *mut c_int) -> c_int;
    #[allow(clippy::too_many_arguments)]
    fn XIQueryPointer(
        display: *mut Display,
        device: c_int,
        window: Window,
        root: *mut Window,
        child: *mut Window,
        root_x: *mut f64,
        root_y: *mut f64,
        win_x: *mut f64,
        win_y: *mut f64,
        buttons: *mut XiButtonState,
        modifiers: *mut XiState,
        group: *mut XiState,
    ) -> c_int;
}
// DefaultRootWindow(display) is a macro over the opaque Display; the function form is equivalent.
#[link(name = "X11")]
extern "C" {
    fn XDefaultRootWindow(display: *mut Display) -> Window;
}
extern "C" {
    fn getuid() -> c_uint;
    fn alarm(seconds: c_uint) -> c_uint;
    fn signal(signal: c_int, handler: usize) -> usize;
    fn _exit(status: c_int) -> !;
}

const SIGALRM: c_int = 14;
const CURRENT_TIME: c_ulong = 0;
const NONE: Window = 0;
const SUCCESS: c_int = 0;

static FAILED: AtomicBool = AtomicBool::new(false);

extern "C" fn deadline(_signal: c_int) {
    unsafe { _exit(124) }
}
extern "C" fn x_error(_display: *mut Display, _event: *mut c_void) -> c_int {
    FAILED.store(true, Ordering::SeqCst);
    0
}

fn main() {
    std::process::exit(run());
}

fn run() -> i32 {
    if std::env::args_os().count() != 1 || unsafe { getuid() } != 1000 {
        return 2;
    }
    unsafe {
        signal(SIGALRM, deadline as *const () as usize);
        alarm(3);
        XSetErrorHandler(x_error);
        let display = XOpenDisplay(ptr::null());
        if display.is_null() {
            return 3;
        }
        let (mut event, mut error, mut major, mut minor) = (0, 0, 0, 0);
        if XTestQueryExtension(display, &mut event, &mut error, &mut major, &mut minor) == 0 {
            return 4;
        }
        let (mut first, mut last) = (0, 0);
        XDisplayKeycodes(display, &mut first, &mut last);
        for key in first..=last {
            if XTestFakeKeyEvent(display, key as c_uint, 0, CURRENT_TIME) == 0 {
                return 5;
            }
        }
        let mut mapping = [0u8; 256];
        let buttons = XGetPointerMapping(display, mapping.as_mut_ptr(), 256);
        if !(1..=255).contains(&buttons) {
            return 6;
        }
        for button in 1..=buttons {
            if XTestFakeButtonEvent(display, button as c_uint, 0, CURRENT_TIME) == 0 {
                return 7;
            }
        }
        XSync(display, 0);
        let mut keys = [0 as c_char; 32];
        if XQueryKeymap(display, keys.as_mut_ptr()) == 0 {
            return 8;
        }
        if keys.iter().any(|key| *key != 0) {
            return 9;
        }
        let (mut xi_major, mut xi_minor) = (2, 0);
        if XIQueryVersion(display, &mut xi_major, &mut xi_minor) != SUCCESS || xi_major < 2 {
            return 10;
        }
        let mut pointer = 0;
        if XIGetClientPointer(display, NONE, &mut pointer) == 0 {
            return 10;
        }
        let (mut root, mut child) = (0, 0);
        let (mut root_x, mut root_y, mut win_x, mut win_y) = (0.0, 0.0, 0.0, 0.0);
        let mut button_state = XiButtonState { mask_len: 0, mask: ptr::null_mut() };
        let (mut modifiers, mut group) = (XiState::default(), XiState::default());
        if XIQueryPointer(
            display,
            pointer,
            XDefaultRootWindow(display),
            &mut root,
            &mut child,
            &mut root_x,
            &mut root_y,
            &mut win_x,
            &mut win_y,
            &mut button_state,
            &mut modifiers,
            &mut group,
        ) == 0
        {
            return 11;
        }
        if button_state.mask_len < 1 || button_state.mask_len > 8192 || button_state.mask.is_null() {
            return 12;
        }
        let pressed = std::slice::from_raw_parts(button_state.mask, button_state.mask_len as usize).iter().any(|byte| *byte != 0);
        XFree(button_state.mask.cast());
        if pressed {
            return 13;
        }
        XSync(display, 0);
        XCloseDisplay(display);
        if FAILED.load(Ordering::SeqCst) {
            return 14;
        }
        alarm(0);
    }
    println!("{{\"neutral\":true}}");
    0
}
