//! Owner-confirmed finite deletion of npm content-cache files for AgentOS.
//!
//! usage: cache-cleanup ROOT ROOT_DEV ROOT_INO QUARANTINE_ID
//! ROOT must be an absolute canonical path ending in /.npm/_cacache/content-v2/sha512 whose
//! directory identity matches ROOT_DEV/ROOT_INO; QUARANTINE_ID is 32 lowercase hex digits.
//! stdin: one approved file per line, "aa/bb/<124 hex>\tDEV\tINO\tSIZE\tMTIME_MS\tCTIME_MS\tBLOCKS".
//! stdout: one JSON receipt. Exit 64 = usage, 65 = root or quarantine refused, 0 = receipt printed.
//!
//! No recursion, shell, symlink following or user-data roots. Each approved file is atomically moved
//! into a private 0700 quarantine directory before its identity is re-checked and it is unlinked, so
//! a replacement injected after validation is never deleted from the public parent.
//!
//! This is a line-for-line port of the C helper it replaces (macOS arm64 only). The libc surface is
//! declared by hand so the build needs no crates. Lines are read with libc getline and parsed with
//! libc sscanf on purpose: the receipt contract depends on their exact %llu/%lf and
//! whitespace-directive semantics, which a Rust reimplementation would only approximate.
#![cfg(target_os = "macos")]

use std::ffi::{c_char, c_int, c_long, c_uint, c_void, CStr, CString};
use std::mem::MaybeUninit;
use std::os::unix::ffi::OsStringExt;
use std::ptr;

const ROOT_SUFFIX: &[u8] = b"/.npm/_cacache/content-v2/sha512";
const MAX_ENTRIES: u32 = 25000;
const LINE_FORMAT: &CStr =
    c"%2[a-f0-9]/%2[a-f0-9]/%124[a-f0-9]\t%llu\t%llu\t%llu\t%lf\t%lf\t%llu %c";

const O_RDONLY: c_int = 0;
const O_NOFOLLOW: c_int = 0x0100;
const O_DIRECTORY: c_int = 0x0010_0000;
const O_CLOEXEC: c_int = 0x0100_0000;
const AT_SYMLINK_NOFOLLOW: c_int = 0x0020;
const AT_REMOVEDIR: c_int = 0x0080;
const RENAME_EXCL: c_uint = 0x0004;
const ENOENT: c_int = 2;
const S_IFMT: u16 = 0o170000;
const S_IFDIR: u16 = 0o040000;
const S_IFREG: u16 = 0o100000;
const SIGPIPE: c_int = 13;
const SIG_DFL: usize = 0;

#[repr(C)]
struct TimeSpec {
    seconds: c_long,
    nanoseconds: c_long,
}

/// `struct stat` with 64-bit inodes, the only layout on arm64. Unread fields still fix the layout.
#[allow(dead_code)]
#[repr(C)]
struct Stat {
    dev: i32,
    mode: u16,
    nlink: u16,
    ino: u64,
    uid: u32,
    gid: u32,
    rdev: i32,
    access: TimeSpec,
    modification: TimeSpec,
    change: TimeSpec,
    birth: TimeSpec,
    size: i64,
    blocks: i64,
    block_size: i32,
    flags: u32,
    generation: u32,
    spare: i32,
    quad_spare: [i64; 2],
}
const _: () = {
    assert!(std::mem::size_of::<Stat>() == 144);
    assert!(std::mem::offset_of!(Stat, nlink) == 6);
    assert!(std::mem::offset_of!(Stat, ino) == 8);
    assert!(std::mem::offset_of!(Stat, uid) == 16);
    assert!(std::mem::offset_of!(Stat, modification) == 48);
    assert!(std::mem::offset_of!(Stat, change) == 64);
    assert!(std::mem::offset_of!(Stat, size) == 96);
    assert!(std::mem::offset_of!(Stat, blocks) == 104);
};

extern "C" {
    static __stdinp: *mut c_void;
    fn __error() -> *mut c_int;
    fn close(fd: c_int) -> c_int;
    fn free(pointer: *mut c_void);
    fn fstat(fd: c_int, buffer: *mut Stat) -> c_int;
    fn fstatat(fd: c_int, path: *const c_char, buffer: *mut Stat, flags: c_int) -> c_int;
    fn fsync(fd: c_int) -> c_int;
    fn getline(line: *mut *mut c_char, capacity: *mut usize, stream: *mut c_void) -> isize;
    fn getuid() -> u32;
    fn mkdirat(fd: c_int, path: *const c_char, mode: u16) -> c_int;
    fn open(path: *const c_char, flags: c_int, ...) -> c_int;
    fn openat(fd: c_int, path: *const c_char, flags: c_int, ...) -> c_int;
    #[cfg(any(feature = "test-barrier", feature = "test-after-rename"))]
    fn read(fd: c_int, buffer: *mut c_void, count: usize) -> isize;
    fn renameatx_np(from_fd: c_int, from: *const c_char, to_fd: c_int, to: *const c_char, flags: c_uint) -> c_int;
    fn signal(signal: c_int, handler: usize) -> usize;
    fn sscanf(input: *const c_char, format: *const c_char, ...) -> c_int;
    fn strtoull(text: *const c_char, end: *mut *mut c_char, base: c_int) -> u64;
    fn unlinkat(fd: c_int, path: *const c_char, flags: c_int) -> c_int;
    fn write(fd: c_int, buffer: *const c_void, count: usize) -> isize;
}

fn errno() -> c_int {
    unsafe { *__error() }
}

/// An owned descriptor, closed on drop.
struct Fd(c_int);

impl Fd {
    fn raw(&self) -> c_int {
        self.0
    }
}

impl Drop for Fd {
    fn drop(&mut self) {
        unsafe {
            close(self.0);
        }
    }
}

fn fstat_fd(fd: &Fd) -> Option<Stat> {
    let mut st = MaybeUninit::<Stat>::uninit();
    // SAFETY: fstat fully initialises the buffer when it returns 0.
    (unsafe { fstat(fd.raw(), st.as_mut_ptr()) } == 0).then(|| unsafe { st.assume_init() })
}

fn lstat_at(directory: &Fd, name: &CStr) -> Option<Stat> {
    let mut st = MaybeUninit::<Stat>::uninit();
    // SAFETY: fstatat fully initialises the buffer when it returns 0.
    let status = unsafe { fstatat(directory.raw(), name.as_ptr(), st.as_mut_ptr(), AT_SYMLINK_NOFOLLOW) };
    (status == 0).then(|| unsafe { st.assume_init() })
}

/// Opens one directory component without following a symlink; owner must be the caller or root.
fn directory(parent: c_int, name: &CStr) -> Option<Fd> {
    let fd = unsafe { openat(parent, name.as_ptr(), O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC) };
    if fd < 0 {
        return None;
    }
    let fd = Fd(fd);
    let st = fstat_fd(&fd)?;
    let uid = unsafe { getuid() };
    (st.mode & S_IFMT == S_IFDIR && (st.uid == uid || st.uid == 0)).then_some(fd)
}

fn contains(haystack: &[u8], needle: &[u8]) -> bool {
    haystack.windows(needle.len()).any(|window| window == needle)
}

/// Walks a canonical absolute path from "/" one component at a time.
fn root_directory(path: &[u8]) -> Option<Fd> {
    if path.first() != Some(&b'/') || contains(path, b"/../") || contains(path, b"/./") || contains(path, b"//") {
        return None;
    }
    let root = unsafe { open(c"/".as_ptr(), O_RDONLY | O_DIRECTORY | O_CLOEXEC) };
    if root < 0 {
        return None;
    }
    let mut fd = Fd(root);
    for part in path.split(|&byte| byte == b'/').filter(|part| !part.is_empty()) {
        // argv strings cannot contain NUL, so every component converts.
        let name = CString::new(part).ok()?;
        fd = directory(fd.raw(), &name)?;
    }
    Some(fd)
}

fn hex(value: &[u8], length: usize) -> bool {
    value.len() == length && value.iter().all(|byte| matches!(byte, b'a'..=b'f' | b'0'..=b'9'))
}

fn milliseconds(time: &TimeSpec) -> f64 {
    time.seconds as f64 * 1000.0 + time.nanoseconds as f64 / 1_000_000.0
}

/// One approved stdin line, as produced by the preview.
struct Approved {
    first: [u8; 3],
    second: [u8; 3],
    leaf: [u8; 125],
    dev: u64,
    ino: u64,
    size: u64,
    mtime: f64,
    ctime: f64,
    blocks: u64,
}

fn until_nul(buffer: &[u8]) -> &CStr {
    // sscanf always terminates a matched %[ conversion inside the buffer.
    CStr::from_bytes_until_nul(buffer).unwrap_or(c"")
}

impl Approved {
    fn parse(line: &CStr) -> Option<Approved> {
        let mut file = Approved {
            first: [0; 3],
            second: [0; 3],
            leaf: [0; 125],
            dev: 0,
            ino: 0,
            size: 0,
            mtime: 0.0,
            ctime: 0.0,
            blocks: 0,
        };
        let mut extra: c_char = 0;
        // SAFETY: field widths in LINE_FORMAT fit the buffers (2+1, 2+1, 124+1), and every
        // conversion receives a pointer of its exact type.
        let matched = unsafe {
            sscanf(
                line.as_ptr(),
                LINE_FORMAT.as_ptr(),
                file.first.as_mut_ptr().cast::<c_char>(),
                file.second.as_mut_ptr().cast::<c_char>(),
                file.leaf.as_mut_ptr().cast::<c_char>(),
                &mut file.dev as *mut u64,
                &mut file.ino as *mut u64,
                &mut file.size as *mut u64,
                &mut file.mtime as *mut f64,
                &mut file.ctime as *mut f64,
                &mut file.blocks as *mut u64,
                &mut extra as *mut c_char,
            )
        };
        let valid = matched == 9
            && hex(file.first().to_bytes(), 2)
            && hex(file.second().to_bytes(), 2)
            && hex(file.leaf().to_bytes(), 124);
        valid.then_some(file)
    }

    fn first(&self) -> &CStr {
        until_nul(&self.first)
    }

    fn second(&self) -> &CStr {
        until_nul(&self.second)
    }

    fn leaf(&self) -> &CStr {
        until_nul(&self.leaf)
    }

    /// A regular, singly linked, caller-owned file with the approved identity, size and times.
    fn matches(&self, st: &Stat, check_ctime: bool) -> bool {
        st.mode & S_IFMT == S_IFREG
            && st.uid == unsafe { getuid() }
            && st.nlink == 1
            // dev_t is signed: sign extension matches the C (uint64_t) cast.
            && st.dev as u64 == self.dev
            && st.ino == self.ino
            && st.size as u64 == self.size
            && milliseconds(&st.modification) == self.mtime
            && (!check_ctime || milliseconds(&st.change) == self.ctime)
    }
}

/// libc getline over the C stdin stream; the buffer is freed on drop.
struct Lines {
    line: *mut c_char,
    capacity: usize,
}

impl Lines {
    /// The next line as C sees it: up to its first NUL byte.
    fn next_line(&mut self) -> Option<&CStr> {
        let length = unsafe { getline(&mut self.line, &mut self.capacity, __stdinp) };
        // SAFETY: on success getline leaves a NUL-terminated buffer in self.line.
        (length > 0).then(|| unsafe { CStr::from_ptr(self.line) })
    }
}

impl Drop for Lines {
    fn drop(&mut self) {
        unsafe { free(self.line.cast()) }
    }
}

/// Test binaries only: report a phase on fd 4, then wait for one release byte on fd 3.
#[cfg(any(feature = "test-barrier", feature = "test-after-rename"))]
fn test_barrier(phase: &[u8]) -> bool {
    let mut release = 0u8;
    unsafe {
        write(4, phase.as_ptr().cast(), phase.len());
        read(3, (&mut release as *mut u8).cast(), 1) == 1
    }
}

fn identity(text: &CStr) -> u64 {
    unsafe { strtoull(text.as_ptr(), ptr::null_mut(), 10) }
}

fn write_all(fd: c_int, mut data: &[u8]) {
    while !data.is_empty() {
        let written = unsafe { write(fd, data.as_ptr().cast(), data.len()) };
        if written <= 0 {
            return;
        }
        data = &data[written as usize..];
    }
}

fn main() {
    std::process::exit(run());
}

fn run() -> i32 {
    // The Rust runtime ignores SIGPIPE; restore the default so a closed reader ends us as it did C.
    unsafe {
        signal(SIGPIPE, SIG_DFL);
    }
    // argv strings cannot contain NUL, so every argument converts.
    let Some(args) = std::env::args_os()
        .map(|argument| CString::new(argument.into_vec()).ok())
        .collect::<Option<Vec<CString>>>()
    else {
        return 64;
    };
    if args.len() != 5 || !hex(args[4].to_bytes(), 32) {
        return 64;
    }
    let root_path = args[1].to_bytes();
    if root_path.len() <= ROOT_SUFFIX.len() || !root_path.ends_with(ROOT_SUFFIX) {
        return 64;
    }
    let Some(root) = root_directory(root_path) else {
        return 65;
    };
    let Some(root_stat) = fstat_fd(&root) else {
        return 65;
    };
    if root_stat.uid != unsafe { getuid() }
        || root_stat.dev as u64 != identity(&args[2])
        || root_stat.ino != identity(&args[3])
    {
        return 65;
    }
    let quarantine = CString::new([b".agentos-cleanup-", args[4].to_bytes()].concat()).expect("hex has no NUL");
    if unsafe { mkdirat(root.raw(), quarantine.as_ptr(), 0o700) } != 0 {
        return 65;
    }
    let Some(held) = directory(root.raw(), &quarantine) else {
        return 65;
    };
    if unsafe { fsync(root.raw()) } != 0 {
        return 65;
    }

    let (mut removed, mut skipped, mut failed) = (0u32, 0u32, 0u32);
    let mut removed_bytes = 0u64;
    let mut retained_entries: Vec<u32> = Vec::new();
    let mut index = 0u32;
    let mut lines = Lines { line: ptr::null_mut(), capacity: 0 };
    while let Some(line) = lines.next_line() {
        index = index.wrapping_add(1);
        let parsed = if index > MAX_ENTRIES { None } else { Approved::parse(line) };
        let Some(file) = parsed else {
            failed += 1;
            continue;
        };
        let Some(parent) = directory(root.raw(), file.first()).and_then(|a| directory(a.raw(), file.second())) else {
            failed += 1;
            continue;
        };
        let leaf = file.leaf();
        if !lstat_at(&parent, leaf).is_some_and(|before| file.matches(&before, true)) {
            skipped += 1;
            continue;
        }
        // Test binaries only: force an actual replacement after validation, before atomic custody.
        #[cfg(feature = "test-barrier")]
        if index == 1 && !test_barrier(b"validated\n") {
            failed += 1;
            continue;
        }
        let entry = CString::new(format!("entry-{index}")).expect("decimal has no NUL");
        if unsafe { renameatx_np(parent.raw(), leaf.as_ptr(), held.raw(), entry.as_ptr(), RENAME_EXCL) } != 0 {
            if errno() == ENOENT {
                skipped += 1;
            } else {
                failed += 1;
            }
            continue;
        }
        // Persist both sides of custody before deleting or exposing the test crash barrier.
        if unsafe { fsync(held.raw()) } != 0 || unsafe { fsync(parent.raw()) } != 0 {
            retained_entries.push(index);
            failed += 1;
            continue;
        }
        #[cfg(feature = "test-after-rename")]
        if index == 1 && !test_barrier(b"custody\n") {
            retained_entries.push(index);
            failed += 1;
            continue;
        }
        // Rename can change ctime. Identity, size and mtime must still match the approved inode.
        if !lstat_at(&held, &entry).is_some_and(|moved| file.matches(&moved, false)) {
            if unsafe { renameatx_np(held.raw(), entry.as_ptr(), parent.raw(), leaf.as_ptr(), RENAME_EXCL) } != 0 {
                retained_entries.push(index);
                failed += 1;
            }
            skipped += 1;
            continue;
        }
        // The private 0700 directory owns the name now; never unlink from a mutable public parent.
        if unsafe { unlinkat(held.raw(), entry.as_ptr(), 0) } != 0 {
            failed += 1;
            retained_entries.push(index);
        } else {
            removed += 1;
            removed_bytes = removed_bytes.wrapping_add(file.blocks);
        }
    }
    drop(lines);
    drop(held);
    let retained = retained_entries.len();
    if retained == 0 && unsafe { unlinkat(root.raw(), quarantine.as_ptr(), AT_REMOVEDIR) } != 0 {
        failed += 1;
    }
    drop(root);

    let quarantine_name = if retained == 0 {
        "null".to_owned()
    } else {
        format!("\"{}\"", quarantine.to_str().expect("quarantine name is ASCII"))
    };
    let entries = retained_entries.iter().map(u32::to_string).collect::<Vec<_>>().join(",");
    let receipt = format!(
        "{{\"removedFiles\":{removed},\"removedAllocatedBytes\":{removed_bytes},\"skippedFiles\":{skipped},\
         \"failedFiles\":{failed},\"retainedFiles\":{retained},\"quarantineName\":{quarantine_name},\
         \"retainedEntries\":[{entries}]}}\n"
    );
    write_all(1, receipt.as_bytes());
    0
}
