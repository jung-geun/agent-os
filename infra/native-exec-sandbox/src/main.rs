//! Confines one workspace-scoped native-agent `exec` on Linux, then execs it.
//!
//! Usage: `native-exec-sandbox <workspace> <executable> [args...]`, or `native-exec-sandbox --probe`.
//!
//! - Landlock: the workspace is fully usable, a fixed list of system paths is read/execute only,
//!   everything else is unreachable. From ABI 6 the domain also cannot signal processes or reach
//!   abstract unix sockets outside it. Landlock itself keeps ptrace and `/proc/<pid>` of outside
//!   processes (control's environment) out of reach.
//! - seccomp: `socket(AF_UNIX, ...)` and `io_uring_setup` fail with EPERM. Landlock does not cover
//!   connect() to a pathname unix socket, so without this host-bridge.sock or docker.sock would be
//!   an escape; io_uring could open sockets without passing the syscall filter. Foreign syscall
//!   ABIs (x32, compat) kill the process so the filter cannot be bypassed by switching ABI.
//! - `--probe` applies both to itself and exits 0 only if both took effect.
//!
//! Build like native-auth-exec (static musl, no crates, `no_main` so the Rust start-up code does
//! not leave SIGPIPE ignored across exec) and install at
//! `/usr/local/libexec/agent-os/native-exec-sandbox`, or point `AGENT_OS_EXEC_SANDBOX` at it.
//! Diagnostics never print arguments: they may carry the model's command.
#![no_main]
#[cfg(not(target_os = "linux"))]
compile_error!("native-exec-sandbox is a Linux helper (Landlock, seccomp); macOS exec uses sandbox-exec");

use core::ffi::{c_char, c_int, c_long, c_void};

const ENOENT: c_int = 2;
const EPERM: u32 = 1;
const EINVAL: c_int = 22;
const O_PATH: c_int = 0o10000000;
const O_CLOEXEC: c_int = 0o2000000;
const PR_SET_NO_NEW_PRIVS: c_int = 38;
const PR_SET_SECCOMP: c_int = 22;
const SECCOMP_MODE_FILTER: c_long = 2;

// Landlock UAPI (include/uapi/linux/landlock.h); the syscall numbers are the same on every arch.
const SYS_LANDLOCK_CREATE_RULESET: c_long = 444;
const SYS_LANDLOCK_ADD_RULE: c_long = 445;
const SYS_LANDLOCK_RESTRICT_SELF: c_long = 446;
const LANDLOCK_CREATE_RULESET_VERSION: u32 = 1;
const LANDLOCK_RULE_PATH_BENEATH: c_int = 1;
const EXECUTE: u64 = 1 << 0;
const WRITE_FILE: u64 = 1 << 1;
const READ_FILE: u64 = 1 << 2;
const READ_DIR: u64 = 1 << 3;
const TRUNCATE: u64 = 1 << 14;
const IOCTL_DEV: u64 = 1 << 15;
/// Rights that apply to a file rather than a directory; a file rule with any other right is EINVAL.
const FILE_RIGHTS: u64 = EXECUTE | WRITE_FILE | READ_FILE | TRUNCATE | IOCTL_DEV;
const SCOPE_ABSTRACT_UNIX_SOCKET: u64 = 1 << 0;
const SCOPE_SIGNAL: u64 = 1 << 1;

#[repr(C)]
struct RulesetAttr {
    handled_access_fs: u64,
    handled_access_net: u64,
    scoped: u64,
}
#[repr(C, packed)]
struct PathBeneathAttr {
    allowed_access: u64,
    parent_fd: i32,
}
#[repr(C)]
#[derive(Clone, Copy)]
struct SockFilter {
    code: u16,
    jt: u8,
    jf: u8,
    k: u32,
}
#[repr(C)]
struct SockFprog {
    len: u16,
    filter: *const SockFilter,
}

extern "C" {
    fn syscall(number: c_long, ...) -> c_long;
    fn prctl(option: c_int, ...) -> c_int;
    fn open(path: *const c_char, flags: c_int, ...) -> c_int;
    fn close(fd: c_int) -> c_int;
    fn execv(path: *const c_char, argv: *const *const c_char) -> c_int;
    fn write(fd: c_int, buffer: *const c_void, count: usize) -> c_long;
    #[cfg_attr(any(target_os = "linux", target_os = "android"), link_name = "__errno_location")]
    fn errno_location() -> *mut c_int;
}

fn diagnostic(message: &[u8]) {
    unsafe {
        write(2, message.as_ptr().cast(), message.len());
    }
}

/// Read and execute only. Missing paths are skipped: not every distribution has every one.
/// /proc stays readable for ps and friends, so other processes' command lines are visible (accepted, low: secrets
/// never go on argv); their environ, fds and memory are not, because Landlock scopes ptrace-mode access.
const SYSTEM_PATHS: &[&[u8]] = &[
    b"/usr\0", b"/bin\0", b"/sbin\0", b"/lib\0", b"/lib32\0", b"/lib64\0", b"/libx32\0",
    b"/etc\0", b"/opt\0", b"/proc\0", b"/dev\0", b"/run/systemd/resolve\0",
];
/// Device files a shell writes to; /dev as a whole stays read-only.
const DEVICE_FILES: &[&[u8]] = &[
    b"/dev/null\0", b"/dev/zero\0", b"/dev/full\0", b"/dev/random\0", b"/dev/urandom\0", b"/dev/tty\0",
];

/// Every filesystem right this kernel's ABI knows: all of them are denied unless a rule grants them.
fn handled_fs(abi: c_long) -> u64 {
    let mut rights = (1u64 << 13) - 1; // ABI 1: EXECUTE .. MAKE_SYM
    if abi >= 2 {
        rights |= 1 << 13; // REFER
    }
    if abi >= 3 {
        rights |= TRUNCATE;
    }
    if abi >= 5 {
        rights |= IOCTL_DEV;
    }
    rights
}

/// Grants `rights` beneath `path`; a regular file gets only the file rights among them.
unsafe fn allow(ruleset: c_int, path: *const c_char, rights: u64) -> Result<(), &'static [u8]> {
    let fd = open(path, O_PATH | O_CLOEXEC);
    if fd < 0 {
        return if *errno_location() == ENOENT { Ok(()) } else { Err(b"cannot open a sandbox path\n") };
    }
    let mut attr = PathBeneathAttr { allowed_access: rights, parent_fd: fd };
    let mut result = syscall(SYS_LANDLOCK_ADD_RULE, ruleset, LANDLOCK_RULE_PATH_BENEATH, &attr as *const PathBeneathAttr, 0u32);
    if result != 0 && *errno_location() == EINVAL {
        attr.allowed_access = rights & FILE_RIGHTS;
        result = syscall(SYS_LANDLOCK_ADD_RULE, ruleset, LANDLOCK_RULE_PATH_BENEATH, &attr as *const PathBeneathAttr, 0u32);
    }
    close(fd);
    if result != 0 { Err(b"landlock rule rejected\n") } else { Ok(()) }
}

unsafe fn landlock(workspace: Option<*const c_char>) -> Result<(), &'static [u8]> {
    let abi = syscall(SYS_LANDLOCK_CREATE_RULESET, core::ptr::null::<c_void>(), 0usize, LANDLOCK_CREATE_RULESET_VERSION);
    // ABI 3 (Linux 6.2) is the floor: below it truncate() on any path is unchecked, so files outside the workspace,
    // protected state included, could be emptied. Below ABI 6 signals to outside processes are not scoped (an accepted
    // gap: it allows killing, not reading or writing). No ABI covers chmod, utimes or xattrs on outside paths.
    if abi < 3 {
        return Err(b"Landlock ABI 3 (Linux 6.2) or newer is required\n");
    }
    let handled = handled_fs(abi);
    let attr = RulesetAttr {
        handled_access_fs: handled,
        handled_access_net: 0,
        scoped: if abi >= 6 { SCOPE_ABSTRACT_UNIX_SOCKET | SCOPE_SIGNAL } else { 0 },
    };
    // Older kernels reject a struct larger than they know unless the extra fields are zero.
    let size = if abi >= 6 { 24usize } else { 8usize };
    let ruleset = syscall(SYS_LANDLOCK_CREATE_RULESET, &attr as *const RulesetAttr, size, 0u32) as c_int;
    if ruleset < 0 {
        return Err(b"cannot create a Landlock ruleset\n");
    }
    let read = (EXECUTE | READ_FILE | READ_DIR) & handled;
    for path in SYSTEM_PATHS {
        allow(ruleset, path.as_ptr().cast(), read)?;
    }
    for path in DEVICE_FILES {
        allow(ruleset, path.as_ptr().cast(), (READ_FILE | WRITE_FILE | TRUNCATE | IOCTL_DEV) & handled)?;
    }
    allow(ruleset, b"/dev/pts\0".as_ptr().cast(), (READ_FILE | WRITE_FILE | IOCTL_DEV) & handled)?;
    if let Some(workspace) = workspace {
        allow(ruleset, workspace, handled)?;
    }
    if syscall(SYS_LANDLOCK_RESTRICT_SELF, ruleset, 0u32) != 0 {
        return Err(b"cannot apply the Landlock ruleset\n");
    }
    close(ruleset);
    Ok(())
}

const LD_W_ABS: u16 = 0x20;
const JEQ_K: u16 = 0x15;
const JGE_K: u16 = 0x35;
const RET_K: u16 = 0x06;
const RET_ALLOW: u32 = 0x7fff_0000;
const RET_KILL_PROCESS: u32 = 0x8000_0000;
const RET_ERRNO_EPERM: u32 = 0x0005_0000 | EPERM;
const AF_UNIX: u32 = 1;

struct Arch {
    audit: u32,
    /// Syscall numbers at or above this belong to another ABI on the same arch (x86_64's x32); 0 = none.
    foreign_from: u32,
    socket: u32,
    /// Fail with EPERM. io_uring could open sockets without passing this filter. Landlock never checks ownership or
    /// extended-attribute changes, by path or by fd, and a read-only open of any system path is enough for the fd
    /// forms, so every chown/xattr setter is refused, as is file_setattr (inode flags, Linux 6.17).
    /// chmod/fchmod/utimensat are allowed on purpose (accepted risk): blocking them breaks chmod +x, git, npm and tar,
    /// so a workspace command can still change the mode or times of an outside path it cannot read or write.
    denied: &'static [u32],
}
// Numbers checked against the kernel headers (asm-generic/unistd.h, x86_64 unistd_64.h). setxattrat/removexattrat
// (463/466, Linux 6.13) and file_setattr (469, 6.17) share one number on every arch.
#[cfg(target_arch = "aarch64")]
const ARCH: Arch = Arch {
    audit: 0xC000_00B7, // AUDIT_ARCH_AARCH64
    foreign_from: 0,
    socket: 198,
    // io_uring_setup, fchownat, fchown, setxattr, lsetxattr, fsetxattr, removexattr, lremovexattr, fremovexattr,
    // setxattrat, removexattrat, file_setattr
    denied: &[425, 54, 55, 5, 6, 7, 14, 15, 16, 463, 466, 469],
};
#[cfg(target_arch = "x86_64")]
const ARCH: Arch = Arch {
    audit: 0xC000_003E, // AUDIT_ARCH_X86_64; i386 compat calls carry another audit arch and are killed
    foreign_from: 0x4000_0000,
    socket: 41,
    // io_uring_setup, chown, fchown, lchown, fchownat, setxattr, lsetxattr, fsetxattr, removexattr, lremovexattr,
    // fremovexattr, setxattrat, removexattrat, file_setattr
    denied: &[425, 92, 93, 94, 260, 188, 189, 190, 197, 198, 199, 463, 466, 469],
};

const MAX_FILTER: usize = 32;
/// seccomp_data: nr at 0, arch at 4, args[0] (low half on little-endian) at 16. The program ends in three returns:
/// allow, EPERM, kill; every jump is computed against those positions.
fn filter(program: &mut [SockFilter; MAX_FILTER]) -> Result<usize, &'static [u8]> {
    // arch check (2), nr load (1), x32 check, one test per denied call, AF_UNIX check (3), returns (3).
    let len = 9 + (ARCH.foreign_from != 0) as usize + ARCH.denied.len();
    if len > MAX_FILTER {
        return Err(b"seccomp filter too long\n");
    }
    let (allow, errno, kill) = (len - 3, len - 2, len - 1);
    let mut at = 0;
    let mut push = |code: u16, target_true: usize, target_false: usize, k: u32, at: &mut usize| {
        // A jump counts from the next instruction; a non-jump ignores both targets.
        let rel = |target: usize| if code == JEQ_K || code == JGE_K { (target - *at - 1) as u8 } else { 0 };
        program[*at] = SockFilter { code, jt: rel(target_true), jf: rel(target_false), k };
        *at += 1;
    };
    push(LD_W_ABS, 0, 0, 4, &mut at);
    push(JEQ_K, at + 1, kill, ARCH.audit, &mut at);
    push(LD_W_ABS, 0, 0, 0, &mut at);
    if ARCH.foreign_from != 0 {
        push(JGE_K, kill, at + 1, ARCH.foreign_from, &mut at);
    }
    for &number in ARCH.denied {
        push(JEQ_K, errno, at + 1, number, &mut at);
    }
    push(JEQ_K, at + 1, allow, ARCH.socket, &mut at);
    push(LD_W_ABS, 0, 0, 16, &mut at);
    push(JEQ_K, errno, allow, AF_UNIX, &mut at);
    push(RET_K, 0, 0, RET_ALLOW, &mut at);
    push(RET_K, 0, 0, RET_ERRNO_EPERM, &mut at);
    push(RET_K, 0, 0, RET_KILL_PROCESS, &mut at);
    // Every jump was aimed at positions derived from `len`; a miscount would send them to the wrong return.
    if at != len {
        return Err(b"seccomp filter miscounted\n");
    }
    Ok(at)
}

unsafe fn seccomp() -> Result<(), &'static [u8]> {
    let mut program = [const { SockFilter { code: 0, jt: 0, jf: 0, k: 0 } }; MAX_FILTER];
    let len = filter(&mut program)?;
    let fprog = SockFprog { len: len as u16, filter: program.as_ptr() };
    if prctl(PR_SET_SECCOMP, SECCOMP_MODE_FILTER, &fprog as *const SockFprog) != 0 {
        return Err(b"cannot install the seccomp filter\n");
    }
    Ok(())
}

unsafe fn confine(workspace: Option<*const c_char>) -> Result<(), &'static [u8]> {
    // Required by both Landlock and seccomp for an unprivileged caller, and keeps setuid binaries inert.
    if prctl(PR_SET_NO_NEW_PRIVS, 1 as c_long, 0 as c_long, 0 as c_long, 0 as c_long) != 0 {
        return Err(b"cannot set no_new_privs\n");
    }
    landlock(workspace)?;
    seccomp()
}

#[no_mangle]
pub extern "C" fn main(argc: c_int, argv: *const *const c_char) -> c_int {
    // SAFETY: argv has argc valid NUL-terminated entries followed by a null pointer.
    unsafe {
        let arg = |index: usize| *argv.add(index);
        let first = if argc >= 2 { core::ffi::CStr::from_ptr(arg(1)).to_bytes() } else { b"" };
        if argc == 2 && first == b"--probe" {
            return match confine(None) {
                Ok(()) => 0,
                Err(message) => {
                    diagnostic(b"native-exec-sandbox: ");
                    diagnostic(message);
                    3
                }
            };
        }
        if argc < 3 || first.first() != Some(&b'/') || *arg(2) as u8 != b'/' {
            diagnostic(b"native-exec-sandbox: usage: native-exec-sandbox <absolute workspace> <absolute executable> [args...]\n");
            return 126;
        }
        if let Err(message) = confine(Some(arg(1))) {
            diagnostic(b"native-exec-sandbox: ");
            diagnostic(message);
            return 126;
        }
        execv(arg(2), argv.add(2));
        diagnostic(if *errno_location() == ENOENT { b"native-exec-sandbox: executable missing\n" } else { b"native-exec-sandbox: executable failed\n" });
        127
    }
}
