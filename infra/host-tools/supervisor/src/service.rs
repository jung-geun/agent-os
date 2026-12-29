//! The supervisor's loop (scripts/services.ts `supervise`): owns the home, keeps the host bridge and Control running, hands over and stops.
//!
//! What needs AgentOS' own libraries and happens rarely (database migration, Compose, the sandbox gateway, the orderly stop, the release
//! retention) runs as a short Node step, scripts/supervisor-step.ts of the release that is installed *now*. Nothing here is read from the
//! release this program was started from, so removing it later does not matter.
use crate::generations::{self, healthy, read_state, release_prefix, Generations};
use crate::http::{self, Request, Target};
use crate::identity::{identify, identify_fresh, Identity};
use crate::json::{self, Json};
use crate::lock::{self, Lease};
use crate::store::{exists, Store};
use crate::time::{iso, now_ms};
use crate::{proc, sys};
use std::fs::{self, File};
use std::os::unix::fs::{MetadataExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicI32, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

pub const CONTROL_ENTRY: &str = "apps/control/src/main.ts";
const SUPERVISOR_ENTRY: &str = "scripts/agent-os.ts";
const STEP_ENTRY: &str = "scripts/supervisor-step.ts";
const BRIDGE_ENTRY: &str = ".build/host-bridge/host-bridge";
const TSX: &str = "node_modules/tsx/dist/loader.mjs";
/// The pause reason of a stop by the service manager; the next start clears it (an operator `down` stays).
const SERVICE_STOP: &str = "supervisor-stop";
const START_GUARD: &str = "supervisor-rust-start.json";
const LEAVING: &str = "Supervisor no longer has startup authority";

/// Same owner check as Control's activeMaintenanceMarker. Old plain-text pauses stay durable.
fn maintenance_active(reason: &str) -> bool {
    if reason.is_empty() { return false; }
    let Ok(lease) = json::parse(reason.as_bytes()) else { return true; };
    if lease.get("kind").and_then(Json::as_str) != Some("maintenance-lease") { return true; }
    let Some(started) = lease.get("started").and_then(Json::as_str).filter(|value| !value.is_empty()) else { return true; };
    let Some(pid) = lease.get("pid").and_then(Json::as_f64).filter(|pid| pid.fract() == 0.0 && (1.0..=i32::MAX as f64).contains(pid)).map(|pid| pid as i32) else { return true; };
    if sys::gone(pid) { return false; }
    match maintenance_process(pid) {
        Ok(Some((actual, state))) => !state.starts_with('Z') && actual == started,
        Ok(None) | Err(_) => !sys::gone(pid),
    }
}
fn maintenance_process(pid: i32) -> Result<Option<(String, String)>, String> {
    let mut command = Command::new("/bin/ps");
    command.args(["-p", &pid.to_string(), "-o", "lstart=", "-o", "stat="]).env("LC_ALL", "C").env("TZ", "UTC");
    let output = proc::run(&mut command, Duration::from_secs(3)).map_err(|error| error.to_string())?;
    Ok((output.code == 0).then(|| output.stdout.trim().rsplit_once(char::is_whitespace).map(|(start, state)| (start.trim_end().into(), state.into()))).flatten())
}

#[cfg(test)]
#[test]
fn tarsus_maintenance_marker_keeps_live_owner_and_ignores_reused_pid() {
    let pid = std::process::id() as i32;
    let (start, _) = maintenance_process(pid).unwrap().unwrap();
    let marker = |started: String| Json::object(vec![
        ("kind", Json::String("maintenance-lease".into())),
        ("pid", Json::Number(f64::from(pid))),
        ("started", Json::String(started)),
        ("reason", Json::String("backup".into())),
    ]).stringify();
    assert!(maintenance_active(&marker(start)));
    assert!(!maintenance_active(&marker("earlier process".into())));
    assert!(maintenance_active("down"));
}

/// The emitted JavaScript beside a TypeScript entry (scripts/entry-command.ts compiledTwin); records always name the TypeScript path.
fn compiled(entry: &str) -> String {
    entry.strip_suffix(".ts").map_or_else(|| entry.to_string(), |stem| format!("{stem}.js"))
}
/// A command line or path names this entry, as TypeScript or as emitted JavaScript.
fn names_entry(text: &str, entry: &str) -> bool {
    text.contains(entry) || text.contains(&compiled(entry))
}
/// The release at `root` has this entry in either form.
pub fn has_entry(root: &Path, entry: &str) -> bool {
    exists(&root.join(entry)) || exists(&root.join(compiled(entry)))
}

pub struct Gateway {
    pid_file: PathBuf,
    binary: String,
    config: String,
}
/// What scripts/rust-supervisor.ts hands over: the resolved configuration, once, as the TypeScript supervisor loads it once.
pub struct Config {
    pub home: PathBuf,
    pub control_port: u16,
    pub used_ports: Vec<u16>,
    private: PathBuf,
    socket: PathBuf,
    origin_host: String,
    node: String,
    node_version: String,
    root: PathBuf,
    child_env: Vec<(String, String)>,
    standalone: bool,
    gateway: Option<Gateway>,
}
impl Config {
    pub fn parse(text: &str) -> Result<Config, String> {
        let value = json::parse(text.as_bytes())?;
        let field = |from: &Json, key: &str| from.get(key).and_then(Json::as_str).map(str::to_string).ok_or_else(|| format!("supervisor configuration: {key} missing"));
        let port = |value: &Json| value.as_f64().filter(|port| (1.0..=65535.0).contains(port)).map(|port| port as u16);
        let gateway = match value.get("gateway") {
            None | Some(Json::Null) => None,
            Some(gateway) => Some(Gateway { pid_file: field(gateway, "pidFile")?.into(), binary: field(gateway, "binary")?, config: field(gateway, "config")? }),
        };
        Ok(Config {
            home: field(&value, "home")?.into(),
            private: field(&value, "privateDir")?.into(),
            control_port: value.get("controlPort").and_then(port).ok_or("supervisor configuration: controlPort missing")?,
            used_ports: value.get("usedPorts").and_then(Json::as_array).unwrap_or_default().iter().filter_map(port).collect(),
            socket: field(&value, "hostSocket")?.into(),
            origin_host: field(&value, "originHost")?,
            node: field(&value, "node")?,
            node_version: field(&value, "nodeVersion")?,
            root: field(&value, "root")?.into(),
            child_env: value.get("childEnv").and_then(Json::as_object).unwrap_or_default().iter().filter_map(|(key, value)| Some((key.clone(), value.as_str()?.to_string()))).collect(),
            standalone: value.get("standalone").and_then(Json::as_bool).unwrap_or(false),
            gateway,
        })
    }
}

static STOP: AtomicBool = AtomicBool::new(false);
static WAKE: AtomicI32 = AtomicI32::new(-1);
extern "C" fn on_stop(_: i32) {
    STOP.store(true, Ordering::SeqCst);
    sys::notify(WAKE.load(Ordering::SeqCst));
}
extern "C" fn on_child(_: i32) {
    sys::notify(WAKE.load(Ordering::SeqCst));
}

struct LastError {
    message: String,
    at: String,
    count: u32,
    reported: i64,
}
struct Record {
    pid: i32,
    entry: String,
}
pub struct Core {
    pub config: Config,
    pub store: Store,
    wake: i32,
    lease: Mutex<Option<Arc<Lease>>>,
    last: Mutex<Option<LastError>>,
    state: Mutex<String>,
}
impl Core {
    fn new(config: Config) -> Result<Arc<Core>, String> {
        let (wake, notify) = sys::pipe().map_err(|error| error.to_string())?;
        WAKE.store(notify, Ordering::SeqCst);
        Ok(Arc::new(Core { store: Store { dir: config.private.clone() }, config, wake, lease: Mutex::default(), last: Mutex::default(), state: Mutex::default() }))
    }
    /// Asked to stop, or another supervisor took the lease over.
    pub fn stopping(&self) -> bool {
        STOP.load(Ordering::SeqCst) || self.withdrawn()
    }
    fn withdrawn(&self) -> bool {
        self.lease.lock().unwrap().as_ref().is_some_and(|lease| lease.lost.load(Ordering::SeqCst))
    }
    /// Waits, collecting children that end meanwhile; a stop signal ends the wait.
    fn nap(&self, ms: u64) {
        let until = Instant::now() + Duration::from_millis(ms);
        loop {
            let left = until.saturating_duration_since(Instant::now());
            if self.stopping() || left.is_zero() {
                return;
            }
            let mut fds = [sys::PollFd { fd: self.wake, events: sys::POLLIN, revents: 0 }];
            let _ = sys::poll(&mut fds, left.as_millis() as i32 + 1);
            if fds[0].revents != 0 {
                sys::drain(self.wake);
                proc::reap();
            }
        }
    }

    // ---- reporting (supervisorReporter) ----
    fn emit(&self, line: &str, error: bool) {
        // Standalone: stdout already is private/supervisor.log.
        if !self.config.standalone {
            use std::io::Write;
            let _ = if error { writeln!(std::io::stderr(), "{line}") } else { writeln!(std::io::stdout(), "{line}") };
        }
        let _ = self.store.append_log("supervisor", line);
    }
    pub fn info(&self, line: &str) {
        self.emit(line, false);
    }
    /// A recovery attempt: written only while nothing is failing, so a failing retry every 2 s adds no lines.
    fn attempt(&self, line: &str) {
        if self.last.lock().unwrap().is_none() {
            self.info(line);
        }
    }
    /// The same failure again is written at most once a minute, with its count; the latest is kept for supervisor-state.json.
    fn failure(&self, message: String) {
        let now = now_ms();
        let line = {
            let mut last = self.last.lock().unwrap();
            match last.as_mut().filter(|last| last.message == message) {
                Some(last) => {
                    last.at = iso(now);
                    last.count += 1;
                    if now - last.reported < 60_000 {
                        return;
                    }
                    last.reported = now;
                    format!("{message} (repeated {}×)", last.count)
                }
                None => {
                    *last = Some(LastError { message: message.clone(), at: iso(now), count: 1, reported: now });
                    message
                }
            }
        };
        self.emit(&line, true);
    }
    fn recovered(&self) {
        let previous = self.last.lock().unwrap().take();
        if let Some(previous) = previous {
            self.info(&format!("recovered after {} failed round(s); last error: {}", previous.count, previous.message));
        }
    }

    // ---- installs ----
    /// The install root services start from: <home>/current of a release install (so always the release installed now). When the root this
    /// supervisor was started from is gone, <home>/current takes its place.
    pub fn root(&self) -> PathBuf {
        let current = self.config.home.join("current");
        if !has_entry(&self.config.root, CONTROL_ENTRY) && has_entry(&current, CONTROL_ENTRY) {
            return current;
        }
        self.config.root.clone()
    }
    /// `node [flags] <root>/<entry>` as every AgentOS entry starts (install-root.ts entryNodeFlags, entry-command.ts resolveEntry): the
    /// compiled JavaScript when the release has it, else the TypeScript through its tsx loader.
    fn node(&self, root: &Path, entry: &str) -> Command {
        let mut command = Command::new(&self.config.node);
        if fs::canonicalize(root).is_ok_and(|real| real != root) {
            command.arg("--preserve-symlinks-main");
        }
        let script = root.join(compiled(entry));
        if exists(&script) && !std::env::var("AGENTOS_ENTRY").is_ok_and(|form| form == "tsx") {
            command.arg("--enable-source-maps").arg(script);
        } else {
            command.arg("--import").arg(root.join(TSX)).arg(root.join(entry));
        }
        command.current_dir(root);
        command
    }
    fn service(&self, command: &mut Command, log: File) -> Result<(), String> {
        let again = log.try_clone().map_err(|error| error.to_string())?;
        command.env_clear().envs(self.config.child_env.iter().map(|(key, value)| (key, value))).stdin(Stdio::null()).stdout(log).stderr(again);
        Ok(())
    }
    /// Control of `root` with the services' clean environment, writing to `log`.
    pub fn service_command(&self, root: &Path, log: File) -> Result<Command, String> {
        let mut command = self.node(root, CONTROL_ENTRY);
        command.arg("--agent-os-home").arg(&self.config.home);
        self.service(&mut command, log)?;
        Ok(command)
    }
    /// The release that can run a step: the installed one, or (its folder is gone) the active generation's.
    fn step_root(&self) -> Option<PathBuf> {
        let root = self.root();
        if has_entry(&root, CONTROL_ENTRY) {
            return has_entry(&root, STEP_ENTRY).then_some(root);
        }
        read_state(self).and_then(|state| state.active).map(|active| PathBuf::from(active.root)).filter(|root| has_entry(root, STEP_ENTRY))
    }
    /// Runs scripts/supervisor-step.ts; its last output line is {ok, …} or {ok:false, message}.
    fn step(&self, root: &Path, name: &str, limit: u64) -> Result<Json, String> {
        let mut command = self.node(root, STEP_ENTRY);
        command.arg(name).arg("--home").arg(&self.config.home).env_remove("AGENTOS_SUPERVISOR_CONFIG").env("AGENTOS_SUPERVISOR_PID", std::process::id().to_string());
        let output = proc::run(&mut command, Duration::from_secs(limit))?;
        let answer = output.stdout.lines().rev().find_map(|line| json::parse(line.trim().as_bytes()).ok().filter(|value| value.get("ok").is_some()));
        match answer {
            Some(answer) if answer.get("ok") == Some(&Json::Bool(true)) => Ok(answer),
            Some(answer) => Err(answer.get("message").and_then(Json::as_str).unwrap_or("Owned service recovery failed; services retained").to_string()),
            None => {
                let tail: String = output.stderr.trim().lines().rev().take(3).collect::<Vec<_>>().into_iter().rev().collect::<Vec<_>>().join(" ");
                Err(format!("supervisor step {name} failed (exit {}): {}", output.code, tail.chars().take(500).collect::<String>()))
            }
        }
    }

    // ---- process records ----
    fn release_entry(&self, entry: &str) -> bool {
        let Some(root) = entry.strip_suffix(CONTROL_ENTRY).or_else(|| entry.strip_suffix(&*compiled(CONTROL_ENTRY))).and_then(|root| root.strip_suffix('/')) else { return false };
        let (Ok(releases), Ok(real)) = (fs::canonicalize(self.config.home.join("releases")), fs::canonicalize(root)) else {
            // The release folder is gone while its Control still runs: the path itself says it was one of this home.
            return Path::new(root).starts_with(self.config.home.join("releases"));
        };
        real.starts_with(&releases) && release_prefix(&real).is_some()
    }
    /// private/<name>-process.json when that very process still runs. A record of another installation is an error.
    fn inspect(&self, name: &str) -> Result<Option<Record>, String> {
        let path = self.store.path(&format!("{name}-process.json"));
        let info = match fs::symlink_metadata(&path) {
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            info => info.map_err(|error| error.to_string())?,
        };
        if !info.is_file() || info.uid() != sys::getuid() || info.mode() & 0o077 != 0 {
            return Err("Unsafe process record".into());
        }
        let value = json::parse(&fs::read(&path).map_err(|error| error.to_string())?).map_err(|error| format!("{name}-process.json: {error}"))?;
        let text = |key: &str| value.get(key).and_then(Json::as_str).map(str::to_string).ok_or_else(|| format!("{name}-process.json: {key} missing"));
        let pid = value.get("pid").and_then(Json::as_f64).filter(|pid| *pid > 0.0 && *pid < f64::from(i32::MAX)).ok_or_else(|| format!("{name}-process.json: pid missing"))? as i32;
        let (entry, executable) = (text("entry")?, text("executable")?);
        let node = executable == self.config.node;
        let of_install = |entry_name: &str| [self.config.root.clone(), self.root()].iter().any(|root| Path::new(&entry) == root.join(entry_name));
        let own = match name {
            "host-bridge" => of_install(BRIDGE_ENTRY) && executable == entry || node && of_install("apps/host-bridge/src/main.ts"),
            "control" => node && (of_install(CONTROL_ENTRY) || self.release_entry(&entry)),
            _ => node && of_install(SUPERVISOR_ENTRY),
        };
        if Path::new(&text("home")?) != self.config.home || !own {
            return Err("Service record belongs to a different installation".into());
        }
        let recorded = Identity { started: text("started")?, command: text("command")? };
        // Another supervisor may be a launcher that just became one: never from memory.
        let actual = if name == "supervisor" && pid != std::process::id() as i32 { identify_fresh(pid)? } else { identify(pid)? };
        Ok((actual == Some(recorded)).then_some(Record { pid, entry }))
    }
    fn record(&self, name: &str, pid: i32, executable: &str, entry: &Path, check: bool) -> Result<(), String> {
        let entry = entry.to_string_lossy();
        let identity = identify(pid)?.filter(|identity| !check || identity.command.starts_with(&format!("{executable} ")) && names_entry(&identity.command, &entry) && identity.command.contains(&*self.config.home.to_string_lossy()));
        let identity = identity.ok_or_else(|| format!("{name} exited or has a different executable/state-path identity"))?;
        let text = |value: &str| Json::String(value.into());
        let mut members = vec![("started", text(&identity.started)), ("command", text(&identity.command)), ("pid", Json::Number(pid.into())), ("executable", text(executable)), ("entry", text(&entry)), ("home", text(&self.config.home.to_string_lossy()))];
        if name == "supervisor" {
            members.push(("supervision", text(if self.config.standalone { "standalone" } else { "foreground" })));
        }
        self.store.set(&format!("{name}-process.json"), &Json::object(members).stringify())
    }
    pub fn record_control(&self, pid: i32, entry: &Path) -> Result<(), String> {
        self.record("control", pid, &self.config.node, entry, true)
    }
    /// A Control of this home runs under `pid` (a recycled pid runs something else; one that cannot be identified counts as running).
    pub fn control_alive(&self, pid: Option<i32>) -> bool {
        let Some(pid) = pid.filter(|pid| *pid > 0) else { return false };
        match identify(pid) {
            Ok(identity) => identity.is_some_and(|identity| names_entry(&identity.command, CONTROL_ENTRY) && identity.command.contains(&*self.config.home.to_string_lossy())),
            Err(_) => !sys::gone(pid),
        }
    }

    // ---- services ----
    fn operator(&self, action: Option<&str>, port: u16) -> Result<Json, String> {
        let token = self.store.get("maintenance-token")?.ok_or("Operator authentication is not initialized")?;
        let body = action.map(|action| Json::object(vec![("action", Json::String(action.into()))]).stringify());
        let path = if action.is_some() { "/api/operator/maintenance" } else { "/api/operator/status" };
        let (status, answer) = http::send(&Request { target: Target::Tcp(port), path, host: Some(&self.config.origin_host), bearer: Some(token.trim()), body: body.as_deref(), timeout: Duration::from_secs(30) }).map_err(|error| error.to_string())?;
        if !(200..300).contains(&status) {
            return Err(format!("Local operator endpoint returned {status}"));
        }
        json::parse(&answer).ok().filter(|state| state.get("accepting").and_then(Json::as_bool).is_some() && state.get("active_runs").and_then(Json::as_array).is_some()).ok_or_else(|| "Invalid operator status".into())
    }
    fn quiesce(&self) -> Result<Json, String> {
        self.operator(Some("quiesce"), self.config.control_port)
    }
    fn paused(&self) -> Result<bool, String> {
        Ok(self.store.get("operator-paused")?.is_some_and(|reason| maintenance_active(&reason)))
    }
    fn still_owner(&self) -> Result<(), String> {
        if self.stopping() || self.paused()? {
            return Err(LEAVING.into());
        }
        Ok(())
    }
    fn await_control(&self) -> Result<(), String> {
        let until = now_ms() + 120_000;
        let port = self.config.control_port;
        let accepting = |state: &Json| state.get("accepting") == Some(&Json::Bool(true));
        let state = loop {
            if now_ms() >= until {
                return Err("Authenticated control status timed out; inspect private/control.log".into());
            }
            if self.inspect("control")?.is_none() {
                return Err("Control exited; inspect private/control.log".into());
            }
            match self.operator(None, port) {
                Ok(state) => break state,
                Err(_) if self.stopping() => return Err(LEAVING.into()),
                Err(_) => std::thread::sleep(Duration::from_millis(500)),
            }
        };
        if !accepting(&state) {
            if self.paused()? {
                return Err("Operator maintenance is active; admission was not resumed".into());
            }
            self.operator(Some("resume"), port)?;
        }
        while now_ms() < until {
            if self.inspect("control")?.is_none() {
                return Err("Control exited during reconciliation; inspect private/control.log".into());
            }
            if healthy(port) && self.operator(None, port).is_ok_and(|state| accepting(&state)) {
                return Ok(());
            }
            if self.stopping() {
                return Err(LEAVING.into());
            }
            std::thread::sleep(Duration::from_millis(500));
        }
        Err("Control reconciliation/readiness timed out; inspect private/control.log".into())
    }
    fn await_bridge(&self) -> Result<(), String> {
        let until = now_ms() + 30_000;
        while now_ms() < until {
            if self.inspect("host-bridge")?.is_none() {
                return Err("Host bridge exited; inspect private/host-bridge.log".into());
            }
            if let Some(token) = self.store.get("bridge-token")? {
                let request = Request { target: Target::Unix(&self.config.socket), path: "/health", host: None, bearer: Some(token.trim()), body: None, timeout: Duration::from_secs(3) };
                if http::send(&request).is_ok_and(|(status, _)| status == 200) {
                    return Ok(());
                }
            }
            std::thread::sleep(Duration::from_millis(100));
        }
        Err("Host bridge recovery/readiness timed out".into())
    }
    fn start_bridge(&self) -> Result<(), String> {
        if self.inspect("host-bridge")?.is_some() {
            return Ok(());
        }
        let root = self.root();
        let binary = root.join(BRIDGE_ENTRY);
        let sound = fs::symlink_metadata(&binary).is_ok_and(|info| info.is_file() && info.uid() == sys::getuid() && info.permissions().mode() & 0o022 == 0 && info.permissions().mode() & 0o100 != 0);
        if !sound {
            let hint = if cfg!(target_os = "linux") {
                "Install Rust 1.78+ (rustup: https://rustup.rs; Ubuntu: sudo apt-get install cargo-1.85; Fedora: sudo dnf install cargo) and run scripts/install-linux.sh again, or pnpm host-bridge:build"
            } else {
                "Build it on a developer machine (pnpm host-bridge:build) and ship it with the release"
            };
            return Err(format!("Host bridge executable is missing or not owner-only ({}); Control is started only after it, so AgentOS cannot start. {hint}", binary.display()));
        }
        let mut command = Command::new(&binary);
        command.arg("--agent-os-home").arg(&self.config.home).current_dir(&root);
        self.service(&mut command, self.store.log("host-bridge")?)?;
        let pid = proc::detach(&mut command)?;
        self.record("host-bridge", pid, &binary.to_string_lossy(), &binary, true)
    }
    /// The classic way (no generations): one Control that listens on controlPort itself.
    fn start_control(&self) -> Result<(), String> {
        if self.inspect("control")?.is_some() {
            return Ok(());
        }
        let port = self.config.control_port;
        std::net::TcpListener::bind(("127.0.0.1", port)).map_err(|_| format!("Port {port} is occupied; its owner was not stopped"))?;
        let root = self.root();
        let pid = proc::detach(&mut self.service_command(&root, self.store.log("control")?)?)?;
        self.record("control", pid, &self.config.node, &root.join(CONTROL_ENTRY), true)
    }
    /// macOS: the sandbox gateway is part of the services, and one that stopped starts them again. Without Docker there is none to start.
    fn gateway_stopped(&self) -> Result<bool, String> {
        let Some(gateway) = &self.config.gateway else { return Ok(false) };
        if !on_path("docker") {
            return Ok(false);
        }
        let Ok(text) = fs::read(&gateway.pid_file) else { return Ok(true) };
        let value = json::parse(&text)?;
        let text = |key: &str| value.get(key).and_then(Json::as_str).unwrap_or_default().to_string();
        let identity = identify(value.get("pid").and_then(Json::as_f64).unwrap_or(0.0) as i32)?;
        Ok(!identity.is_some_and(|identity| identity.started == text("started") && text("binary") == gateway.binary && text("config") == gateway.config && identity.command.starts_with(&format!("{} --config {} ", gateway.binary, gateway.config))))
    }
    fn write_state(&self, started: &str, paused: bool, generations: bool) -> Result<(), String> {
        let text = |value: &str| Json::String(value.into());
        let mut members = vec![("pid", Json::Number(std::process::id().into())), ("started", text(started)), ("paused", Json::Bool(paused))];
        if generations {
            members.push(("generations", Json::Number(1.0)));
        }
        members.push(("implementation", text("rust")));
        if let Some(last) = &*self.last.lock().unwrap() {
            members.push(("lastError", Json::object(vec![("message", text(&last.message)), ("at", text(&last.at)), ("count", Json::Number(last.count.into()))])));
        }
        let next = Json::object(members).stringify();
        // Written only when it says something new: an idle supervisor writes nothing to disk.
        let mut written = self.state.lock().unwrap();
        if *written != next || !exists(&self.store.path("supervisor-state.json")) {
            self.store.set("supervisor-state.json", &next)?;
            *written = next;
        }
        Ok(())
    }
}
fn on_path(program: &str) -> bool {
    std::env::var_os("PATH").is_some_and(|path| std::env::split_paths(&path).any(|dir| fs::metadata(dir.join(program)).is_ok_and(|info| info.is_file() && info.permissions().mode() & 0o111 != 0)))
}
/// Nothing runs and the last retired-media check is settled (services.ts ownedWorkQuiescent).
fn work_quiescent(state: &Json) -> bool {
    state.get("active_runs").and_then(Json::as_array).is_some_and(<[Json]>::is_empty) && state.get("retiredMedia").and_then(|media| media.get("state")).and_then(Json::as_str) == Some("settled")
}

enum End {
    Stopped,
    /// The installed release is older than this supervisor and has no steps: its own TypeScript supervisor takes over in this process.
    Legacy(PathBuf),
}
struct Supervisor {
    core: Arc<Core>,
    generations: Option<Arc<Generations>>,
    initialized: bool,
    retention: Retention,
}
#[derive(Default)]
struct Retention {
    done: Option<String>,
    tried: Option<String>,
    next: i64,
    wait: i64,
}
impl Supervisor {
    fn bring_up(&mut self) -> Result<Option<End>, String> {
        let core = self.core.clone();
        if self.initialized && core.inspect("control")?.is_some() {
            core.quiesce()?;
        }
        if core.stopping() {
            return Ok(None);
        }
        let Some(step_root) = core.step_root() else {
            return if has_entry(&core.root(), SUPERVISOR_ENTRY) { Ok(Some(End::Legacy(core.root()))) } else { Err(format!("No AgentOS release at {}; nothing was started", core.root().display())) };
        };
        let mode = generations::mode(&core);
        // Switched off and no generation runs any more (after down): the router gives the port back.
        if !mode.on && self.generations.is_some() && core.inspect("control").is_ok_and(|control| control.is_none()) {
            if let Some(generations) = self.generations.take() {
                generations.close();
            }
            core.info(&format!("zero-downtime generation mode: off ({})", mode.reason));
        }
        let mut wanted = None;
        if self.generations.is_none() {
            // A Control started the classic way still listens on controlPort: it keeps running until the next down/up.
            let classic = mode.on && read_state(&core).and_then(|state| state.active).is_none() && core.inspect("control").is_ok_and(|control| control.is_some());
            if classic && !self.initialized {
                core.info("generation mode deferred: a Control started without generations is running");
            }
            core.info(&format!("zero-downtime generation mode: {} ({})", if mode.on && !classic { "on" } else { "off" }, mode.reason));
            wanted = (mode.on && !classic).then_some(mode);
        }
        let prepared = core.step(&step_root, "prepare", 900)?;
        if let Some(note) = prepared.get("note").and_then(Json::as_str) {
            core.info(note);
        }
        core.still_owner()?;
        core.start_bridge()?;
        core.await_bridge()?;
        core.still_owner()?;
        if let Some(mode) = wanted {
            self.generations = Some(Arc::new(Generations::start(&core, mode)?));
        }
        match &self.generations {
            Some(generations) => generations.ensure()?,
            None => core.start_control()?,
        }
        core.still_owner()?;
        core.await_control()?;
        if !self.initialized {
            let behind = self.generations.as_ref().and_then(|generations| generations.active()).map_or(String::new(), |active| format!(" (router → generation {})", active.id));
            core.info(&format!("services ready: Control on 127.0.0.1:{}{behind}", core.config.control_port));
            let _ = core.store.remove(START_GUARD);
        }
        self.initialized = true;
        Ok(None)
    }
    fn keep_up(&self, woke: bool) -> Result<(), String> {
        let core = &self.core;
        if woke && core.inspect("control")?.is_some() {
            core.quiesce()?;
            if core.stopping() {
                return Ok(());
            }
            core.await_control()?;
        }
        let resting = || Ok::<bool, String>(core.stopping() || core.paused()?);
        if let Some(generations) = self.generations.as_ref().filter(|_| !core.stopping()) {
            if !core.paused()? {
                let before = generations.active().map(|active| active.id);
                generations.tick()?;
                if generations.active().map(|active| active.id) != before {
                    core.await_control()?;
                }
            }
        }
        for name in ["host-bridge", "control"] {
            if resting()? {
                break;
            }
            if name == "control" && self.generations.is_some() || core.inspect(name)?.is_some() {
                continue;
            }
            if name == "host-bridge" && core.inspect("control")?.is_some() {
                core.quiesce()?;
            }
            if resting()? {
                break;
            }
            core.attempt(&format!("restarting {name}"));
            if name == "host-bridge" {
                core.start_bridge()?;
                core.await_bridge()?;
            } else {
                core.start_control()?;
            }
            if resting()? {
                break;
            }
            if core.inspect("control")?.is_some() {
                core.await_control()?;
            }
        }
        Ok(())
    }
    /// A cold start can validate an offline switch, and a changed set of draining generations retries deferred pruning.
    fn retain_releases(&mut self) -> Result<(), String> {
        let core = &self.core;
        let Ok(root) = fs::canonicalize(core.config.home.join("current")) else { return Ok(()) };
        let state = read_state(core).unwrap_or_default();
        let key = format!("{}|{:?}|{:?}", root.display(), state.active.map(|active| active.id), state.draining.iter().map(|item| &item.process.id).collect::<Vec<_>>());
        if self.retention.done.as_ref() == Some(&key) {
            return Ok(());
        }
        if self.retention.tried.as_ref() != Some(&key) {
            self.retention = Retention { tried: Some(key.clone()), ..Retention::default() };
        }
        let entry = core.inspect("control")?.and_then(|record| fs::canonicalize(record.entry).ok());
        if now_ms() < self.retention.next || entry != Some(root.join(CONTROL_ENTRY)) {
            return Ok(());
        }
        core.await_control()?;
        // An older release has no step; its own CLI prunes. A refusal (an update owns the lock) is retried ever more rarely: each try is
        // a Node process.
        let settled = match core.step_root() {
            Some(step_root) => core.step(&step_root, "reconcile", 600).is_ok_and(|answer| answer.get("done") == Some(&Json::Bool(true))),
            None => true,
        };
        if settled {
            self.retention.done = Some(key);
        } else {
            self.retention.wait = (self.retention.wait * 2).clamp(15_000, 600_000);
            self.retention.next = now_ms() + self.retention.wait;
        }
        Ok(())
    }
    fn run(&mut self, started: &str) -> Result<End, String> {
        let core = self.core.clone();
        let mut last = now_ms();
        while !core.stopping() {
            let round = (|| -> Result<Option<End>, String> {
                let own = core.store.get("supervisor-process.json")?.and_then(|raw| json::parse(raw.as_bytes()).ok());
                let mine = own.is_some_and(|record| record.get("pid").and_then(Json::as_f64) == Some(f64::from(std::process::id())) && record.get("started").and_then(Json::as_str) == Some(started));
                if !mine {
                    if let Some(lease) = &*core.lease.lock().unwrap() {
                        lease.lost.store(true, Ordering::SeqCst);
                    }
                    return Ok(None);
                }
                let paused = core.paused()?;
                core.write_state(started, paused, self.generations.is_some())?;
                if paused {
                    // Taken down completely: the next `up` starts from the release and the settings of that moment.
                    if self.initialized && core.inspect("control").is_ok_and(|control| control.is_none()) {
                        self.initialized = false;
                    }
                    last = now_ms();
                    return Ok(None);
                }
                let now = now_ms();
                let woke = now - last > 15_000;
                last = now;
                if !self.initialized || core.gateway_stopped()? {
                    if let Some(end) = self.bring_up()? {
                        return Ok(Some(end));
                    }
                } else {
                    self.keep_up(woke)?;
                }
                if !core.stopping() {
                    self.retain_releases()?;
                }
                core.recovered();
                Ok(None)
            })();
            match round {
                Ok(Some(end)) => return Ok(end),
                Ok(None) => {}
                Err(error) if core.stopping() && error == LEAVING => {}
                Err(error) => core.failure(error),
            }
            core.nap(2_000);
        }
        // A switch in progress gives up (or, already promoted, ends its watch) before the services are stopped.
        let until = Instant::now() + Duration::from_secs(30);
        while self.generations.as_ref().is_some_and(|generations| generations.switching()) && Instant::now() < until {
            std::thread::sleep(Duration::from_millis(100));
        }
        if !core.withdrawn() && !core.paused()? && core.store.get("supervisor-handoff")? != Some(std::process::id().to_string()) && core.inspect("control")?.is_some() {
            if work_quiescent(&core.quiesce()?) {
                match core.step_root() {
                    Some(root) => core.step(&root, "settle", 600).map(|_| ())?,
                    None => self.stop_services()?,
                }
            } else {
                core.emit("Admission paused; active or unknown work retained. Explicit down --stop-active is required.", true);
            }
        }
        Ok(End::Stopped)
    }
    /// The orderly stop without a step (an older release is installed): every Control of this home, then the bridge.
    fn stop_services(&self) -> Result<(), String> {
        let core = &self.core;
        core.store.set("operator-paused", SERVICE_STOP)?;
        let state = read_state(core).unwrap_or_default();
        let mut pids: Vec<i32> = state.draining.iter().filter_map(|item| item.process.pid).filter(|pid| core.control_alive(Some(*pid))).collect();
        pids.extend(core.inspect("control")?.map(|record| record.pid));
        pids.extend(core.inspect("host-bridge")?.map(|record| record.pid));
        for pid in pids {
            let _ = sys::kill(pid, sys::SIGTERM);
            let until = now_ms() + 80_000;
            while identify(pid)?.is_some() {
                if now_ms() > until {
                    return Err(format!("process {pid} did not stop; no forced termination performed"));
                }
                std::thread::sleep(Duration::from_millis(100));
            }
        }
        for name in ["control-process.json", "host-bridge-process.json"] {
            core.store.remove(name)?;
        }
        if read_state(core).is_some() {
            let state = crate::switcher::State { active: None, draining: Vec::new(), updated_at: iso(now_ms()) };
            core.store.set("generations.json", &state.to_json().stringify())?;
        }
        Ok(())
    }
}

fn own(core: &Arc<Core>) -> Result<End, String> {
    if core.inspect("supervisor")?.is_some() {
        return Err("A live supervisor already owns this installation".into());
    }
    let until = now_ms() + 45_000;
    let lease = loop {
        if core.inspect("supervisor")?.is_some() {
            return Err("A live supervisor owns this installation; stale heartbeat takeover refused".into());
        }
        if let Some(lease) = lock::acquire(&core.store.path("supervisor.lock"))? {
            break lease;
        }
        if now_ms() >= until || core.stopping() {
            return Err("Dead supervisor lease has not become recoverable; no live owner was replaced".into());
        }
        core.nap(500);
    };
    *core.lease.lock().unwrap() = Some(lease.clone());
    let pid = std::process::id() as i32;
    let mut supervisor = Supervisor { core: core.clone(), generations: None, initialized: false, retention: Retention::default() };
    let mut started = String::new();
    let result = (|| {
        if core.inspect("supervisor")?.is_some() {
            return Err("A live supervisor acquired ownership first".into());
        }
        core.record("supervisor", pid, &core.config.node, &core.config.root.join(SUPERVISOR_ENTRY), false)?;
        started = identify(pid)?.map(|identity| identity.started).ok_or("supervisor identity")?;
        // Started again by the service manager after it stopped us (reboot, logout, systemctl stop): resume.
        if core.store.get("operator-paused")?.as_deref() == Some(SERVICE_STOP) {
            core.store.remove("operator-paused")?;
        }
        supervisor.run(&started)
    })();
    if let Some(generations) = &supervisor.generations {
        generations.close();
    }
    if !core.withdrawn() {
        lease.release();
        if core.inspect("supervisor").ok().flatten().is_some_and(|record| record.pid == pid) {
            core.store.remove("supervisor-process.json")?;
            core.store.remove("supervisor-state.json")?;
        }
        if core.store.get("supervisor-handoff")?.as_deref() == Some(&*pid.to_string()) {
            core.store.remove("supervisor-handoff")?;
        }
    }
    result
}

/// `supervisor up --foreground --home <home>` with AGENTOS_SUPERVISOR_CONFIG (scripts/rust-supervisor.ts). Returns the exit code.
pub fn supervise(config: Config) -> i32 {
    sys::raise_descriptor_limit();
    let core = match Core::new(config) {
        Ok(core) => core,
        Err(error) => {
            eprintln!("{error}");
            return 1;
        }
    };
    sys::on_signal(sys::SIGTERM, on_stop);
    sys::on_signal(sys::SIGINT, on_stop);
    sys::on_signal(sys::SIGCHLD, on_child);
    // Not the release folder: a later update may remove it.
    let _ = std::env::set_current_dir(&core.config.home);
    let pid = std::process::id();
    let mode = if core.config.standalone { "standalone" } else { "foreground/service manager" };
    core.info(&format!("supervisor starting: pid {pid}, {mode}, rust (node {} for services), home {}", core.config.node_version, core.config.home.display()));
    match own(&core) {
        Ok(End::Stopped) => {
            let _ = core.store.remove(START_GUARD);
            core.info(&format!("supervisor stopped: pid {pid}"));
            0
        }
        Ok(End::Legacy(root)) => {
            use std::os::unix::process::CommandExt;
            core.info(&format!("the installed release at {} has no Rust supervisor steps; its TypeScript supervisor continues in this process", root.display()));
            let mut command = core.node(&root, SUPERVISOR_ENTRY);
            command.args(["up", "--foreground", "--home"]).arg(&core.config.home).env_remove("AGENTOS_SUPERVISOR_CONFIG").env("AGENTOS_SUPERVISOR", "node");
            let error = command.exec();
            core.info(&format!("supervisor exited with an error: {error}"));
            1
        }
        Err(error) => {
            core.info(&format!("supervisor exited with an error: {error}"));
            eprintln!("{error}");
            1
        }
    }
}
