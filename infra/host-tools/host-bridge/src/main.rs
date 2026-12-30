//! AgentOS host bridge (Rust).
//!
//! Configuration is read exactly like `apps/host-bridge/src/main.ts`: `AGENT_OS_HOME` (default
//! `~/Library/Application Support/AgentOS` on macOS, `$XDG_DATA_HOME/agentos` or `~/.local/share/agentos` on Linux, like
//! `platformDataHome` in apps/control/src/config.ts), `AGENT_OS_CONTROL_URL` (default `http://127.0.0.1:4310`), a private
//! `private/bridge-token` credential created with `O_EXCL` mode 0600, the socket `private/host-bridge.sock` and the
//! journal `private/host-bridge-journal`.
//! On Linux the same daemon runs; the macOS-only tools (Xcode, AppleScript) fail closed because their fixed executables
//! (/usr/bin/xcodebuild, /usr/bin/osascript) do not exist there.
#![cfg(any(target_os = "macos", target_os = "linux"))]
mod browser;
mod cdp;
// The core and ssh modules expose the full surface their differential tests cover; the daemon uses a subset.
#[allow(dead_code)]
mod canonical;
mod daemon;
mod http;
#[allow(dead_code)]
mod json;
mod proc;
#[allow(dead_code)]
mod schema;
mod sha256;
#[allow(dead_code)]
mod ssh;
mod ws;

use std::fs::{self, File, OpenOptions};
use std::io::{Read, Write};
use std::os::fd::AsRawFd;
use std::os::unix::fs::{MetadataExt, OpenOptionsExt, PermissionsExt};
use std::os::unix::net::UnixStream;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicI32, Ordering};

#[cfg(target_os = "macos")]
#[repr(C)]
struct SigAction {
    handler: usize,
    mask: u32,
    flags: i32,
}
/// glibc/musl user-space `struct sigaction` on aarch64 and x86_64: handler, 1024-bit mask, flags, restorer.
#[cfg(target_os = "linux")]
#[repr(C)]
struct SigAction {
    handler: usize,
    mask: [u64; 16],
    flags: i32,
    restorer: usize,
}

extern "C" {
    fn sigaction(signal: i32, action: *const SigAction, old: *mut SigAction) -> i32;
    fn getuid() -> u32;
    fn write(fd: i32, data: *const std::ffi::c_void, len: usize) -> isize;
}

static STOP: AtomicBool = AtomicBool::new(false);
static STOP_WAKE_FD: AtomicI32 = AtomicI32::new(-1);
extern "C" fn on_stop(_signal: i32) {
    STOP.store(true, Ordering::SeqCst);
    let fd = STOP_WAKE_FD.load(Ordering::SeqCst);
    if fd >= 0 {
        // write(2) is async-signal-safe; the nonblocking socket cannot stall a handler.
        let byte = [1u8];
        unsafe { write(fd, byte.as_ptr().cast(), byte.len()); }
    }
}

#[cfg(target_os = "macos")]
fn default_home() -> Result<PathBuf, String> {
    Ok(PathBuf::from(std::env::var("HOME").map_err(|_| "HOME is not set")?).join("Library/Application Support/AgentOS"))
}
/// XDG data home only when it is absolute (XDG Base Directory spec), else ~/.local/share.
#[cfg(target_os = "linux")]
fn default_home() -> Result<PathBuf, String> {
    let data = match std::env::var("XDG_DATA_HOME") {
        Ok(value) if value.starts_with('/') => PathBuf::from(value),
        _ => PathBuf::from(std::env::var("HOME").map_err(|_| "HOME is not set")?).join(".local/share"),
    };
    Ok(data.join("agentos"))
}

fn configuration() -> Result<daemon::Options, String> {
    let home = match std::env::var("AGENT_OS_HOME") {
        Ok(value) => PathBuf::from(value),
        Err(_) => default_home()?,
    };
    let control_url = std::env::var("AGENT_OS_CONTROL_URL").unwrap_or_else(|_| "http://127.0.0.1:4310".into());
    let private_dir = home.join("private");
    fs::create_dir_all(&private_dir).map_err(|error| error.to_string())?;
    fs::set_permissions(&private_dir, fs::Permissions::from_mode(0o700)).map_err(|error| error.to_string())?;
    let token_path = private_dir.join("bridge-token");
    match OpenOptions::new().write(true).create_new(true).mode(0o600).open(&token_path) {
        Ok(mut file) => {
            let mut bytes = [0u8; 32];
            File::open("/dev/urandom").and_then(|mut random| random.read_exact(&mut bytes)).map_err(|error| error.to_string())?;
            let hex: String = bytes.iter().map(|byte| format!("{byte:02x}")).collect();
            file.write_all(hex.as_bytes()).and_then(|()| file.sync_all()).map_err(|error| error.to_string())?;
        }
        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {}
        Err(error) => return Err(error.to_string()),
    }
    let metadata = fs::symlink_metadata(&token_path).map_err(|error| error.to_string())?;
    if !metadata.is_file() || metadata.file_type().is_symlink() || metadata.mode() & 0o077 != 0 || metadata.uid() != unsafe { getuid() } {
        return Err("Bridge credential must be an owner-only regular file".into());
    }
    let credential = fs::read_to_string(&token_path).map_err(|error| error.to_string())?.trim().to_string();
    if credential.len() != 64 || !credential.bytes().all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte)) {
        return Err("Invalid bridge credential".into());
    }
    let base = schema::url::parse(&control_url).ok_or("Invalid control URL")?;
    let authority = if base.port_string().is_empty() { base.hostname() } else { format!("{}:{}", base.hostname(), base.port_string()) };
    Ok(daemon::Options {
        socket_path: private_dir.join("host-bridge.sock").to_string_lossy().into_owned(),
        journal_dir: private_dir.join("host-bridge-journal").to_string_lossy().into_owned(),
        credential,
        authorize_url: format!("{}//{authority}/api/internal/bridge/authorize", base.protocol()),
    })
}

fn main() {
    let options = match configuration() {
        Ok(options) => options,
        Err(message) => {
            eprintln!("{message}");
            std::process::exit(1);
        }
    };
    let bridge = match daemon::Bridge::start(options) {
        Ok(bridge) => bridge,
        Err(message) => {
            eprintln!("{message}");
            std::process::exit(1);
        }
    };
    let (mut stop_reader, stop_writer) = match UnixStream::pair() {
        Ok(pair) => pair,
        Err(error) => { eprintln!("Cannot create shutdown wake socket: {error}"); bridge.close(); std::process::exit(1); }
    };
    if let Err(error) = stop_writer.set_nonblocking(true) {
        eprintln!("Cannot configure shutdown wake socket: {error}"); bridge.close(); std::process::exit(1);
    }
    STOP_WAKE_FD.store(stop_writer.as_raw_fd(), Ordering::SeqCst);
    #[cfg(target_os = "macos")]
    let action = SigAction { handler: on_stop as *const () as usize, mask: 0, flags: 0 };
    #[cfg(target_os = "linux")]
    let action = SigAction { handler: on_stop as *const () as usize, mask: [0; 16], flags: 0, restorer: 0 };
    unsafe {
        sigaction(15, &action, std::ptr::null_mut());
        sigaction(2, &action, std::ptr::null_mut());
    }
    println!("AgentOS host bridge ready");
    let _ = std::io::stdout().flush();
    let mut byte = [0u8; 1];
    while !STOP.load(Ordering::SeqCst) {
        match stop_reader.read(&mut byte) {
            Ok(0) => break,
            Ok(_) => {},
            Err(error) if error.kind() == std::io::ErrorKind::Interrupted => {},
            Err(error) => { eprintln!("Shutdown wake socket failed: {error}"); break; }
        }
    }
    bridge.close();
    // Disable notification before dropping the writer; no further descriptors are opened.
    STOP_WAKE_FD.store(-1, Ordering::SeqCst);
    drop(stop_writer);
}
