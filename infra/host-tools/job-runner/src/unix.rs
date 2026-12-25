//! Tiny libc boundary; the wire and event-loop code above it uses std.
use std::ffi::{c_int, c_short, c_void};
use std::fs::File;
use std::io::{self, Read};
use std::os::fd::{AsRawFd, FromRawFd};
use std::sync::atomic::{AtomicBool, AtomicI32, Ordering::Relaxed};

#[cfg(target_os = "linux")]
const PLATFORM: (c_int, c_int, c_int) = (0o4000, 1030, 17); // O_NONBLOCK, F_DUPFD_CLOEXEC, SIGCHLD
#[cfg(target_os = "macos")]
const PLATFORM: (c_int, c_int, c_int) = (4, 67, 20);
#[cfg(target_os = "linux")]
type Count = std::ffi::c_ulong;
#[cfg(target_os = "macos")]
type Count = std::ffi::c_uint;
pub const TERM: c_int = 15;
pub const KILL: c_int = 9;
pub const IN: c_short = 1;
pub const OUT: c_short = 4;
pub const HUP: c_short = 16;

#[repr(C)]
pub struct PollFd { fd: c_int, events: c_short, revents: c_short }
impl PollFd {
    pub fn new(fd: c_int, events: c_short) -> Self { Self {fd, events, revents: 0} }
    pub fn ready(&self) -> bool { self.revents != 0 }
}

extern "C" {
    fn pipe(fds: *mut c_int) -> c_int;
    fn fcntl(fd: c_int, op: c_int, ...) -> c_int;
    #[link_name = "poll"]
    fn c_poll(fds: *mut PollFd, count: Count, timeout: c_int) -> c_int;
    fn signal(signal: c_int, handler: usize) -> usize;
    fn kill(pid: c_int, signal: c_int) -> c_int;
    fn write(fd: c_int, buf: *const c_void, count: usize) -> isize;
}

fn result(value: c_int) -> io::Result<c_int> {
    if value < 0 { Err(io::Error::last_os_error()) } else { Ok(value) }
}

pub fn duplicate(fd: c_int) -> io::Result<File> {
    let new = result(unsafe { fcntl(fd, PLATFORM.1, 3 as c_int) })?;
    Ok(unsafe { File::from_raw_fd(new) })
}

pub fn nonblock(fd: c_int) -> io::Result<()> {
    let flags = result(unsafe { fcntl(fd, 3) })?; // F_GETFL
    result(unsafe { fcntl(fd, 4, flags | PLATFORM.0) })?; // F_SETFL
    Ok(())
}

pub fn poll(fds: &mut [PollFd], timeout: c_int) -> io::Result<()> {
    match result(unsafe { c_poll(fds.as_mut_ptr(), fds.len() as Count, timeout) }) {
        Ok(_) => Ok(()),
        Err(e) if e.kind() == io::ErrorKind::Interrupted => Ok(()),
        Err(e) => Err(e),
    }
}

static WAKE: AtomicI32 = AtomicI32::new(-1);
static TERMINATED: AtomicBool = AtomicBool::new(false);
extern "C" fn wake(signal: c_int) {
    if signal != PLATFORM.2 { TERMINATED.store(true, Relaxed); }
    let fd = WAKE.load(Relaxed);
    if fd >= 0 {
        // write is async-signal-safe. If the pipe is full the poll is already readable.
        let byte = [0u8];
        unsafe {
            // The interrupted call must still see its own errno (including EINTR).
            let saved = *errno();
            write(fd, byte.as_ptr().cast(), 1);
            *errno() = saved;
        }
    }
}
extern "C" {
    #[cfg(target_os = "linux")]
    #[link_name = "__errno_location"]
    fn errno() -> *mut c_int;
    #[cfg(target_os = "macos")]
    #[link_name = "__error"]
    fn errno() -> *mut c_int;
}

pub struct Signals { reader: File, _writer: File }
impl Signals {
    pub fn install() -> io::Result<Self> {
        let mut raw = [-1; 2];
        result(unsafe { pipe(raw.as_mut_ptr()) })?;
        let [reader, writer] = raw.map(|fd| unsafe { File::from_raw_fd(fd) });
        for file in [&reader, &writer] {
            let fd = file.as_raw_fd();
            result(unsafe { fcntl(fd, 2, 1 as c_int) })?; // F_SETFD, FD_CLOEXEC
            nonblock(fd)?;
        }
        WAKE.store(writer.as_raw_fd(), Relaxed);
        for s in [1, 2, TERM, PLATFORM.2] {
            if unsafe { signal(s, wake as *const () as usize) } == usize::MAX {
                WAKE.store(-1, Relaxed);
                return Err(io::Error::last_os_error());
            }
        }
        Ok(Self {reader, _writer: writer})
    }
    pub fn fd(&self) -> c_int { self.reader.as_raw_fd() }
    pub fn take(&mut self) -> bool {
        let mut bytes = [0; 128];
        while self.reader.read(&mut bytes).is_ok_and(|size| size > 0) {}
        TERMINATED.swap(false, Relaxed)
    }
}
impl Drop for Signals { fn drop(&mut self) { WAKE.store(-1, Relaxed); } }

pub fn signal_group(s: c_int) { unsafe { kill(-(std::process::id() as c_int), s); } }
pub fn die_by(s: c_int) {
    unsafe { signal(s, 0); kill(std::process::id() as c_int, s); }
}

#[cfg(target_os = "linux")]
const NAMES: &[&str] = &["", "SIGHUP", "SIGINT", "SIGQUIT", "SIGILL", "SIGTRAP", "SIGABRT", "SIGBUS", "SIGFPE", "SIGKILL", "SIGUSR1", "SIGSEGV", "SIGUSR2", "SIGPIPE", "SIGALRM", "SIGTERM", "SIGSTKFLT", "SIGCHLD", "SIGCONT", "SIGSTOP", "SIGTSTP", "SIGTTIN", "SIGTTOU", "SIGURG", "SIGXCPU", "SIGXFSZ", "SIGVTALRM", "SIGPROF", "SIGWINCH", "SIGIO", "SIGPWR", "SIGSYS"];
#[cfg(target_os = "macos")]
const NAMES: &[&str] = &["", "SIGHUP", "SIGINT", "SIGQUIT", "SIGILL", "SIGTRAP", "SIGABRT", "SIGEMT", "SIGFPE", "SIGKILL", "SIGBUS", "SIGSEGV", "SIGSYS", "SIGPIPE", "SIGALRM", "SIGTERM", "SIGURG", "SIGSTOP", "SIGTSTP", "SIGCONT", "SIGCHLD", "SIGTTIN", "SIGTTOU", "SIGIO", "SIGXCPU", "SIGXFSZ", "SIGVTALRM", "SIGPROF", "SIGWINCH", "SIGINFO", "SIGUSR1", "SIGUSR2"];
pub fn signal_name(s: c_int) -> &'static str { NAMES.get(s as usize).copied().unwrap_or("UNKNOWN") }
