//! Who a pid is: the start time and command line the process records keep (scripts/services.ts `processIdentity`), so a recycled pid is
//! never taken for a service. The strings come from `ps`, exactly as the TypeScript side reads them; a process that was identified once
//! is then recognised by its kernel start time alone, so the two-second round starts no `ps`.
use crate::{proc, sys};
use std::collections::HashMap;
use std::process::Command;
use std::sync::Mutex;
use std::time::Duration;

#[derive(Clone, Debug, PartialEq)]
pub struct Identity {
    pub started: String,
    pub command: String,
}

/// Field 22 of /proc/<pid>/stat: clock ticks since boot, which never move for a living process (wall-clock start times do).
#[cfg(target_os = "linux")]
fn kernel_start(pid: i32) -> Option<String> {
    let stat = std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
    let fields: Vec<&str> = stat.get(stat.rfind(')')? + 2..)?.split_whitespace().collect();
    if fields.first() == Some(&"Z") {
        return None;
    }
    fields.get(19).filter(|ticks| ticks.bytes().all(|byte| byte.is_ascii_digit())).map(|ticks| format!("boot+{ticks}"))
}
/// proc_pidinfo(PROC_PIDTBSDINFO): struct proc_bsdinfo is 136 bytes, pbi_status at 4, pbi_start_tvsec/tvusec at 120/128.
#[cfg(target_os = "macos")]
fn kernel_start(pid: i32) -> Option<String> {
    extern "C" {
        fn proc_pidinfo(pid: i32, flavor: i32, argument: u64, buffer: *mut std::ffi::c_void, size: i32) -> i32;
    }
    const SIZE: usize = 136;
    const ZOMBIE: u32 = 5;
    #[repr(align(8))]
    struct Buffer([u8; SIZE]);
    let mut info = Buffer([0; SIZE]);
    if unsafe { proc_pidinfo(pid, 3, 0, info.0.as_mut_ptr().cast(), SIZE as i32) } != SIZE as i32 {
        return None;
    }
    let long = |at: usize| u64::from_ne_bytes(info.0[at..at + 8].try_into().unwrap());
    if u32::from_ne_bytes(info.0[4..8].try_into().unwrap()) == ZOMBIE {
        return None;
    }
    Some(format!("{}.{:06}", long(120), long(128)))
}

static KNOWN: Mutex<Option<HashMap<i32, (String, Identity)>>> = Mutex::new(None);

/// Ok(None): no such process. An error: it exists but could not be identified (never treated as gone).
pub fn identify(pid: i32) -> Result<Option<Identity>, String> {
    proc::reap();
    let start = kernel_start(pid);
    if let Some(start) = &start {
        if let Some((known, identity)) = KNOWN.lock().unwrap().as_ref().and_then(|known| known.get(&pid)) {
            if known == start {
                return Ok(Some(identity.clone()));
            }
        }
    }
    let identity = identify_fresh(pid)?;
    let mut known = KNOWN.lock().unwrap();
    let known = known.get_or_insert_with(HashMap::new);
    match (&identity, start) {
        // Read again: the pid must not have changed hands while `ps` ran.
        (Some(identity), Some(start)) if kernel_start(pid).as_ref() == Some(&start) => {
            known.insert(pid, (start, identity.clone()));
        }
        _ => {
            known.remove(&pid);
        }
    }
    Ok(identity)
}
/// Without what was seen before: for a process that may have replaced itself (the launcher that becomes this supervisor).
pub fn identify_fresh(pid: i32) -> Result<Option<Identity>, String> {
    let field = |name: &str| {
        let mut command = Command::new("/bin/ps");
        command.args(["-p", &pid.to_string(), "-o", name]).env("LANG", "C").env("LC_ALL", "C");
        proc::run(&mut command, Duration::from_secs(30)).ok().filter(|output| output.code == 0).map(|output| output.stdout.trim().to_string())
    };
    #[cfg(target_os = "linux")]
    let started = kernel_start(pid);
    #[cfg(not(target_os = "linux"))]
    let started = field("lstart=");
    if let (Some(started), Some(command)) = (started, field("command=")) {
        return Ok(Some(Identity { started, command }));
    }
    #[cfg(target_os = "linux")]
    if std::fs::read_to_string(format!("/proc/{pid}/stat")).is_ok_and(|stat| stat.contains(") Z ")) {
        return Ok(None);
    }
    if sys::gone(pid) {
        return Ok(None);
    }
    Err("A live process could not be identified; ownership takeover refused".into())
}
