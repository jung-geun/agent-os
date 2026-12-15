//! Runs exactly one absolute argv under a new pseudo-terminal for the AgentOS host TUI.
//!
//! usage: host-pty COLS ROWS CWD /absolute/executable [args...]
//! fd 0: input bytes for the terminal; fd 1: terminal output; fd 3: control socket.
//! Control in: "resize COLS ROWS\n". Control out: "pid N\n" once, then "exit CODE\n".
//! The child is a new session leader, so its process group id is its pid. Input EOF, control EOF or
//! SIGTERM/SIGHUP/SIGINT end the whole child group: SIGHUP, SIGTERM, SIGKILL.
//! The environment comes from the caller; diagnostics never print arguments or values.
//!
//! This is a line-for-line port of the C helper it replaces. The libc surface is declared by hand so the build needs
//! no crates; the few values that differ between macOS and Linux (glibc or musl, arm64 and x86_64) are in `sys`.
#![cfg(any(target_os = "macos", target_os = "linux"))]

use std::ffi::{c_char, c_int, c_long, c_short, c_uint, c_void, CString};
use std::os::unix::ffi::OsStrExt;
use std::ptr;
use std::sync::atomic::{AtomicBool, Ordering};

const CHUNK: usize = 65536;
const PENDING_MAX: usize = 262144;
const CONTROL_MAX: usize = 256;

const F_GETFD: c_int = 1;
const F_SETFD: c_int = 2;
const F_GETFL: c_int = 3;
const F_SETFL: c_int = 4;
const FD_CLOEXEC: c_int = 1;
use sys::{EAGAIN, O_NONBLOCK, TIOCSWINSZ};
const POLLIN: c_short = 0x0001;
const POLLOUT: c_short = 0x0004;
const POLLERR: c_short = 0x0008;
const POLLHUP: c_short = 0x0010;
const SIGHUP: c_int = 1;
const SIGINT: c_int = 2;
const SIGKILL: c_int = 9;
const SIGPIPE: c_int = 13;
const SIGTERM: c_int = 15;
const SIGWINCH: c_int = 28;
const SIG_DFL: usize = 0;
const SIG_IGN: usize = 1;
const EINTR: c_int = 4;
const ESRCH: c_int = 3;
const ENOENT: c_int = 2;
const WNOHANG: c_int = 1;

#[cfg(target_os = "macos")]
mod sys {
    use std::ffi::c_int;
    pub const O_NONBLOCK: c_int = 0x0004;
    pub const EAGAIN: c_int = 35;
    pub const TIOCSWINSZ: u64 = 0x8008_7467;
    #[repr(C)]
    pub struct SigAction {
        pub handler: usize,
        pub mask: u32,
        pub flags: c_int,
    }
    pub fn action(handler: usize) -> SigAction {
        SigAction { handler, mask: 0, flags: 0 }
    }
}
/// Linux UAPI values shared by aarch64 and x86_64; `struct sigaction` is the glibc/musl user-space layout
/// (handler, 1024-bit mask, flags, restorer).
#[cfg(target_os = "linux")]
mod sys {
    use std::ffi::c_int;
    pub const O_NONBLOCK: c_int = 0o4000;
    pub const EAGAIN: c_int = 11;
    pub const TIOCSWINSZ: u64 = 0x5414;
    #[repr(C)]
    pub struct SigAction {
        pub handler: usize,
        pub mask: [u64; 16],
        pub flags: c_int,
        pub restorer: usize,
    }
    pub fn action(handler: usize) -> SigAction {
        SigAction { handler, mask: [0; 16], flags: 0, restorer: 0 }
    }
}
use sys::SigAction;
#[repr(C)]
#[derive(Clone, Copy)]
struct PollFd {
    fd: c_int,
    events: c_short,
    revents: c_short,
}
#[repr(C)]
struct WinSize {
    rows: u16,
    cols: u16,
    xpixel: u16,
    ypixel: u16,
}
#[repr(C)]
struct TimeSpec {
    seconds: c_long,
    nanoseconds: c_long,
}

extern "C" {
    #[cfg_attr(target_os = "linux", link_name = "__errno_location")]
    fn __error() -> *mut c_int;
    fn chdir(path: *const c_char) -> c_int;
    fn close(fd: c_int) -> c_int;
    fn execv(path: *const c_char, argv: *const *const c_char) -> c_int;
    fn _exit(status: c_int) -> !;
    fn fcntl(fd: c_int, command: c_int, ...) -> c_int;
    fn ioctl(fd: c_int, request: u64, ...) -> c_int;
    fn kill(pid: c_int, signal: c_int) -> c_int;
    fn nanosleep(request: *const TimeSpec, remaining: *mut TimeSpec) -> c_int;
    fn poll(fds: *mut PollFd, count: c_uint, timeout: c_int) -> c_int;
    fn read(fd: c_int, buffer: *mut c_void, count: usize) -> isize;
    fn sigaction(signal: c_int, action: *const SigAction, old: *mut SigAction) -> c_int;
    fn waitpid(pid: c_int, status: *mut c_int, options: c_int) -> c_int;
    fn write(fd: c_int, buffer: *const c_void, count: usize) -> isize;
}
// glibc before 2.34 keeps forkpty in libutil (an empty stub library afterwards); musl and macOS have it in libc.
#[cfg_attr(all(target_os = "linux", target_env = "gnu"), link(name = "util"))]
extern "C" {
    fn forkpty(master: *mut c_int, name: *mut c_char, termios: *const c_void, size: *const WinSize) -> c_int;
}

static STOP_REQUESTED: AtomicBool = AtomicBool::new(false);
extern "C" fn on_stop(_signal: c_int) {
    STOP_REQUESTED.store(true, Ordering::SeqCst);
}

fn errno() -> c_int {
    unsafe { *__error() }
}

/// Handlers are installed without SA_RESTART, like the C helper, so blocking calls return EINTR.
fn set_handler(signal: c_int, handler: usize) {
    let action = sys::action(handler);
    unsafe {
        sigaction(signal, &action, ptr::null_mut());
    }
}

fn say(message: &[u8]) {
    unsafe {
        write(2, message.as_ptr().cast(), message.len());
    }
}

fn parse_size(text: &[u8], min: i64, max: i64) -> Option<i64> {
    // strtol(base 10) accepts leading whitespace and a sign; the whole string must be consumed.
    let text = std::str::from_utf8(text).ok()?;
    let trimmed = text.trim_start_matches([' ', '\t', '\n', '\x0b', '\x0c', '\r']);
    let digits = trimmed.strip_prefix(['+']).unwrap_or(trimmed);
    if digits.is_empty() || (!trimmed.starts_with('-') && !digits.bytes().all(|b| b.is_ascii_digit())) {
        return None;
    }
    let value: i64 = trimmed.parse().ok()?;
    (min..=max).contains(&value).then_some(value)
}

fn write_all(fd: c_int, mut data: &[u8]) -> Result<(), ()> {
    while !data.is_empty() {
        let written = unsafe { write(fd, data.as_ptr().cast(), data.len()) };
        if written < 0 {
            if errno() == EINTR {
                continue;
            }
            return Err(());
        }
        data = &data[written as usize..];
    }
    Ok(())
}

fn control_line(line: &str) {
    let _ = write_all(3, line.as_bytes());
}

/// 1 = child reaped (or wait failed), 0 = still running.
fn reap(child: c_int, status: &mut c_int, options: c_int) -> i32 {
    loop {
        let result = unsafe { waitpid(child, status, options) };
        if result == child {
            return 1;
        }
        if result == 0 {
            return 0;
        }
        if errno() == EINTR {
            continue;
        }
        return -1;
    }
}

fn wait_gone(child: c_int, status: &mut c_int, milliseconds: i32) -> bool {
    let mut waited = 0;
    while waited <= milliseconds {
        if reap(child, status, WNOHANG) != 0 {
            return true;
        }
        let pause = TimeSpec { seconds: 0, nanoseconds: 50 * 1000 * 1000 };
        unsafe {
            nanosleep(&pause, ptr::null_mut());
        }
        waited += 50;
    }
    false
}

fn terminate_group(child: c_int, status: &mut c_int) -> bool {
    for signal in [SIGHUP, SIGTERM, SIGKILL] {
        if unsafe { kill(-child, signal) } != 0 && errno() == ESRCH {
            reap(child, status, 0);
            return true;
        }
        if wait_gone(child, status, if signal == SIGKILL { 5000 } else { 2000 }) {
            unsafe {
                kill(-child, SIGKILL);
            }
            return true;
        }
    }
    false
}

fn exit_code(status: c_int) -> i32 {
    let signal = status & 0x7f;
    if signal == 0 {
        (status >> 8) & 0xff
    } else if signal != 0x7f {
        128 + signal
    } else {
        1
    }
}

fn parse_resize(line: &[u8]) -> Option<(u16, u16)> {
    // sscanf("resize %u %u"): extra trailing text after the second number is ignored.
    let text = std::str::from_utf8(line).ok()?;
    let mut parts = text.strip_prefix("resize")?.split_ascii_whitespace();
    let leading = text.as_bytes().get(6).copied()?;
    if !leading.is_ascii_whitespace() {
        return None;
    }
    let number = |part: Option<&str>| -> Option<u32> {
        let part = part?;
        let end = part.bytes().take_while(u8::is_ascii_digit).count();
        if end == 0 {
            return None;
        }
        part[..end].parse().ok()
    };
    let cols = number(parts.next())?;
    let rows = number(parts.next())?;
    ((10..=500).contains(&cols) && (2..=200).contains(&rows)).then_some((cols as u16, rows as u16))
}

fn main() {
    std::process::exit(run());
}

fn run() -> i32 {
    let owned: Vec<Vec<u8>> = std::env::args_os().map(|argument| argument.as_bytes().to_vec()).collect();
    let args: Vec<&[u8]> = owned.iter().map(Vec::as_slice).collect();
    if args.len() < 5 || args[4].first() != Some(&b'/') {
        say(b"host-pty: COLS ROWS CWD and an absolute executable are required\n");
        return 126;
    }
    let (Some(cols), Some(rows)) = (parse_size(args[1], 10, 500), parse_size(args[2], 2, 200)) else {
        say(b"host-pty: invalid size or working directory\n");
        return 126;
    };
    if args[3].first() != Some(&b'/') {
        say(b"host-pty: invalid size or working directory\n");
        return 126;
    }
    if unsafe { fcntl(3, F_GETFD) } < 0 {
        say(b"host-pty: control descriptor 3 is required\n");
        return 126;
    }
    // Prepared before fork: the child may only use async-signal-safe calls.
    let (Ok(working_directory), Ok(executable_args)) = (
        CString::new(args[3]),
        args[4..].iter().map(|argument| CString::new(*argument)).collect::<Result<Vec<_>, _>>(),
    ) else {
        say(b"host-pty: invalid size or working directory\n");
        return 126;
    };
    let mut child_argv: Vec<*const c_char> = executable_args.iter().map(|argument| argument.as_ptr()).collect();
    child_argv.push(ptr::null());

    unsafe {
        fcntl(0, F_SETFD, fcntl(0, F_GETFD) | FD_CLOEXEC);
        fcntl(1, F_SETFD, fcntl(1, F_GETFD) | FD_CLOEXEC);
        fcntl(3, F_SETFD, FD_CLOEXEC);
    }
    set_handler(SIGTERM, on_stop as *const () as usize);
    set_handler(SIGHUP, on_stop as *const () as usize);
    set_handler(SIGINT, on_stop as *const () as usize);
    set_handler(SIGPIPE, SIG_IGN);

    let size = WinSize { rows: rows as u16, cols: cols as u16, xpixel: 0, ypixel: 0 };
    let mut master: c_int = -1;
    let child = unsafe { forkpty(&mut master, ptr::null_mut(), ptr::null(), &size) };
    if child < 0 {
        say(b"host-pty: pseudo-terminal allocation failed\n");
        return 125;
    }
    if child == 0 {
        set_handler(SIGTERM, SIG_DFL);
        set_handler(SIGHUP, SIG_DFL);
        set_handler(SIGINT, SIG_DFL);
        set_handler(SIGPIPE, SIG_DFL);
        unsafe {
            if chdir(working_directory.as_ptr()) != 0 {
                say(b"host-pty: working directory unavailable\n");
                _exit(126);
            }
            execv(child_argv[0], child_argv.as_ptr());
            say(if errno() == ENOENT { b"host-pty: executable missing\n" as &[u8] } else { b"host-pty: executable failed\n" });
            _exit(127);
        }
    }
    unsafe {
        fcntl(master, F_SETFD, FD_CLOEXEC);
        fcntl(master, F_SETFL, fcntl(master, F_GETFL) | O_NONBLOCK);
    }
    control_line(&format!("pid {child}\n"));

    let mut buffer = vec![0u8; CHUNK];
    let mut pending = vec![0u8; PENDING_MAX];
    let mut control = [0u8; CONTROL_MAX];
    let (mut pending_length, mut control_length) = (0usize, 0usize);
    let (mut status, input_open, mut finished) = (0 as c_int, true, false);
    while !finished {
        if STOP_REQUESTED.load(Ordering::SeqCst) {
            break;
        }
        if reap(child, &mut status, WNOHANG) != 0 {
            loop {
                let count = unsafe { read(master, buffer.as_mut_ptr().cast(), CHUNK) };
                if count <= 0 || write_all(1, &buffer[..count as usize]).is_err() {
                    break;
                }
            }
            finished = true;
            break;
        }
        let mut fds = [
            PollFd { fd: if input_open && pending_length < PENDING_MAX { 0 } else { -1 }, events: POLLIN, revents: 0 },
            PollFd { fd: 3, events: POLLIN, revents: 0 },
            PollFd { fd: master, events: POLLIN | if pending_length > 0 { POLLOUT } else { 0 }, revents: 0 },
        ];
        let ready = unsafe { poll(fds.as_mut_ptr(), 3, 250) };
        if ready < 0 {
            if errno() == EINTR {
                continue;
            }
            break;
        }
        if fds[0].revents & (POLLIN | POLLHUP | POLLERR) != 0 {
            let count = unsafe { read(0, pending[pending_length..].as_mut_ptr().cast(), PENDING_MAX - pending_length) };
            if count > 0 {
                pending_length += count as usize;
            } else if count == 0 || errno() != EINTR {
                break;
            }
        }
        if fds[1].revents & (POLLIN | POLLHUP | POLLERR) != 0 {
            let count = unsafe { read(3, control[control_length..].as_mut_ptr().cast(), CONTROL_MAX - 1 - control_length) };
            if count <= 0 && !(count < 0 && errno() == EINTR) {
                break;
            }
            if count > 0 {
                control_length += count as usize;
            }
            while let Some(newline) = control[..control_length].iter().position(|byte| *byte == b'\n') {
                if let Some((next_cols, next_rows)) = parse_resize(&control[..newline]) {
                    let next = WinSize { rows: next_rows, cols: next_cols, xpixel: 0, ypixel: 0 };
                    unsafe {
                        ioctl(master, TIOCSWINSZ, &next as *const WinSize);
                        kill(-child, SIGWINCH);
                    }
                }
                control.copy_within(newline + 1..control_length, 0);
                control_length -= newline + 1;
            }
            if control_length == CONTROL_MAX - 1 {
                control_length = 0;
            }
        }
        if pending_length > 0 && fds[2].revents & POLLOUT != 0 {
            let written = unsafe { write(master, pending.as_ptr().cast(), pending_length) };
            if written > 0 {
                let written = written as usize;
                pending.copy_within(written..pending_length, 0);
                pending_length -= written;
            } else if written < 0 && errno() != EAGAIN && errno() != EINTR {
                pending_length = 0;
            }
        }
        if fds[2].revents & (POLLIN | POLLHUP | POLLERR) != 0 {
            let count = unsafe { read(master, buffer.as_mut_ptr().cast(), CHUNK) };
            if count > 0 {
                if write_all(1, &buffer[..count as usize]).is_err() {
                    break;
                }
            } else if count == 0 || (errno() != EAGAIN && errno() != EINTR) {
                if wait_gone(child, &mut status, 2000) {
                    finished = true;
                }
                break;
            }
        }
    }
    if !finished && !terminate_group(child, &mut status) {
        say(b"host-pty: terminal process group did not exit\n");
        return 124;
    }
    unsafe {
        kill(-child, SIGKILL);
    }
    control_line(&format!("exit {}\n", exit_code(status)));
    unsafe {
        close(master);
    }
    0
}
