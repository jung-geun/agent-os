//! Binds exactly one exec to its parent's lifetime.
//!
//! OpenShell forbids util-linux `setpriv` capability reapplication, so this helper changes no
//! credentials, capabilities or environment. It must stay equivalent to the C helper it replaces:
//! parent check, `prctl(PR_SET_PDEATHSIG, SIGKILL)`, re-check, `umask(0077)`, `execv`.
//!
//! `no_main` keeps the Rust runtime out of the way: its start-up code would set SIGPIPE to
//! "ignore", and ignored dispositions survive `exec`. argv may contain secrets, so diagnostics
//! never print arguments or paths.
#![no_main]

use core::ffi::{c_char, c_int, c_long, c_ulong, c_void};

const SIGKILL: c_int = 9;
const PR_SET_PDEATHSIG: c_int = 1;
const ENOENT: c_int = 2;

extern "C" {
    fn getppid() -> c_int;
    fn prctl(option: c_int, arg2: c_ulong, ...) -> c_int;
    fn raise(signal: c_int) -> c_int;
    fn umask(mask: u32) -> u32;
    fn execv(path: *const c_char, argv: *const *const c_char) -> c_int;
    fn write(fd: c_int, buffer: *const c_void, count: usize) -> c_long;
    #[cfg_attr(any(target_os = "linux", target_os = "android"), link_name = "__errno_location")]
    fn errno_location() -> *mut c_int;
}

fn diagnostic(message: &[u8]) {
    // Best effort, like the C helper's fputs to an unbuffered stderr.
    unsafe {
        write(2, message.as_ptr().cast(), message.len());
    }
}

#[no_mangle]
pub extern "C" fn main(argc: c_int, argv: *const *const c_char) -> c_int {
    // SAFETY: argv has argc valid NUL-terminated entries followed by a null pointer.
    unsafe {
        if argc < 2 || *(*argv.add(1)) as u8 != b'/' {
            diagnostic(b"native-auth-exec: absolute executable required\n");
            return 126;
        }
        let parent = getppid();
        if parent <= 1 || prctl(PR_SET_PDEATHSIG, SIGKILL as c_ulong) != 0 {
            diagnostic(b"native-auth-exec: parent lifetime protection unavailable\n");
            return 126;
        }
        if getppid() != parent {
            raise(SIGKILL);
            return 126;
        }
        umask(0o077);
        execv(*argv.add(1), argv.add(1));
        if *errno_location() == ENOENT {
            diagnostic(b"native-auth-exec: executable missing\n");
        } else {
            diagnostic(b"native-auth-exec: executable failed\n");
        }
        127
    }
}
