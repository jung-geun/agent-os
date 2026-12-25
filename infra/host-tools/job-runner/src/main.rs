//! Wire format and files shared with apps/control/src/native-job-runner.mjs.
//! Control owns admission and leases. This process is the detached group leader and owns only
//! I/O, the fallback deadline and durable records. Never print the header or the command args.
#[allow(dead_code)]
#[path = "../../host-bridge/src/json.rs"]
mod json;
mod output;
mod unix;

use json::Json;
use output::Capture;
use std::fs::{self, File};
use std::io::{self, BufRead, BufReader, Read, Write};
use std::os::fd::{AsRawFd, FromRawFd};
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};
use std::os::unix::process::{CommandExt, ExitStatusExt};
use std::path::{Path, PathBuf};
use std::process::{self, Child, Command, ExitStatus, Stdio};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use unix::{PollFd, HUP, IN, OUT};

const CHUNK: usize = 16 * 1024;
const GRACE: Duration = Duration::from_secs(3);

struct Job {
    dir: PathBuf,
    keep: bool,
    timeout: Duration,
    mask: Vec<(String, String)>,
    remove: Option<Command>,
    command: Command,
}

fn command(value: &Json) -> Option<Command> {
    let mut cmd = Command::new(value.get("file")?.as_str()?);
    for arg in value.get("args")?.as_array()? {
        cmd.arg(arg.as_str()?);
    }
    cmd.env_clear();
    for (name, val) in value.get("env")?.as_object()? {
        cmd.env(name, val.as_str()?);
    }
    Some(cmd)
}

impl Job {
    fn parse(line: &str) -> Option<Self> {
        let header = json::parse(line.as_bytes()).ok()?;
        let mut cmd = command(&header)?;
        if let Some(cwd) = header.get("cwd").and_then(Json::as_str) {
            cmd.current_dir(cwd);
        }
        cmd.stdin(if header.get("stdin")?.as_str()? == "pipe" {
            Stdio::piped()
        } else {
            Stdio::null()
        });
        cmd.stdout(Stdio::piped()).stderr(Stdio::piped());
        let mask = header.get("mask").and_then(Json::as_array).unwrap_or_default().iter()
            .filter_map(|pair| {
                let [value, label] = pair.as_array()? else { return None };
                let value = value.as_str()?;
                (!value.is_empty()).then_some((value.to_owned(), label.as_str()?.to_owned()))
            }).collect();
        Some(Self {
            dir: PathBuf::from(header.get("dir")?.as_str()?),
            keep: header.get("keep")?.as_bool()?,
            timeout: Duration::from_millis(header.get("timeoutMs")?.as_f64()?.clamp(0., 2_147_483_647.) as u64),
            mask,
            remove: header.get("remove").and_then(command),
            command: cmd,
        })
    }

    fn mark_kept(&mut self) {
        self.keep = true;
        let result = fs::DirBuilder::new().recursive(true).mode(0o700).create(&self.dir)
            .and_then(|()| atomic(&self.dir, "pid.json", format!("{{\"pid\":{}}}", process::id()).as_bytes()));
        if let Err(error) = result {
            warn("job folder not writable", &error);
        }
    }

    fn cleanup(&mut self) -> Option<Child> {
        self.remove.take().and_then(|mut command| command
            .process_group(0).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).spawn().ok())
    }
}

fn atomic(dir: &Path, name: &str, bytes: &[u8]) -> io::Result<()> {
    let temporary = dir.join(format!(".{name}.tmp"));
    // One runner owns this folder: a file found here is what a killed one left. Removed, never followed or appended to.
    let _ = fs::remove_file(&temporary);
    let result = (|| {
        let mut file = fs::OpenOptions::new().write(true).create_new(true).mode(0o600).open(&temporary)?;
        let result = file.write_all(bytes).and_then(|()| fs::rename(&temporary, dir.join(name)));
        if result.is_err() {
            let _ = fs::remove_file(&temporary);
        }
        result
    })();
    result
}

fn warn(context: &str, error: &io::Error) {
    // fd 2 is nonblocking during a job. Failure to report cannot block recovery.
    let _ = io::stderr().write_all(format!("{context}: {error}\n").as_bytes());
}

// One pending chunk per stream. Only the stream whose reader is slow is backpressured.
struct Stream {
    source: Option<Box<dyn ReadFd>>,
    destination: File,
    linked: bool,
    bytes: [u8; CHUNK],
    from: usize,
    to: usize,
}
trait ReadFd: Read + AsRawFd {}
impl<T: Read + AsRawFd> ReadFd for T {}

impl Stream {
    fn new<T: ReadFd + 'static>(source: Option<T>, fd: i32) -> io::Result<Self> {
        if let Some(source) = &source {
            unix::nonblock(source.as_raw_fd())?;
        }
        // Keep Rust's standard library's stdout/stderr ownership untouched.
        let destination = unix::duplicate(fd)?;
        unix::nonblock(destination.as_raw_fd())?;
        Ok(Self {source: source.map(|s| Box::new(s) as Box<dyn ReadFd>), destination, linked: true,
            bytes: [0; CHUNK], from: 0, to: 0})
    }
    fn input(&self) -> i32 {
        if self.from != self.to { -1 } else { self.source.as_ref().map_or(-1, |s| s.as_raw_fd()) }
    }
    fn output(&self) -> i32 {
        if self.from == self.to { -1 } else { self.destination.as_raw_fd() }
    }
    fn read(&mut self, capture: &mut Capture) {
        if let Some(source) = &mut self.source {
            match source.read(&mut self.bytes) {
                Ok(0) => self.source = None,
                Ok(n) => self.add(n, capture),
                Err(e) if transient(&e) => (),
                Err(_) => self.source = None,
            }
        }
    }
    fn add(&mut self, size: usize, capture: &mut Capture) {
        capture.add(&self.bytes[..size]);
        if self.linked {
            self.from = 0;
            self.to = size;
            self.flush();
        }
    }
    fn flush(&mut self) {
        match self.destination.write(&self.bytes[self.from..self.to]) {
            Ok(n) => self.from += n,
            Err(e) if transient(&e) => (),
            Err(_) => self.release(),
        }
    }
    fn release(&mut self) {
        self.linked = false;
        self.from = self.to;
    }
    fn done(&self) -> bool { self.source.is_none() && self.from == self.to }
}

fn transient(error: &io::Error) -> bool {
    matches!(error.kind(), io::ErrorKind::WouldBlock | io::ErrorKind::Interrupted)
}

fn snapshot(job: &Job, capture: &mut Capture, final_write: bool) {
    if job.keep && (capture.dirty() || final_write && capture.has_output()) {
        let output = capture.snapshot(&job.mask);
        if let Err(error) = atomic(&job.dir, "output.txt", output.as_bytes()) {
            warn("job output not saved", &error);
        }
    }
}

fn millis_now() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_millis() as u64
}

fn run() -> io::Result<(Option<i32>, Option<i32>)> {
    let mut signals = unix::Signals::install()?;
    // Read exactly one header line; BufReader can contain a following `keep` already.
    let mut input = BufReader::new(unsafe { File::from_raw_fd(0) });
    let mut line = String::new();
    if input.read_line(&mut line)? == 0 {
        return Ok((Some(0), None));
    }
    let mut job = Job::parse(&line).ok_or_else(|| io::Error::other("invalid job header"))?;
    drop(line);
    unix::nonblock(0)?;
    // The runner's parent endpoint must not be inherited by the command (even though fd 0 is replaced).
    if job.keep {
        job.mark_kept();
    }
    let started = Instant::now();
    let deadline = started + job.timeout + Duration::from_secs(2);
    let (mut child, spawn_error) = match job.command.spawn() {
        Ok(child) => (Some(child), None),
        Err(error) => (None, Some(error)),
    };
    let mut out = Stream::new(child.as_mut().and_then(|c| c.stdout.take()), 1)?;
    let mut err = Stream::new(child.as_mut().and_then(|c| c.stderr.take()), 2)?;
    let mut capture = Capture::default();
    if let Some(error) = spawn_error {
        let message = format!("job command could not start: {error}\n");
        out.bytes[..message.len()].copy_from_slice(message.as_bytes());
        out.add(message.len(), &mut capture);
    }

    let mut linked = true;
    let mut request = Vec::with_capacity(4);
    let mut status: Option<ExitStatus> = None;
    let mut signalled = false;
    let mut stop = None;
    let mut timed_out = false;
    let mut cleanup: Option<Child> = None;
    let mut next_snapshot = None;
    let mut finished = None;

    loop {
        signalled |= signals.take();
        // Stdin is checked before exit, including bytes already read with the header.
        if linked {
            let mut buffer = [0; 1024];
            match input.read(&mut buffer) {
                Ok(0) => linked = false,
                Ok(n) => for &byte in &buffer[..n] {
                    if byte == b'\n' {
                        if request == b"keep" && !job.keep { job.mark_kept(); }
                        request.clear();
                    } else if request.len() <= 4 {
                        request.push(byte);
                    }
                },
                Err(e) if transient(&e) => (),
                Err(_) => linked = false,
            }
            if !linked {
                out.release();
                err.release();
            }
        }
        if status.is_none() {
            if let Some(child) = &mut child { status = child.try_wait()?; }
        }
        if let Some(process) = &mut cleanup { let _: io::Result<Option<ExitStatus>> = process.try_wait(); }

        let now = Instant::now();
        // Like Node's child 'close', not 'exit': descendants may still have output pending.
        if (status.is_some() || child.is_none()) && out.done() && err.done() {
            let (at, unix_time) = *finished.get_or_insert_with(|| (now, millis_now()));
            let signal = status.and_then(|s| s.signal());
            let code = status.and_then(|s| s.code()).or_else(|| child.is_none().then_some(127));
            let died = signal.is_some() || code.is_some_and(|c| c > 128);
            let grace = job.keep && died && stop.is_none() && !signalled;
            if !grace || now.duration_since(at) >= Duration::from_millis(200) {
                let cutoff = died && signalled && !timed_out && stop.is_none() &&
                    at.duration_since(started) < job.timeout.saturating_sub(Duration::from_secs(1));
                record(&job, &mut capture, code, signal, timed_out, unix_time, cutoff);
                return Ok((code, signal));
            }
        }
        // EOF while foreground is a cancellation. The timeout still applies after the shell
        // exits if any descendant has kept a pipe open.
        if finished.is_none() && stop.is_none() && (now >= deadline || !linked && !job.keep) {
            timed_out = now >= deadline;
            stop = Some(now + GRACE);
            cleanup = job.cleanup();
            unix::signal_group(unix::TERM);
        }
        if stop.is_some_and(|at| now >= at) {
            record(&job, &mut capture, None, Some(unix::KILL), timed_out, millis_now(), false);
            unix::signal_group(unix::KILL);
            return Ok((None, Some(unix::KILL)));
        }
        if job.keep && capture.dirty() && next_snapshot.is_none() {
            next_snapshot = Some(now + Duration::from_secs(1));
        }
        if next_snapshot.is_some_and(|at| now >= at) {
            snapshot(&job, &mut capture, false);
            next_snapshot = None;
        }
        let until = [stop.or_else(|| finished.is_none().then_some(deadline)), next_snapshot,
            finished.map(|(at, _)| at + Duration::from_millis(200))].into_iter().flatten().min();
        let timeout = until.map_or(-1, |at| {
            at.saturating_duration_since(Instant::now()).as_millis().saturating_add(1).min(i32::MAX as u128) as i32
        });
        let mut fds = [PollFd::new(if linked { 0 } else { -1 }, IN | HUP),
            PollFd::new(signals.fd(), IN), PollFd::new(out.input(), IN), PollFd::new(err.input(), IN),
            PollFd::new(out.output(), OUT), PollFd::new(err.output(), OUT)];
        // There can be more protocol lines buffered in userspace than fit in one read().
        unix::poll(&mut fds, if linked && !input.buffer().is_empty() { 0 } else { timeout })?;
        if fds[4].ready() { out.flush(); }
        if fds[5].ready() { err.flush(); }
        if fds[2].ready() { out.read(&mut capture); }
        if fds[3].ready() { err.read(&mut capture); }
    }
}

fn record(job: &Job, capture: &mut Capture, code: Option<i32>, signal: Option<i32>, timed_out: bool, at: u64, cutoff: bool) {
    if !job.keep { return; }
    snapshot(job, capture, true);
    let data = format!("{{\"code\":{},\"signal\":{},\"timedOut\":{timed_out},\"finishedAt\":{at}{}}}",
        code.map_or_else(|| "null".into(), |c| c.to_string()),
        signal.map_or_else(|| "null".into(), |s| Json::String(unix::signal_name(s).into()).stringify()),
        if cutoff { ",\"cutOff\":true" } else { "" });
    if let Err(error) = atomic(&job.dir, "exit.json", data.as_bytes()) { warn("job result not saved", &error); }
}

fn main() {
    match run() {
        Ok((code, signal)) => {
            if let Some(signal) = signal { unix::die_by(signal); }
            process::exit(code.unwrap_or(1));
        }
        Err(error) => {
            warn("job runner", &error);
            process::exit(1);
        }
    }
}
