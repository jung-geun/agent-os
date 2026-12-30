//! The bridge daemon: private unix socket, bearer credential, durable per-operation journal, fixed-argv adapters.
//!
//! Behaviour follows `apps/host-bridge/src/daemon.ts` (see `.qa/host-bridge-conformance.ts`). The browser adapter
//! (`browser.rs`) speaks CDP directly instead of Playwright and lists its deviations there; the implementation identity
//! is the SHA-256 of this executable instead of a hash of TypeScript sources.
use std::collections::HashMap;
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Write};
use std::net::{Shutdown, TcpStream};
use std::os::fd::AsRawFd;
use std::os::unix::fs::{MetadataExt, OpenOptionsExt, PermissionsExt};
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicI32, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::thread;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use crate::canonical::{constant_time_equal, payload_hash};
use crate::http::{post_json, BodyError, Connection};
use crate::json::{self, number_to_string, Json};
use crate::proc;
use crate::schema::{self, Authorization, BridgeRecord, CancelRequest, Invocation, RecordError, RecordState, ResourceConfig, SshExecInput, StatusRequest, ToolId};
use crate::sha256::sha256_hex;
use crate::ssh::{self, SshEffects, SshHost};

pub struct Options {
    pub socket_path: String,
    pub journal_dir: String,
    pub credential: String,
    pub authorize_url: String,
}

/// `AppError` equivalent.
#[derive(Clone, Debug)]
pub struct AppErr {
    pub code: String,
    pub message: String,
    pub status: u16,
}

impl AppErr {
    pub(crate) fn new(code: &str, message: impl Into<String>, status: u16) -> AppErr {
        AppErr { code: code.to_string(), message: message.into(), status }
    }
    /// A non-`AppError` failure inside an operation: TypeScript maps these to `host_operation_failed`.
    pub(crate) fn plain(message: impl Into<String>) -> AppErr {
        AppErr::new("host_operation_failed", message, 422)
    }
    /// A request-level non-`AppError`: TypeScript maps these to `invalid_input`.
    fn invalid(message: impl Into<String>) -> AppErr {
        AppErr::new("invalid_input", message, 422)
    }
}

const TIMED_OUT: &str = "Host operation timed out; effects may have occurred";

pub(crate) struct Execution {
    aborted: AtomicBool,
    reason: Mutex<Option<String>>,
    browser_socket: Mutex<Option<TcpStream>>,
    pgid: AtomicI32,
    done: (Mutex<bool>, Condvar),
}

impl Execution {
    fn new() -> Execution {
        Execution { aborted: AtomicBool::new(false), reason: Mutex::new(None), browser_socket: Mutex::new(None), pgid: AtomicI32::new(0), done: (Mutex::new(false), Condvar::new()) }
    }
    /// The first reason wins, like `AbortController.abort`.
    fn abort(&self, reason: &str) {
        let mut slot = lock(&self.reason);
        if slot.is_none() {
            *slot = Some(reason.to_string());
        }
        self.aborted.store(true, Ordering::SeqCst);
        drop(slot);
        if let Some(socket) = lock(&self.browser_socket).take() {
            let _ = socket.shutdown(Shutdown::Both);
        }
    }
    pub(crate) fn browser_abort(&self, socket: TcpStream) -> BrowserAbort<'_> {
        BrowserAbort { execution: self, pending: Some(socket) }
    }
    pub(crate) fn is_aborted(&self) -> bool {
        self.aborted.load(Ordering::SeqCst)
    }
    fn reason(&self) -> String {
        lock(&self.reason).clone().unwrap_or_default()
    }
    pub(crate) fn throw_if_aborted(&self) -> Result<(), AppErr> {
        if self.is_aborted() {
            Err(AppErr::plain(self.reason()))
        } else {
            Ok(())
        }
    }
    fn finish(&self) {
        *lock(&self.done.0) = true;
        self.done.1.notify_all();
    }
    fn wait_done(&self) {
        let mut done = lock(&self.done.0);
        while !*done {
            done = self.done.1.wait(done).unwrap_or_else(|poison| poison.into_inner());
        }
    }
}

/// One browser action owns this registration. Before Fetch.enable succeeds the
/// socket is not interrupted, so the setup/cleanup path retains its old semantics.
pub(crate) struct BrowserAbort<'a> {
    execution: &'a Execution,
    pending: Option<TcpStream>,
}

impl BrowserAbort<'_> {
    pub(crate) fn arm(&mut self) {
        let Some(socket) = self.pending.take() else { return; };
        let mut slot = lock(&self.execution.browser_socket);
        if self.execution.is_aborted() {
            let _ = socket.shutdown(Shutdown::Both);
        } else {
            *slot = Some(socket);
        }
    }
}

impl Drop for BrowserAbort<'_> {
    fn drop(&mut self) {
        lock(&self.execution.browser_socket).take();
    }
}

pub(crate) fn lock<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|poison| poison.into_inner())
}

/// Aborts the execution after `ms` unless dropped first.
struct Timer {
    cancel: Arc<(Mutex<bool>, Condvar)>,
}

impl Timer {
    fn start(execution: &Arc<Execution>, ms: u64) -> Timer {
        let cancel = Arc::new((Mutex::new(false), Condvar::new()));
        let (watch, target) = (Arc::clone(&cancel), Arc::clone(execution));
        thread::spawn(move || {
            let (flag, signal) = &*watch;
            let guard = lock(flag);
            let (guard, _) = signal.wait_timeout_while(guard, Duration::from_millis(ms), |cancelled| !*cancelled).unwrap_or_else(|poison| poison.into_inner());
            if !*guard {
                target.abort(TIMED_OUT);
            }
        });
        Timer { cancel }
    }
}

impl Drop for Timer {
    fn drop(&mut self) {
        *lock(&self.cancel.0) = true;
        self.cancel.1.notify_all();
    }
}

pub(crate) struct Shared {
    options: Options,
    authority: String,
    authorize_path: String,
    implementation_hash: String,
    records: Mutex<HashMap<String, Arc<Mutex<BridgeRecord>>>>,
    executions: Mutex<HashMap<String, Arc<Execution>>>,
    journal: Mutex<()>,
    ready: AtomicBool,
}

// poll(2) uses the same pollfd layout and POLLIN value on Linux and macOS.
#[repr(C)]
struct PollFd { fd: i32, events: i16, revents: i16 }
#[cfg(target_os = "linux")]
type Nfds = std::os::raw::c_ulong;
#[cfg(target_os = "macos")]
type Nfds = std::os::raw::c_uint;
extern "C" { fn poll(fds: *mut PollFd, nfds: Nfds, timeout: i32) -> i32; }
const POLLIN: i16 = 1;

pub struct Bridge {
    wake_acceptor: UnixStream,
    shared: Arc<Shared>,
    stopping: Arc<AtomicBool>,
    acceptor: Option<thread::JoinHandle<()>>,
}

fn now_iso() -> String {
    let elapsed = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default();
    let (seconds, millis) = (elapsed.as_secs() as i64, elapsed.subsec_millis());
    let (days, rest) = (seconds.div_euclid(86_400), seconds.rem_euclid(86_400));
    // Civil-from-days (Howard Hinnant).
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let day_of_era = z.rem_euclid(146_097);
    let year_of_era = (day_of_era - day_of_era / 1460 + day_of_era / 36_524 - day_of_era / 146_096) / 365;
    let day_of_year = day_of_era - (365 * year_of_era + year_of_era / 4 - year_of_era / 100);
    let month_index = (5 * day_of_year + 2) / 153;
    let day = day_of_year - (153 * month_index + 2) / 5 + 1;
    let month = if month_index < 10 { month_index + 3 } else { month_index - 9 };
    let year = year_of_era + era * 400 + i64::from(month <= 2);
    format!("{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}.{millis:03}Z", rest / 3600, rest % 3600 / 60, rest % 60)
}

fn random_hex(bytes: usize) -> std::io::Result<String> {
    let mut buffer = vec![0u8; bytes];
    File::open("/dev/urandom")?.read_exact(&mut buffer)?;
    Ok(buffer.iter().map(|byte| format!("{byte:02x}")).collect())
}

fn uuid_v4() -> std::io::Result<String> {
    let hex = random_hex(16)?;
    let mut bytes: Vec<u8> = (0..16).map(|index| u8::from_str_radix(&hex[index * 2..index * 2 + 2], 16).unwrap_or(0)).collect();
    bytes[6] = bytes[6] & 0x0f | 0x40;
    bytes[8] = bytes[8] & 0x3f | 0x80;
    let text: String = bytes.iter().map(|byte| format!("{byte:02x}")).collect();
    Ok(format!("{}-{}-{}-{}-{}", &text[0..8], &text[8..12], &text[12..16], &text[16..20], &text[20..32]))
}

extern "C" {
    fn getuid() -> u32;
}

fn error_response(error: &AppErr) -> Vec<u8> {
    Json::object(vec![("error", Json::object(vec![("code", error.code.as_str().into()), ("message", error.message.as_str().into()), ("retryable", Json::Bool(false))]))]).stringify().into_bytes()
}

impl Shared {
    /// Durable write: temp file, fsync, rename, directory fsync. Serialised; the snapshot is taken under the same lock so
    /// writes land in call order.
    pub(crate) fn save(&self, record: &Arc<Mutex<BridgeRecord>>) -> std::io::Result<()> {
        let _order = lock(&self.journal);
        let (operation_id, snapshot) = {
            let record = lock(record);
            (record.invocation.operation_id.clone(), record.to_json().stringify())
        };
        let destination = Path::new(&self.options.journal_dir).join(format!("{operation_id}.json"));
        let temporary = Path::new(&self.options.journal_dir).join(format!("{operation_id}.json.{}.tmp", uuid_v4()?));
        let mut file = OpenOptions::new().write(true).create_new(true).mode(0o600).open(&temporary)?;
        let written = file.write_all(snapshot.as_bytes()).and_then(|()| file.sync_all());
        drop(file);
        if let Err(error) = written {
            let _ = fs::remove_file(&temporary);
            return Err(error);
        }
        fs::rename(&temporary, &destination)?;
        File::open(&self.options.journal_dir)?.sync_all()
    }

    fn snapshot(record: &Arc<Mutex<BridgeRecord>>) -> Json {
        lock(record).to_json()
    }

    pub(crate) fn authorize(&self, invocation: &Invocation, origin: Option<&str>) -> Result<Authorization, AppErr> {
        let mut body = invocation.to_json();
        if let (Some(origin), Json::Object(members)) = (origin, &mut body) {
            members.push(("origin".to_string(), origin.into()));
        }
        let (status, payload) = post_json(&self.authority, &self.authorize_path, &self.options.credential, body.stringify().as_bytes(), Duration::from_secs(10)).map_err(AppErr::plain)?;
        let result = json::parse(&payload).map_err(AppErr::plain)?;
        if status != 200 {
            let error = result.get("error");
            let code = error.and_then(|error| error.get("code")).and_then(Json::as_str).unwrap_or("forbidden");
            let message = error.and_then(|error| error.get("message")).and_then(Json::as_str).unwrap_or("Host authorization rejected");
            return Err(AppErr::new(code, message, status));
        }
        let auth = Authorization::parse(&result).map_err(|error| AppErr::plain(error.to_string()))?;
        if auth.operation_id != invocation.operation_id || auth.input_hash != invocation.input_hash || auth.grant_revision != invocation.grant_revision || auth.implementation_hash != self.implementation_hash {
            return Err(AppErr::new("forbidden", "Authorization identity or installed implementation mismatch", 403));
        }
        Ok(auth)
    }

    fn set_quiescent(&self, record: &Arc<Mutex<BridgeRecord>>, quiescent: bool) {
        lock(record).quiescent = quiescent;
    }

    #[allow(clippy::too_many_arguments)]
    fn process_action(&self, record: &Arc<Mutex<BridgeRecord>>, auth: &Authorization, execution: &Arc<Execution>, executable: &str, args: &[String], cwd: &str, ssh_limit: Option<u64>) -> Result<(), AppErr> {
        let invocation = lock(record).invocation.clone();
        execution.throw_if_aborted()?;
        self.authorize(&invocation, None)?;
        execution.throw_if_aborted()?;
        let limit = auth.max_output_bytes.min(ssh_limit.unwrap_or(auth.max_output_bytes)) as usize;
        let env: Vec<(String, String)> = if ssh_limit.is_some() {
            ssh::ssh_environment(true, |key| std::env::var(key).ok())
        } else {
            vec![
                ("PATH".into(), "/usr/bin:/bin:/usr/sbin:/sbin".into()),
                ("HOME".into(), std::env::var("HOME").unwrap_or_else(|_| "/var/empty".into())),
                ("TMPDIR".into(), "/tmp".into()),
                ("LANG".into(), "en_US.UTF-8".into()),
            ]
        };
        let running = proc::spawn(executable, args, cwd, &env, limit).map_err(|error| AppErr::plain(format!("spawn {executable} {error}")))?;
        let pgid = running.pid;
        execution.pgid.store(pgid, Ordering::SeqCst);
        {
            let mut record = lock(record);
            record.process_group_id = Some(pgid as u64);
            record.quiescent = false;
        }
        self.save(record).map_err(|error| AppErr::plain(error.to_string()))?;
        let output = Arc::clone(&running.output);
        let (sender, receiver) = std::sync::mpsc::channel();
        thread::spawn(move || {
            let (code, _) = running.wait();
            let _ = sender.send(code);
        });
        // First of: the process closed, or an abort made us stop its group.
        let mut stopping: Option<Result<bool, String>> = None;
        let completion: Result<Option<i32>, String> = loop {
            match receiver.recv_timeout(Duration::from_millis(25)) {
                Ok(code) => break Ok(code),
                Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {
                    if execution.is_aborted() && stopping.is_none() {
                        let stopped = proc::stop_group(pgid);
                        stopping = Some(stopped.clone());
                        break match stopped {
                            Ok(true) => Ok(None),
                            Ok(false) => Err("Run-owned process group is not quiescent".to_string()),
                            Err(error) => Err(error),
                        };
                    }
                }
                Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => break Ok(None),
            }
        };
        let quiet = match stopping {
            Some(result) => result.map_err(AppErr::plain)?,
            None => proc::stop_group(pgid).map_err(AppErr::plain)?,
        };
        self.set_quiescent(record, quiet);
        let (text, truncated) = output.take();
        if !quiet {
            return Err(AppErr::new("host_operation_uncertain", "Run-owned process group could not be confirmed stopped", 409));
        }
        let code = match completion {
            Ok(code) => code,
            Err(error) => return Err(AppErr::plain(error)),
        };
        let result_json = |code: Option<i32>| Json::object(vec![("exit_code", code.map_or(Json::Null, Json::from)), ("output", text.as_str().into()), ("truncated", Json::Bool(truncated)), ("quiescent", Json::Bool(true))]);
        if ssh_limit.is_some() {
            // A remote non-zero exit is a result; only ssh's own 255 refusals are failures, and an unrecognised 255 keeps effects uncertain.
            lock(record).result = Some(result_json(code));
            if let Some(failure) = ssh::ssh_failure(code, &text) {
                if !execution.is_aborted() {
                    if failure.effects == SshEffects::Unknown {
                        lock(record).uncertain_effects = true;
                    }
                    return Err(AppErr::new(failure.code, failure.message, 422));
                }
            }
            return Ok(());
        }
        let lowered = text.to_lowercase();
        if code != Some(0) && ["not authorized", "not permitted", "-1743", "-1719", "assistive access", "automation permission"].iter().any(|needle| lowered.contains(needle)) {
            return Err(AppErr::new("host_permission_required", "macOS denied Automation/Accessibility permission. Grant access in System Settings; no bypass attempted.", 403));
        }
        lock(record).result = Some(result_json(code));
        if code != Some(0) && !execution.is_aborted() {
            return Err(AppErr::new("host_command_failed", format!("Registered host command exited with code {}", code.map_or("null".to_string(), |code| code.to_string())), 422));
        }
        Ok(())
    }

    fn execute(&self, record: &Arc<Mutex<BridgeRecord>>, execution: &Arc<Execution>) -> std::io::Result<()> {
        let outcome = self.run_operation(record, execution);
        if let Err(error) = outcome {
            let mut record = lock(record);
            record.error = Some(RecordError { code: error.code.clone(), message: error.message.clone() });
            if !record.quiescent {
                record.state = RecordState::Uncertain;
                record.uncertain_effects = true;
            } else if execution.is_aborted() {
                record.state = if execution.reason().starts_with("Host operation timed out") { RecordState::Interrupted } else { RecordState::Cancelled };
                record.uncertain_effects = true;
            } else {
                record.state = if record.uncertain_effects { RecordState::Uncertain } else { RecordState::Failed };
            }
        }
        lock(record).completed_at = Some(now_iso());
        let saved = self.save(record);
        let id = lock(record).invocation.operation_id.clone();
        lock(&self.executions).remove(&id);
        saved
    }

    fn run_operation(&self, record: &Arc<Mutex<BridgeRecord>>, execution: &Arc<Execution>) -> Result<(), AppErr> {
        let invocation = lock(record).invocation.clone();
        let auth = self.authorize(&invocation, None)?;
        let config = validate_resource(&auth.resource)?;
        schema::parse_input(invocation.tool_id, &invocation.input_json()).map_err(|error| AppErr::plain(error.to_string()))?;
        execution.throw_if_aborted()?;
        {
            let mut record = lock(record);
            record.state = RecordState::Running;
            record.started_at = Some(now_iso());
        }
        self.save(record).map_err(|error| AppErr::plain(error.to_string()))?;
        let _timer = Timer::start(execution, auth.timeout_ms);
        match &config {
            ResourceConfig::Browser { endpoint, .. } => crate::browser::action(self, record, &auth, execution, endpoint)?,
            ResourceConfig::Xcode { root, project_path, builds } => {
                let wanted = invocation.input.iter().find(|(key, _)| key == "build_config_id").and_then(|(_, value)| value.as_str());
                let build = builds.iter().find(|build| Some(build.id.as_str()) == wanted).ok_or_else(|| AppErr::invalid("Unregistered Xcode build configuration"))?;
                let project = fixed_path(root, project_path)?;
                let args = vec![
                    if project.ends_with(".xcworkspace") { "-workspace" } else { "-project" }.to_string(),
                    project.clone(),
                    "-scheme".into(),
                    build.scheme.clone(),
                    "-configuration".into(),
                    build.configuration.clone(),
                    "-destination".into(),
                    build.destination.clone(),
                    "-derivedDataPath".into(),
                    ssh::join(&[root, ".agent-os-build", &build.id]),
                    if invocation.tool_id == ToolId::XcodeTest { "test" } else { "build" }.to_string(),
                ];
                self.process_action(record, &auth, execution, "/usr/bin/xcodebuild", &args, root, None)?;
            }
            ResourceConfig::AppleScript { root, script_path, arguments, .. } => {
                let script = fixed_path(root, script_path)?;
                let mut args = vec![script];
                args.extend(workflow_args(arguments, &invocation.input)?);
                self.process_action(record, &auth, execution, "/usr/bin/osascript", &args, root, None)?;
            }
            ResourceConfig::Ssh(configuration) => {
                let input = SshExecInput::parse(&invocation.input_json()).map_err(|error| AppErr::plain(error.to_string()))?;
                if invocation.tool_id != ToolId::SshExec || input.alias != configuration.alias {
                    return Err(AppErr::new("forbidden", "SSH alias does not match the approved host record", 403));
                }
                let _deadline = Timer::start(execution, input.timeout_ms);
                let host = SshHost {
                    alias: configuration.alias.clone(),
                    user: configuration.user.clone(),
                    host: configuration.host.clone(),
                    port: configuration.port,
                    key_type: configuration.host_key.key_type.as_str().to_string(),
                    key_base64: configuration.host_key.key.clone(),
                };
                let directory = ssh::join(&[&self.options.journal_dir, "ssh"]);
                let connect_timeout = (input.timeout_ms.min(30_000) as f64 / 1000.0).ceil();
                let ran = ssh::with_pinned_known_hosts(&directory, &host, |known_hosts| {
                    let argv = ssh::ssh_exec_argv(&host, known_hosts, &input.argv, connect_timeout).map_err(|error| AppErr::new(error.code, error.message, 422))?;
                    self.process_action(record, &auth, execution, ssh::SSH_BINARY, &argv, "/", Some(input.max_output))
                });
                ran.map_err(|error| AppErr::plain(error.to_string()))??;
            }
        }
        let mut record = lock(record);
        if execution.is_aborted() {
            record.state = RecordState::Cancelled;
            record.uncertain_effects = true;
        } else {
            record.state = RecordState::Succeeded;
        }
        Ok(())
    }
}

/// `fixedPath`: both absolute, real paths equal the lexical ones, inside the root, no symlink component.
fn fixed_path(root: &str, path: &str) -> Result<String, AppErr> {
    if !root.starts_with('/') || !path.starts_with('/') {
        return Err(AppErr::invalid("Host roots and paths must be absolute"));
    }
    let real = |value: &str| fs::canonicalize(value).map(|path| path.to_string_lossy().into_owned()).map_err(|error| AppErr::plain(format!("{error}")));
    let (actual_root, actual) = (real(root)?, real(path)?);
    let under = actual == actual_root || actual_root == "/" || actual.starts_with(&format!("{actual_root}/"));
    if actual_root != ssh::resolve(&[root]) || actual != ssh::resolve(&[path]) || !under {
        return Err(AppErr::new("forbidden", "Symlink or path outside registered root", 403));
    }
    let mut cursor = ssh::resolve(&[path]);
    while cursor != actual_root {
        let metadata = fs::symlink_metadata(&cursor).map_err(|error| AppErr::plain(format!("{error}")))?;
        if metadata.file_type().is_symlink() {
            return Err(AppErr::new("forbidden", "Symlinks are not accepted in registered paths", 403));
        }
        let parent = ssh::resolve(&[&cursor, ".."]);
        if parent == cursor {
            return Err(AppErr::new("forbidden", "Path outside root", 403));
        }
        cursor = parent;
    }
    Ok(actual)
}

fn validate_resource(resource: &ResourceConfig) -> Result<ResourceConfig, AppErr> {
    match resource {
        ResourceConfig::Ssh(_) => {}
        ResourceConfig::Browser { endpoint, .. } => {
            let loopback = schema::url::parse(endpoint).is_some_and(|url| {
                ["http:", "https:"].contains(&url.protocol().as_str()) && url.username.is_empty() && url.password.is_empty() && url.search().is_empty() && url.hash().is_empty() && ["127.0.0.1", "localhost", "[::1]"].contains(&url.hostname().as_str())
            });
            if !loopback {
                return Err(AppErr::invalid("CDP endpoint must be an explicitly registered loopback HTTP endpoint"));
            }
        }
        ResourceConfig::Xcode { root, project_path, .. } => {
            let path = fixed_path(root, project_path)?;
            if !(path.ends_with(".xcodeproj") || path.ends_with(".xcworkspace")) {
                return Err(AppErr::invalid("Register an xcodeproj or xcworkspace"));
            }
        }
        ResourceConfig::AppleScript { root, script_path, script_hash, .. } => {
            let path = fixed_path(root, script_path)?;
            let regular = fs::symlink_metadata(&path).map(|metadata| metadata.is_file()).map_err(|error| AppErr::plain(format!("{error}")))?;
            let matches = regular && fs::read(&path).map(|bytes| &sha256_hex(&bytes) == script_hash).map_err(|error| AppErr::plain(format!("{error}")))?;
            if !matches {
                return Err(AppErr::new("revision_conflict", "Registered AppleScript bytes differ from scriptHash", 409));
            }
        }
    }
    Ok(resource.clone())
}

fn workflow_args(arguments: &[schema::ScriptArgument], input: &[(String, Json)]) -> Result<Vec<String>, AppErr> {
    let empty = Json::Object(Vec::new());
    let args = input.iter().find(|(key, _)| key == "args").map(|(_, value)| value).unwrap_or(&empty);
    let members = args.as_object().unwrap_or(&[]);
    if members.len() != arguments.len() || members.iter().any(|(key, _)| !arguments.iter().any(|argument| &argument.name == key)) {
        return Err(AppErr::invalid("Workflow argument names must match the fixed schema"));
    }
    arguments
        .iter()
        .map(|argument| {
            let violation = || AppErr::invalid(format!("Workflow argument violates schema: {}", argument.name));
            let value = args.get(&argument.name).ok_or_else(violation)?;
            let type_matches = matches!((argument.argument_type, value), (schema::ArgumentType::String, Json::String(_)) | (schema::ArgumentType::Number, Json::Number(_)) | (schema::ArgumentType::Boolean, Json::Bool(_)));
            let allowed = argument.allowed.as_ref().is_none_or(|allowed| allowed.contains(value));
            let too_long = matches!(value, Json::String(text) if text.encode_utf16().count() as u64 > argument.max_length.unwrap_or(10_000));
            if !type_matches || !allowed || too_long {
                return Err(violation());
            }
            Ok(match value {
                Json::String(text) => text.clone(),
                Json::Number(number) => number_to_string(*number),
                Json::Bool(flag) => flag.to_string(),
                _ => return Err(violation()),
            })
        })
        .collect()
}

impl Shared {
    fn handle(self: &Arc<Self>, connection: &mut Connection) -> Result<(u16, Vec<u8>), AppErr> {
        let head = connection.read_head().map_err(|_| AppErr::invalid("Malformed request"))?;
        let expected = format!("Bearer {}", self.options.credential);
        if !constant_time_equal(head.header("authorization").unwrap_or(""), &expected) {
            return Err(AppErr::new("unauthorized", "Private bridge credential required", 401));
        }
        if head.method == "GET" && head.path == "/health" {
            if !self.ready.load(Ordering::SeqCst) {
                return Err(AppErr::new("runtime_unavailable", "Host journal recovery is in progress", 503));
            }
            return Ok((200, b"{\"ready\":true}".to_vec()));
        }
        if head.method != "POST" {
            return Err(AppErr::new("not_found", "Unknown bridge method", 404));
        }
        let body = connection.read_body(&head, 1024 * 1024).map_err(|error| match error {
            BodyError::TooLarge => AppErr::new("invalid_input", "Host RPC request too large", 413),
            _ => AppErr::invalid("Unreadable request body"),
        })?;
        let input = json::parse(&body).map_err(AppErr::invalid)?;
        if !self.ready.load(Ordering::SeqCst) {
            return Err(AppErr::new("runtime_unavailable", "Host journal recovery is in progress", 503));
        }
        let result = match head.path.as_str() {
            "/invoke" => self.invoke(&input)?,
            "/status" => {
                let request = StatusRequest::parse(&input).map_err(|error| AppErr::invalid(error.to_string()))?;
                lock(&self.records).get(&request.operation_id).map_or(Json::Null, Shared::snapshot)
            }
            "/cancel" => self.cancel(&input)?,
            _ => return Err(AppErr::new("not_found", "Unknown bridge method", 404)),
        };
        Ok((200, result.stringify().into_bytes()))
    }

    fn invoke(self: &Arc<Self>, input: &Json) -> Result<Json, AppErr> {
        let invocation = Invocation::parse(input).map_err(|error| AppErr::invalid(error.to_string()))?;
        let identity = payload_hash(&invocation.to_json());
        if invocation.input_hash != payload_hash(&invocation.input_json()) {
            return Err(AppErr::new("forbidden", "Input hash mismatch", 403));
        }
        let (record, execution) = {
            let mut records = lock(&self.records);
            if let Some(existing) = records.get(&invocation.operation_id) {
                if lock(existing).identity != identity {
                    return Err(AppErr::new("idempotency_conflict", "Operation identity changed", 409));
                }
                return Ok(Shared::snapshot(existing));
            }
            let record = Arc::new(Mutex::new(BridgeRecord {
                invocation: invocation.clone(),
                identity,
                state: RecordState::Pending,
                process_group_id: None,
                started_at: None,
                completed_at: None,
                result: None,
                error: None,
                uncertain_effects: false,
                quiescent: true,
            }));
            let execution = Arc::new(Execution::new());
            records.insert(invocation.operation_id.clone(), Arc::clone(&record));
            lock(&self.executions).insert(invocation.operation_id.clone(), Arc::clone(&execution));
            (record, execution)
        };
        if let Err(error) = self.save(&record) {
            lock(&self.records).remove(&invocation.operation_id);
            lock(&self.executions).remove(&invocation.operation_id);
            execution.finish();
            return Err(AppErr::invalid(error.to_string()));
        }
        let response = Shared::snapshot(&record);
        let (shared, worker_record, worker_execution) = (Arc::clone(self), Arc::clone(&record), Arc::clone(&execution));
        thread::spawn(move || {
            if let Err(error) = shared.execute(&worker_record, &worker_execution) {
                let mut record = lock(&worker_record);
                record.state = RecordState::Uncertain;
                record.quiescent = false;
                record.uncertain_effects = true;
                record.error = Some(RecordError { code: "host_journal_failed".into(), message: error.to_string() });
                lock(&shared.executions).remove(&record.invocation.operation_id);
            }
            worker_execution.finish();
        });
        Ok(response)
    }

    fn cancel(&self, input: &Json) -> Result<Json, AppErr> {
        let request = CancelRequest::parse(input).map_err(|error| AppErr::invalid(error.to_string()))?;
        let Some(record) = lock(&self.records).get(&request.operation_id).cloned() else { return Ok(Json::Null) };
        {
            let record = lock(&record);
            if record.invocation.run_id != request.run_id || record.invocation.lease_epoch != request.lease_epoch {
                return Err(AppErr::new("stale_execution_epoch", "Cancel identity mismatch", 409));
            }
        }
        let execution = lock(&self.executions).get(&request.operation_id).cloned();
        if let Some(execution) = execution {
            lock(&record).state = RecordState::Cancelling;
            self.save(&record).map_err(|error| AppErr::invalid(error.to_string()))?;
            execution.abort("Run cancelled");
            execution.wait_done();
        }
        Ok(Shared::snapshot(&record))
    }

    /// Journal recovery: a record still in a running state cannot be proven finished, so it becomes `uncertain` and is never replayed.
    fn recover(&self) -> Result<(), String> {
        let mut names: Vec<String> = fs::read_dir(&self.options.journal_dir).map_err(|error| error.to_string())?.filter_map(|entry| entry.ok()).map(|entry| entry.file_name().to_string_lossy().into_owned()).collect();
        names.sort();
        for name in names {
            let stem = name.strip_suffix(".json");
            if name.len() != 41 || stem.is_none_or(|stem| !stem.bytes().all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte) || byte == b'-')) {
                continue;
            }
            let path = Path::new(&self.options.journal_dir).join(&name);
            let metadata = fs::symlink_metadata(&path).map_err(|error| error.to_string())?;
            if !metadata.is_file() || metadata.file_type().is_symlink() {
                return Err("Invalid bridge journal entry".into());
            }
            let parsed = json::parse(&fs::read(&path).map_err(|error| error.to_string())?)?;
            let mut record = BridgeRecord::parse(&parsed).map_err(|error| error.to_string())?;
            if name != format!("{}.json", record.invocation.operation_id) || record.identity != payload_hash(&record.invocation.to_json()) {
                return Err("Bridge journal identity mismatch".into());
            }
            let running = record.state.is_running();
            if running {
                record.state = RecordState::Uncertain;
                record.uncertain_effects = true;
                record.quiescent = false;
                record.error = Some(RecordError { code: "host_operation_uncertain".into(), message: "Bridge restarted during operation. Process identity/effects are unproven; not replayed.".into() });
            }
            let id = record.invocation.operation_id.clone();
            let record = Arc::new(Mutex::new(record));
            if running {
                self.save(&record).map_err(|error| error.to_string())?;
            }
            lock(&self.records).insert(id, record);
        }
        Ok(())
    }
}

fn serve(shared: &Arc<Shared>, stream: UnixStream) {
    let mut connection = Connection::new(stream);
    connection.set_timeout(Duration::from_secs(120));
    let (status, body) = match shared.handle(&mut connection) {
        Ok(reply) => reply,
        Err(error) => (error.status, error_response(&error)),
    };
    connection.respond(status, &body);
    connection.drain();
}

fn process_identity_check(path: &str) -> Result<(), String> {
    match fs::symlink_metadata(path) {
        Ok(metadata) => {
            if !metadata.file_type().is_socket_like() || metadata.uid() != unsafe { getuid() } {
                return Err("Refusing non-owned/non-socket bridge path".into());
            }
            match UnixStream::connect(path) {
                Ok(_) => Err("Host bridge is already running".into()),
                Err(error) if error.kind() == std::io::ErrorKind::ConnectionRefused => fs::remove_file(path).map_err(|error| error.to_string()),
                Err(_) => Err("Existing bridge socket status is ambiguous".into()),
            }
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error.to_string()),
    }
}

trait SocketLike {
    fn is_socket_like(&self) -> bool;
}
impl SocketLike for std::fs::FileType {
    fn is_socket_like(&self) -> bool {
        std::os::unix::fs::FileTypeExt::is_socket(self)
    }
}

impl Bridge {
    pub fn start(options: Options) -> Result<Bridge, String> {
        let url = schema::url::parse(&options.authorize_url).ok_or("Authorization callback must use local control HTTP")?;
        if !["127.0.0.1", "localhost", "[::1]"].contains(&url.hostname().as_str()) || url.protocol() != "http:" || !url.username.is_empty() || !url.password.is_empty() {
            return Err("Authorization callback must use local control HTTP".into());
        }
        if options.credential.len() < 32 {
            return Err("Host bridge credential must be at least 32 characters".into());
        }
        let port = if url.port_string().is_empty() { "80".to_string() } else { url.port_string() };
        let host = url.hostname();
        let authority = format!("{}:{port}", if host == "localhost" { "127.0.0.1" } else { host.trim_start_matches('[').trim_end_matches(']') });
        let authorize_path = {
            let mut path = url.path.clone();
            if let Some(query) = &url.query {
                path = format!("{path}?{query}");
            }
            path
        };
        fs::create_dir_all(&options.journal_dir).map_err(|error| error.to_string())?;
        fs::set_permissions(&options.journal_dir, fs::Permissions::from_mode(0o700)).map_err(|error| error.to_string())?;
        if let Some(parent) = Path::new(&options.socket_path).parent() {
            fs::create_dir_all(parent).map_err(|error| error.to_string())?;
        }
        let implementation_hash = {
            let executable = std::env::current_exe().map_err(|error| error.to_string())?;
            sha256_hex(&fs::read(executable).map_err(|error| error.to_string())?)
        };
        let (wake_acceptor, wake_reader) = UnixStream::pair().map_err(|error| error.to_string())?;
        process_identity_check(&options.socket_path)?;
        let listener = UnixListener::bind(&options.socket_path).map_err(|error| error.to_string())?;
        fs::set_permissions(&options.socket_path, fs::Permissions::from_mode(0o600)).map_err(|error| error.to_string())?;
        listener.set_nonblocking(true).map_err(|error| error.to_string())?;
        let shared = Arc::new(Shared {
            options,
            authority,
            authorize_path,
            implementation_hash,
            records: Mutex::new(HashMap::new()),
            executions: Mutex::new(HashMap::new()),
            journal: Mutex::new(()),
            ready: AtomicBool::new(false),
        });
        let stopping = Arc::new(AtomicBool::new(false));
        let (accept_shared, accept_stop) = (Arc::clone(&shared), Arc::clone(&stopping));
        let acceptor = thread::spawn(move || {
            let mut fds = [PollFd { fd: listener.as_raw_fd(), events: POLLIN, revents: 0 },
                PollFd { fd: wake_reader.as_raw_fd(), events: POLLIN, revents: 0 }];
            while !accept_stop.load(Ordering::SeqCst) {
                // A socket event or explicit shutdown wakes this thread; there is no idle timer.
                let result = unsafe { poll(fds.as_mut_ptr(), fds.len() as _, -1) };
                if result < 0 {
                    if std::io::Error::last_os_error().kind() != std::io::ErrorKind::Interrupted {
                        thread::sleep(Duration::from_millis(100));
                    }
                    continue;
                }
                if fds[1].revents != 0 || accept_stop.load(Ordering::SeqCst) { break; }
                if fds[0].revents & POLLIN == 0 {
                    // Avoid spinning on a persistent listener error.
                    thread::sleep(Duration::from_millis(100));
                    continue;
                }
                match listener.accept() {
                    Ok((stream, _)) => {
                        let _ = stream.set_nonblocking(false);
                        let connection_shared = Arc::clone(&accept_shared);
                        thread::spawn(move || serve(&connection_shared, stream));
                    }
                    Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {},
                    Err(_) => thread::sleep(Duration::from_millis(100)),
                }
            }
        });
        let bridge = Bridge { shared: Arc::clone(&shared), stopping, wake_acceptor, acceptor: Some(acceptor) };
        if let Err(error) = shared.recover() {
            bridge.abandon();
            return Err(error);
        }
        shared.ready.store(true, Ordering::SeqCst);
        Ok(bridge)
    }

    fn abandon(&self) {
        self.stopping.store(true, Ordering::SeqCst);
        let _ = self.wake_acceptor.shutdown(std::net::Shutdown::Both);
        let _ = fs::remove_file(&self.shared.options.socket_path);
    }

    /// Aborts every running operation, waits for them to settle, then removes the socket.
    pub fn close(mut self) {
        let running: Vec<Arc<Execution>> = lock(&self.shared.executions).values().cloned().collect();
        for execution in &running {
            execution.abort("Bridge shutting down");
        }
        for execution in &running {
            execution.wait_done();
        }
        self.stopping.store(true, Ordering::SeqCst);
        let _ = self.wake_acceptor.shutdown(std::net::Shutdown::Both);
        if let Some(acceptor) = self.acceptor.take() {
            let _ = acceptor.join();
        }
        let _ = fs::remove_file(&self.shared.options.socket_path);
    }
}

#[cfg(test)]
mod idle_wait_tests {
    use super::*;

    #[test]
    fn browser_socket_interrupt_before_and_after_arm() {
        for abort_first in [true, false] {
            let execution = Execution::new();
            let listener = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
            let client = TcpStream::connect(listener.local_addr().unwrap()).unwrap();
            let (mut peer, _) = listener.accept().unwrap();
            peer.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
            let mut interrupt = execution.browser_abort(client.try_clone().unwrap());
            if abort_first { execution.abort("cancelled"); }
            interrupt.arm();
            if !abort_first { execution.abort("cancelled"); }
            assert_eq!(peer.read(&mut [0u8]).unwrap(), 0);
        }
    }

    #[test]
    fn tarsus_acceptor_serves_and_stops_without_a_timer() {
        // Unix socket path limits apply to the supplied path, not its resolved length.
        // Prefer a shorter relative path while keeping all test data under the scratch directory.
        let root = std::env::var_os("AGENTOS_SCRATCH").map(std::path::PathBuf::from).unwrap_or_else(std::env::temp_dir);
        let cwd = std::env::current_dir().unwrap();
        let left: Vec<_> = cwd.components().collect();
        let right: Vec<_> = root.components().collect();
        let common = left.iter().zip(&right).take_while(|(a, b)| a == b).count();
        let mut relative = std::path::PathBuf::new();
        for _ in common..left.len() { relative.push(".."); }
        for part in &right[common..] { relative.push(part.as_os_str()); }
        let base = if relative.as_os_str().len() < root.as_os_str().len() { relative } else { root };
        let dir = base.join(format!("tarsus-b-{}-{}", std::process::id(), SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos()));
        fs::create_dir(&dir).unwrap();
        let path = dir.join("bridge.sock");
        let bridge = Bridge::start(Options { socket_path: path.to_string_lossy().into_owned(), journal_dir: dir.join("journal").to_string_lossy().into_owned(), credential: "a".repeat(64), authorize_url: "http://127.0.0.1:4310/auth".into() }).unwrap();
        for _ in 0..3 {
            let mut stream = UnixStream::connect(&path).unwrap();
            stream.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
            write!(stream, "GET /health HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer {}\r\n\r\n", "a".repeat(64)).unwrap();
            let mut reply = [0; 256];
            let n = stream.read(&mut reply).unwrap();
            assert!(String::from_utf8_lossy(&reply[..n]).contains("200"));
        }
        let (tx, rx) = std::sync::mpsc::channel();
        thread::spawn(move || { bridge.close(); tx.send(()).unwrap(); });
        rx.recv_timeout(Duration::from_secs(2)).expect("idle acceptor must wake on close");
        assert!(!path.exists());
        fs::remove_dir_all(dir).unwrap();
    }
}
