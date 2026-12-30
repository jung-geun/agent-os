//! Runs one fixed executable in its own session/process group with a minimal environment and capped,
//! merged stdout/stderr, and stops the whole group on request. Mirrors Node's `spawn(..., {detached:true})`.
use std::io::Read;
use std::os::unix::process::CommandExt;
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

const ESRCH: i32 = 3;
const SIGTERM: i32 = 15;
const SIGKILL: i32 = 9;

extern "C" {
    fn kill(pid: i32, signal: i32) -> i32;
    fn setsid() -> i32;
    #[cfg_attr(target_os = "linux", link_name = "__errno_location")]
    fn __error() -> *mut i32;
}

fn errno() -> i32 {
    unsafe { *__error() }
}

/// `kill(-pgid, 0)`: true while any process of the group exists. Errors other than ESRCH (e.g. EPERM) count as alive.
pub fn group_alive(pgid: i32) -> bool {
    unsafe { kill(-pgid, 0) == 0 || errno() != ESRCH }
}

fn signal_group(pgid: i32, signal: i32) -> Result<(), i32> {
    if unsafe { kill(-pgid, signal) } == 0 {
        Ok(())
    } else {
        Err(errno())
    }
}

/// SIGTERM, wait up to 5 s, SIGKILL, wait up to 2 s. Ok(true) only when the group is confirmed gone.
pub fn stop_group(pgid: i32) -> Result<bool, String> {
    if !group_alive(pgid) {
        return Ok(true);
    }
    match signal_group(pgid, SIGTERM) {
        Err(ESRCH) => return Ok(true),
        Err(code) => return Err(format!("signal failed (errno {code})")),
        Ok(()) => {}
    }
    wait_until_gone(pgid, Duration::from_secs(5));
    if group_alive(pgid) {
        match signal_group(pgid, SIGKILL) {
            Err(ESRCH) => return Ok(true),
            Err(code) => return Err(format!("signal failed (errno {code})")),
            Ok(()) => {}
        }
        wait_until_gone(pgid, Duration::from_secs(2));
    }
    Ok(!group_alive(pgid))
}

fn wait_until_gone(pgid: i32, limit: Duration) {
    let until = Instant::now() + limit;
    let mut interval = Duration::from_millis(50);
    while group_alive(pgid) {
        let remaining = until.saturating_duration_since(Instant::now());
        if remaining.is_zero() { break; }
        thread::sleep(interval.min(remaining));
        interval = (interval * 2).min(Duration::from_millis(250));
    }
}

/// Shared, capped output sink fed by both pipe readers.
pub struct Output {
    state: Mutex<(Vec<u8>, bool, usize)>,
    limit: usize,
}

impl Output {
    fn new(limit: usize) -> Output {
        Output { state: Mutex::new((Vec::new(), false, 0)), limit }
    }
    fn push(&self, chunk: &[u8]) {
        let mut state = self.state.lock().unwrap_or_else(|poison| poison.into_inner());
        let available = self.limit.saturating_sub(state.2);
        if chunk.len() > available {
            state.1 = true;
        }
        let take = available.min(chunk.len());
        state.0.extend_from_slice(&chunk[..take]);
        state.2 += take;
    }
    /// (lossy UTF-8 text, truncated)
    pub fn take(&self) -> (String, bool) {
        let state = self.state.lock().unwrap_or_else(|poison| poison.into_inner());
        (String::from_utf8_lossy(&state.0).into_owned(), state.1)
    }
}

pub struct Running {
    pub pid: i32,
    child: Child,
    readers: Vec<JoinHandle<()>>,
    pub output: Arc<Output>,
}

impl Running {
    /// Waits for the child and for both pipes to close (like Node's `close`), returning the exit code
    /// (`None` when killed by a signal, as Node reports it).
    pub fn wait(mut self) -> (Option<i32>, Arc<Output>) {
        let status = self.child.wait();
        for reader in self.readers.drain(..) {
            let _ = reader.join();
        }
        (status.ok().and_then(|status| status.code()), self.output)
    }
}

/// Spawns with stdin closed, a cleared environment, a new session (pgid = pid) and capped merged output.
pub fn spawn(executable: &str, args: &[String], cwd: &str, env: &[(String, String)], limit: usize) -> std::io::Result<Running> {
    let mut command = Command::new(executable);
    command.args(args).current_dir(cwd).env_clear().envs(env.iter().map(|(key, value)| (key.as_str(), value.as_str()))).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
    // SAFETY: setsid is async-signal-safe and runs between fork and exec; it only detaches the child.
    unsafe {
        command.pre_exec(|| {
            if setsid() < 0 {
                return Err(std::io::Error::last_os_error());
            }
            Ok(())
        });
    }
    let mut child = command.spawn()?;
    let output = Arc::new(Output::new(limit));
    let mut readers = Vec::new();
    if let Some(mut stdout) = child.stdout.take() {
        let sink = Arc::clone(&output);
        readers.push(thread::spawn(move || pump(&mut stdout, &sink)));
    }
    if let Some(mut stderr) = child.stderr.take() {
        let sink = Arc::clone(&output);
        readers.push(thread::spawn(move || pump(&mut stderr, &sink)));
    }
    Ok(Running { pid: child.id() as i32, child, readers, output })
}

fn pump(source: &mut impl Read, sink: &Output) {
    let mut chunk = [0u8; 16384];
    loop {
        match source.read(&mut chunk) {
            Ok(0) | Err(_) => return,
            Ok(count) => sink.push(&chunk[..count]),
        }
    }
}
