//! The few libc calls std does not offer. Declared here (no third-party crates); values are per platform.
use std::ffi::{c_int, c_void};
use std::io;
use std::os::fd::{FromRawFd, RawFd};

pub const POLLIN: i16 = 1;
pub const POLLOUT: i16 = 4;
pub const POLLERR: i16 = 8;
pub const POLLHUP: i16 = 16;
pub const POLLNVAL: i16 = 32;
pub const ESRCH: i32 = 3;
pub const SIGINT: i32 = 2;
pub const SIGKILL: i32 = 9;
pub const SIGTERM: i32 = 15;
#[cfg(target_os = "macos")]
pub const SIGCHLD: i32 = 20;
#[cfg(target_os = "linux")]
pub const SIGCHLD: i32 = 17;
const WNOHANG: c_int = 1;

#[cfg(target_os = "macos")]
mod os {
    pub const O_NOFOLLOW: i32 = 0x0100;
    pub const O_NONBLOCK: i32 = 0x0004;
    pub const EINPROGRESS: i32 = 36;
    pub const RLIMIT_NOFILE: i32 = 8;
    /// OPEN_MAX: setrlimit refuses a larger soft limit even when the hard limit says "unlimited".
    pub const NOFILE_CEILING: u64 = 10_240;
    pub type NfdsT = u32;
}
#[cfg(target_os = "linux")]
mod os {
    #[cfg(any(target_arch = "aarch64", target_arch = "arm"))]
    pub const O_NOFOLLOW: i32 = 0x8000;
    #[cfg(not(any(target_arch = "aarch64", target_arch = "arm")))]
    pub const O_NOFOLLOW: i32 = 0x20000;
    pub const O_NONBLOCK: i32 = 0x0800;
    pub const EINPROGRESS: i32 = 115;
    pub const RLIMIT_NOFILE: i32 = 7;
    pub const NOFILE_CEILING: u64 = 1_048_576;
    pub type NfdsT = std::ffi::c_ulong;
}
pub use os::{O_NOFOLLOW, O_NONBLOCK};

#[repr(C)]
#[derive(Clone, Copy)]
pub struct PollFd {
    pub fd: RawFd,
    pub events: i16,
    pub revents: i16,
}
#[repr(C)]
struct SockAddrIn {
    #[cfg(target_os = "macos")]
    len: u8,
    #[cfg(target_os = "macos")]
    family: u8,
    #[cfg(target_os = "linux")]
    family: u16,
    port: u16,
    addr: u32,
    zero: [u8; 8],
}
#[repr(C)]
struct RLimit {
    soft: u64,
    hard: u64,
}

mod c {
    use super::*;
    extern "C" {
        pub fn poll(fds: *mut PollFd, count: os::NfdsT, timeout: c_int) -> c_int;
        pub fn kill(pid: i32, signal: c_int) -> c_int;
        pub fn getuid() -> u32;
        pub fn waitpid(pid: i32, status: *mut c_int, options: c_int) -> i32;
        pub fn socket(domain: c_int, kind: c_int, protocol: c_int) -> c_int;
        pub fn connect(fd: c_int, address: *const c_void, length: u32) -> c_int;
        pub fn listen(fd: c_int, backlog: c_int) -> c_int;
        pub fn fcntl(fd: c_int, command: c_int, ...) -> c_int;
        pub fn pipe(fds: *mut c_int) -> c_int;
        pub fn write(fd: c_int, data: *const c_void, count: usize) -> isize;
        pub fn read(fd: c_int, data: *mut c_void, count: usize) -> isize;
        pub fn getrlimit(resource: c_int, limit: *mut RLimit) -> c_int;
        pub fn setrlimit(resource: c_int, limit: *const RLimit) -> c_int;
        pub fn signal(signal: c_int, handler: usize) -> usize;
    }
}
const F_SETFD: c_int = 2;
const F_GETFL: c_int = 3;
const F_SETFL: c_int = 4;

pub fn getuid() -> u32 {
    unsafe { c::getuid() }
}
/// kill(2); signal 0 only asks whether the process exists.
pub fn kill(pid: i32, signal: i32) -> Result<(), i32> {
    if unsafe { c::kill(pid, signal) } == 0 {
        Ok(())
    } else {
        Err(io::Error::last_os_error().raw_os_error().unwrap_or(0))
    }
}
/// ESRCH only: a process of another owner (EPERM) exists.
pub fn gone(pid: i32) -> bool {
    kill(pid, 0) == Err(ESRCH)
}
/// One finished child, if any: (pid, exit code; 128 + signal when a signal ended it).
pub fn wait_any() -> Option<(i32, i32)> {
    let mut status = 0;
    let pid = unsafe { c::waitpid(-1, &mut status, WNOHANG) };
    (pid > 0).then(|| (pid, if status & 0x7f == 0 { (status >> 8) & 0xff } else { 128 + (status & 0x7f) }))
}
/// Waits until one of `fds` is ready or `timeout` ms passed (-1: no limit). An interrupted wait reads as "nothing ready".
pub fn poll(fds: &mut [PollFd], timeout: i32) -> io::Result<usize> {
    let ready = unsafe { c::poll(fds.as_mut_ptr(), fds.len() as os::NfdsT, timeout) };
    if ready >= 0 {
        return Ok(ready as usize);
    }
    let error = io::Error::last_os_error();
    if error.kind() == io::ErrorKind::Interrupted {
        for fd in fds.iter_mut() {
            fd.revents = 0;
        }
        return Ok(0);
    }
    Err(error)
}
/// Non-blocking and close-on-exec.
pub fn prepare_fd(fd: RawFd) {
    unsafe {
        c::fcntl(fd, F_SETFD, 1);
        let flags = c::fcntl(fd, F_GETFL);
        c::fcntl(fd, F_SETFL, flags | O_NONBLOCK);
    }
}
/// A non-blocking, close-on-exec pipe: (read end, write end). Both live as long as the program.
pub fn pipe() -> io::Result<(RawFd, RawFd)> {
    let mut fds = [0; 2];
    if unsafe { c::pipe(fds.as_mut_ptr()) } != 0 {
        return Err(io::Error::last_os_error());
    }
    prepare_fd(fds[0]);
    prepare_fd(fds[1]);
    Ok((fds[0], fds[1]))
}
/// Async-signal-safe: one byte into a pipe.
pub fn notify(fd: RawFd) {
    let byte = 1u8;
    unsafe { c::write(fd, (&byte as *const u8).cast(), 1) };
}
pub fn drain(fd: RawFd) {
    let mut buffer = [0u8; 256];
    while unsafe { c::read(fd, buffer.as_mut_ptr().cast(), buffer.len()) } > 0 {}
}
/// A TCP connection to 127.0.0.1:`port` that is still being made (writable once it is).
pub fn connect_loopback(port: u16) -> io::Result<std::net::TcpStream> {
    let fd = unsafe { c::socket(2, 1, 0) };
    if fd < 0 {
        return Err(io::Error::last_os_error());
    }
    prepare_fd(fd);
    let stream = unsafe { std::net::TcpStream::from_raw_fd(fd) };
    let size = std::mem::size_of::<SockAddrIn>();
    let address = SockAddrIn {
        #[cfg(target_os = "macos")]
        len: size as u8,
        family: 2,
        port: port.to_be(),
        addr: u32::from_ne_bytes([127, 0, 0, 1]),
        zero: [0; 8],
    };
    if unsafe { c::connect(fd, (&address as *const SockAddrIn).cast(), size as u32) } != 0 {
        let error = io::Error::last_os_error();
        if error.raw_os_error() != Some(os::EINPROGRESS) {
            return Err(error);
        }
    }
    Ok(stream)
}
pub fn set_backlog(fd: RawFd, backlog: i32) {
    unsafe { c::listen(fd, backlog) };
}
/// Node raises its own soft descriptor limit at start; launchd gives 256, which 120 routed connections would use up.
pub fn raise_descriptor_limit() {
    unsafe {
        let mut limit = RLimit { soft: 0, hard: 0 };
        if c::getrlimit(os::RLIMIT_NOFILE, &mut limit) == 0 {
            let wanted = limit.hard.min(os::NOFILE_CEILING);
            if limit.soft < wanted {
                limit.soft = wanted;
                c::setrlimit(os::RLIMIT_NOFILE, &limit);
            }
        }
    }
}
/// signal(2): both platforms keep the handler installed (BSD semantics); poll returns when one ran.
pub fn on_signal(signal: i32, handler: extern "C" fn(i32)) {
    unsafe { c::signal(signal, handler as *const () as usize) };
}
