//! Child processes. The supervisor is the parent of Control and the bridge (and, after `exec`, of what its Node launcher left), so every
//! exit is collected here in one place; std's own `wait` is never used beside it.
use crate::sys;
use std::collections::HashMap;
use std::io::Read;
use std::os::fd::AsRawFd;
use std::os::unix::process::CommandExt;
use std::process::{Command, Stdio};
use std::sync::Mutex;
use std::time::{Duration, Instant};

/// Held while a child starts (std waits for one whose exec failed) and while exits are collected. Value: exits somebody waits for.
static CHILDREN: Mutex<Option<HashMap<i32, Option<i32>>>> = Mutex::new(None);

pub fn reap() {
    let mut children = CHILDREN.lock().unwrap();
    while let Some((pid, code)) = sys::wait_any() {
        if let Some(waiting) = children.as_mut().and_then(|children| children.get_mut(&pid)) {
            *waiting = Some(code);
        }
    }
}
/// Starts a service in its own session; it outlives the supervisor. Its exit is collected by `reap`.
pub fn detach(command: &mut Command) -> Result<i32, String> {
    extern "C" {
        fn setsid() -> i32;
    }
    unsafe {
        command.pre_exec(|| {
            setsid();
            Ok(())
        });
    }
    let _guard = CHILDREN.lock().unwrap();
    command.spawn().map(|child| child.id() as i32).map_err(|error| format!("{}: {error}", command.get_program().to_string_lossy()))
}
pub struct Output {
    pub code: i32,
    pub stdout: String,
    pub stderr: String,
}
/// Runs a program to its end (SIGTERM after `timeout`, SIGKILL a second later) and returns its output.
pub fn run(command: &mut Command, timeout: Duration) -> Result<Output, String> {
    const LIMIT: usize = 1024 * 1024;
    command.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
    let mut child = {
        let mut children = CHILDREN.lock().unwrap();
        let child = command.spawn().map_err(|error| format!("{}: {error}", command.get_program().to_string_lossy()))?;
        children.get_or_insert_with(HashMap::new).insert(child.id() as i32, None);
        child
    };
    let pid = child.id() as i32;
    let mut pipes: [(Option<Box<dyn Read>>, i32, Vec<u8>); 2] = {
        let (out, err) = (child.stdout.take().unwrap(), child.stderr.take().unwrap());
        let fds = [out.as_raw_fd(), err.as_raw_fd()];
        fds.iter().for_each(|fd| sys::prepare_fd(*fd));
        [(Some(Box::new(out)), fds[0], Vec::new()), (Some(Box::new(err)), fds[1], Vec::new())]
    };
    let started = Instant::now();
    let mut termed = false;
    let code = loop {
        let mut fds: Vec<_> = pipes.iter().map(|(pipe, fd, _)| sys::PollFd { fd: if pipe.is_some() { *fd } else { -1 }, events: sys::POLLIN, revents: 0 }).collect();
        // Both pipes closed: only the exit is left, which follows at once.
        let _ = sys::poll(&mut fds, if pipes.iter().all(|(pipe, ..)| pipe.is_none()) { 5 } else { 50 });
        reap();
        let exited = CHILDREN.lock().unwrap().as_ref().and_then(|children| children.get(&pid).copied().flatten());
        for (pipe, _, data) in &mut pipes {
            let mut buffer = [0u8; 8192];
            while let Some(reader) = pipe {
                match reader.read(&mut buffer) {
                    Ok(0) => *pipe = None,
                    Ok(count) if data.len() < LIMIT => data.extend_from_slice(&buffer[..count]),
                    Ok(_) => {}
                    Err(error) if error.kind() == std::io::ErrorKind::Interrupted => {}
                    Err(_) => break,
                }
            }
        }
        if let Some(code) = exited {
            break code;
        }
        if started.elapsed() > timeout {
            let _ = sys::kill(pid, if termed && started.elapsed() > timeout + Duration::from_secs(1) { sys::SIGKILL } else { sys::SIGTERM });
            termed = true;
        }
    };
    if let Some(children) = CHILDREN.lock().unwrap().as_mut() {
        children.remove(&pid);
    }
    let [(_, _, stdout), (_, _, stderr)] = pipes;
    let text = |data: Vec<u8>| String::from_utf8_lossy(&data).into_owned();
    Ok(Output { code, stdout: text(stdout), stderr: text(stderr) })
}
