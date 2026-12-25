//! Generation mode (scripts/generation-supervisor.ts): the supervisor owns 127.0.0.1:<controlPort> with the router and runs Control as
//! generations on controlPort+1…+16. private/generations.json lets a restarted supervisor adopt them; `agentos update` asks for a switch
//! with private/generation-request.json and reads private/generation-result.json.
use crate::http::{self, Failure, Request, Target};
use crate::json::{self, Json};
use crate::router::Router;
use crate::service::{has_entry, Core, CONTROL_ENTRY};
use crate::store::exists;
use crate::switcher::{count, new_generation_id, Deps, Limits, Process, Spawn, State, Switched, Switcher};
use crate::time::{iso, now_ms, parse_iso};
use crate::{proc, sys};
use std::collections::HashSet;
use std::fs;
use std::io::Write;
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

const STATE_FILE: &str = "generations.json";
const REQUEST_FILE: &str = "generation-request.json";
const RESULT_FILE: &str = "generation-result.json";

pub struct Mode {
    pub on: bool,
    pub reason: String,
    pub max_drain_ms: i64,
}
/// The release prefix (<home>/releases/<version>) of a package root <prefix>/lib/node_modules/<name>.
pub fn release_prefix(root: &Path) -> Option<PathBuf> {
    let parts: Vec<&str> = root.to_str()?.trim_end_matches('/').split('/').collect();
    let index = parts.iter().rposition(|part| *part == "releases")?;
    if index < 1 || parts.get(index + 2) != Some(&"lib") || parts.get(index + 3) != Some(&"node_modules") {
        return None;
    }
    Some(PathBuf::from(parts[..index + 2].join("/")))
}
/// Decided whenever the services are (re)started, so `down` + `up` applies a changed setting.
pub fn mode(core: &Core) -> Mode {
    let env = |name: &str| std::env::var(name).ok();
    let settings = fs::read(core.store.path("package-update-settings.json")).ok().and_then(|text| json::parse(&text).ok());
    let minutes = settings.as_ref().and_then(|settings| settings.get("maxDrainMinutes")?.as_f64()).filter(|minutes| (1.0..=1440.0).contains(minutes)).unwrap_or(30.0);
    let max_drain_ms = env("AGENTOS_GENERATION_MAX_DRAIN_MS").and_then(|value| value.trim().parse::<f64>().ok()).filter(|ms| *ms > 0.0).unwrap_or(minutes * 60_000.0).round() as i64;
    let result = |on: bool, reason: &str| Mode { on, reason: reason.into(), max_drain_ms };
    let forced = env("AGENTOS_ZERO_DOWNTIME").map(|value| value.trim().to_lowercase()).unwrap_or_default();
    if env("AGENTOS_EDITION").is_some_and(|value| value.trim().eq_ignore_ascii_case("container")) {
        return result(false, "Docker 이미지 에디션");
    }
    if forced == "off" {
        return result(false, "AGENTOS_ZERO_DOWNTIME=off");
    }
    if settings.as_ref().and_then(|settings| settings.get("zeroDowntime")?.as_str()) == Some("off") {
        return result(false, "agentos update --zero-downtime off");
    }
    let root = core.root();
    let real = fs::canonicalize(&root).unwrap_or(root);
    let Some(prefix) = release_prefix(&real).filter(|_| exists(&real.join("manifest.json"))) else {
        return result(false, "소스 설치는 기존 방식(정지 → 교체 → 시작)");
    };
    if !exists(&prefix.join("bundle.json")) && forced != "on" {
        return result(false, "npm 패키지 설치 (번들 설치만 기본으로 켜짐; AGENTOS_ZERO_DOWNTIME=on 으로 켤 수 있음)");
    }
    result(true, "릴리스 번들 설치")
}
/// private/generations.json, or None (no generation mode yet, or unreadable).
pub fn read_state(core: &Core) -> Option<State> {
    State::from_json(&json::parse(&fs::read(core.store.path(STATE_FILE)).ok()?).ok()?)
}
pub fn healthy(port: u16) -> bool {
    http::send(&Request { target: Target::Tcp(port), path: "/health/ready", host: None, bearer: None, body: None, timeout: Duration::from_secs(5) }).is_ok_and(|(status, _)| (200..300).contains(&status))
}

pub struct Processes {
    core: Arc<Core>,
    router: Arc<Router>,
}
impl Deps for Processes {
    fn spawn(&self, input: &Spawn) -> Result<Process, String> {
        let entry = Path::new(input.root).join(CONTROL_ENTRY);
        if !has_entry(Path::new(input.root), CONTROL_ENTRY) {
            return Err(format!("Control 진입점이 없습니다: {}", entry.display()));
        }
        let mut log = self.core.store.log("control")?;
        let _ = writeln!(log, "{} supervisor: starting generation {} ({}, {}) on 127.0.0.1:{} from {}", iso(now_ms()), input.id, input.version, input.role, input.port, input.root);
        let mut command = self.core.service_command(Path::new(input.root), log)?;
        command.env("AGENTOS_GENERATION_ID", input.id).env("AGENTOS_GENERATION_PORT", input.port.to_string()).env("AGENTOS_GENERATION_ROLE", input.role);
        let pid = proc::detach(&mut command)?;
        Ok(Process { id: input.id.into(), version: input.version.into(), root: input.root.into(), port: input.port, pid: Some(pid) })
    }
    fn call(&self, port: u16, path: &str, body: Option<&Json>, timeout_ms: u64) -> Result<Json, String> {
        let (token, path, body) = (self.core.store.token("generation-token")?, format!("/api/generation/{path}"), body.map(Json::stringify));
        let send = || http::send(&Request { target: Target::Tcp(port), path: &path, host: None, bearer: Some(&token), body: body.as_deref(), timeout: Duration::from_millis(timeout_ms) });
        // As the TypeScript client: only a request that never got an answer is sent again, once.
        let (status, answer) = match send() {
            Err(Failure::Other(_)) => {
                std::thread::sleep(Duration::from_millis(100));
                send()
            }
            answer => answer,
        }
        .map_err(|error| error.to_string())?;
        let value = json::parse(&answer).ok();
        if !(200..300).contains(&status) {
            let message = value.as_ref().and_then(|value| value.get("error")?.get("message")?.as_str());
            return Err(message.map_or_else(|| format!("Generation {} returned {status}", path.trim_start_matches("/api/generation/")), str::to_string));
        }
        Ok(value.unwrap_or(Json::Null))
    }
    fn health(&self, port: u16) -> bool {
        healthy(port)
    }
    fn alive(&self, process: &Process) -> bool {
        self.core.control_alive(process.pid)
    }
    fn stop(&self, process: &Process, force: bool) -> Result<(), String> {
        let Some(pid) = process.pid.filter(|_| self.alive(process)) else { return Ok(()) };
        if sys::kill(pid, sys::SIGTERM).is_err() {
            return Ok(());
        }
        // Control closes cleanly (streams settle, then open connections are cut after 15 s); a forced stop is only for a failed start.
        let until = now_ms() + if force { 20_000 } else { 120_000 };
        while now_ms() < until {
            if !self.alive(process) {
                return Ok(());
            }
            std::thread::sleep(Duration::from_millis(250));
        }
        if force {
            let _ = sys::kill(pid, sys::SIGKILL);
            return Ok(());
        }
        Err(format!("세대 {}이(가) 끝나지 않았습니다 (강제 종료하지 않음)", process.id))
    }
    fn set_target(&self, target: Option<(&str, u16)>) {
        self.router.set_target(target);
    }
    fn free_port(&self) -> Result<u16, String> {
        let mut used = self.core.config.used_ports.clone();
        if let Some(state) = read_state(&self.core) {
            used.extend(state.active.iter().chain(state.draining.iter().map(|item| &item.process)).map(|process| process.port));
        }
        let first = self.core.config.control_port;
        (1..=16).filter_map(|offset| first.checked_add(offset)).find(|port| !used.contains(port) && TcpListener::bind(("127.0.0.1", *port)).is_ok()).ok_or_else(|| {
            format!("세대용 내부 포트({}-{})가 모두 사용 중", u32::from(first) + 1, u32::from(first) + 16)
        })
    }
    fn save(&self, state: &State) -> Result<(), String> {
        self.core.store.set(STATE_FILE, &state.to_json().stringify())
    }
    fn log(&self, line: &str) {
        self.core.info(line);
    }
    fn now(&self) -> i64 {
        now_ms()
    }
    fn sleep(&self, ms: i64) {
        std::thread::sleep(Duration::from_millis(ms.max(0) as u64));
    }
    fn stopping(&self) -> bool {
        self.core.stopping()
    }
}

struct SwitchRequest {
    id: String,
    version: String,
    root: String,
    at: String,
    max_drain_ms: Option<i64>,
}
impl SwitchRequest {
    fn parse(raw: &str) -> Option<SwitchRequest> {
        let value = json::parse(raw.as_bytes()).ok()?;
        if value.as_object()?.iter().any(|(key, _)| !["id", "version", "root", "at", "maxDrainMs"].contains(&key.as_str())) {
            return None;
        }
        let text = |key: &str, min: usize, max: usize| value.get(key)?.as_str().filter(|text| (min..=max).contains(&text.encode_utf16().count())).map(str::to_string);
        let max_drain_ms = match value.get("maxDrainMs") {
            None => None,
            Some(ms) => Some(ms.as_f64().filter(|ms| *ms > 0.0 && ms.fract() == 0.0)? as i64),
        };
        Some(SwitchRequest { id: text("id", 8, 80)?, version: text("version", 1, 64)?, root: text("root", 1, 4096)?, at: text("at", 0, usize::MAX)?, max_drain_ms })
    }
}

pub struct Generations {
    core: Arc<Core>,
    pub router: Arc<Router>,
    pub switcher: Arc<Switcher<Processes>>,
    mode: Mode,
    switching: Arc<AtomicBool>,
    drains: Arc<Mutex<HashSet<String>>>,
    handled: Mutex<HashSet<String>>,
}
impl Generations {
    /// Takes the port and what private/generations.json says; `ensure` puts a generation behind it.
    pub fn start(core: &Arc<Core>, mode: Mode) -> Result<Generations, String> {
        let port = core.config.control_port;
        let reporter = core.clone();
        let router = Router::listen(port, Box::new(move |error| reporter.info(&format!("router error: {error}")))).map_err(|error| format!("listen 127.0.0.1:{port}: {error}"))?;
        core.info(&format!("router listening on 127.0.0.1:{port} (generation mode: {})", mode.reason));
        let switcher = Arc::new(Switcher::new(Processes { core: core.clone(), router: router.clone() }, read_state(core).unwrap_or_default()));
        Ok(Generations { core: core.clone(), router, switcher, mode, switching: Arc::default(), drains: Arc::default(), handled: Mutex::default() })
    }
    pub fn active(&self) -> Option<Process> {
        self.switcher.state().active
    }
    pub fn switching(&self) -> bool {
        self.switching.load(Ordering::SeqCst)
    }
    fn wait_ready(&self, process: &Process, timeout_ms: i64) -> bool {
        let until = now_ms() + timeout_ms;
        while now_ms() < until && !self.core.stopping() && self.switcher.deps.alive(process) {
            if healthy(process.port) {
                return true;
            }
            std::thread::sleep(Duration::from_millis(500));
        }
        false
    }
    fn record(&self, process: &Process) -> Result<(), String> {
        process.pid.map_or(Ok(()), |pid| self.core.record_control(pid, &Path::new(&process.root).join(CONTROL_ENTRY)))
    }
    /// Makes sure there is an active generation behind the router: a recorded one that still runs is adopted, else a draining one becomes
    /// active again, else a new one starts from this install. Draining generations that still run are watched again.
    pub fn ensure(&self) -> Result<(), String> {
        const LEAVING: &str = "Supervisor no longer has startup authority";
        let deps = &self.switcher.deps;
        let state = self.switcher.state();
        let mut draining: Vec<Process> = state.draining.iter().map(|item| item.process.clone()).filter(|process| deps.alive(process)).collect();
        let mut active = state.active.filter(|process| deps.alive(process));
        if let Some(process) = active.clone() {
            if !self.wait_ready(&process, 60_000) {
                if self.core.stopping() {
                    return Err(LEAVING.into());
                }
                self.core.info(&format!("generation {} does not answer /health/ready; it is stopped and replaced", process.id));
                let _ = deps.stop(&process, true);
                active = None;
            }
        }
        if active.is_none() {
            if let Some(back) = draining.last().cloned() {
                if deps.call(back.port, "reactivate", Some(&Json::object(vec![])), 15_000).is_ok() {
                    draining.pop();
                    self.core.info(&format!("generation {} is active again (the active one was gone)", back.id));
                    active = Some(back);
                }
            }
        }
        let active = match active {
            Some(active) => active,
            None => {
                let root = fs::canonicalize(self.core.root()).map_err(|error| format!("{}: {error}", self.core.root().display()))?;
                let version = fs::read(root.join("package.json")).ok().and_then(|text| json::parse(&text).ok()?.get("version")?.as_str().map(str::to_string)).unwrap_or_else(|| "0.0.0".into());
                let (id, port) = (new_generation_id(&version), deps.free_port()?);
                let fresh = deps.spawn(&Spawn { id: &id, version: &version, root: &root.to_string_lossy(), port, role: "active" })?;
                self.core.info(&format!("generation {id} ({version}) started on port {port}"));
                if !self.wait_ready(&fresh, 180_000) {
                    let exited = !deps.alive(&fresh);
                    let _ = deps.stop(&fresh, true);
                    if self.core.stopping() {
                        return Err(LEAVING.into());
                    }
                    return Err(format!("Control 세대 {id}{}; private/control.log 확인", if exited { "이(가) 시작 중 종료되었습니다" } else { "이(가) 180초 안에 준비되지 않았습니다" }));
                }
                fresh
            }
        };
        self.switcher.update(|state| {
            state.active = Some(active.clone());
            state.draining.retain(|item| draining.iter().any(|live| live.id == item.process.id));
        })?;
        self.router.set_target(Some((&active.id, active.port)));
        self.record(&active)?;
        for item in self.switcher.state().draining {
            self.watch(item.process, self.mode.max_drain_ms);
        }
        Ok(())
    }
    /// One supervisor round: the active generation still runs (else `ensure`), and a switch request is taken up.
    pub fn tick(self: &Arc<Self>) -> Result<(), String> {
        if self.switching() {
            return Ok(());
        }
        if !self.active().is_some_and(|active| self.switcher.deps.alive(&active)) {
            self.ensure()?;
        }
        self.take_request();
        Ok(())
    }
    fn watch(&self, old: Process, max_drain_ms: i64) {
        if !self.drains.lock().unwrap().insert(old.id.clone()) {
            return;
        }
        let (core, switcher, drains) = (self.core.clone(), self.switcher.clone(), self.drains.clone());
        let id = old.id.clone();
        let started = std::thread::Builder::new().name("drain".into()).stack_size(256 * 1024).spawn(move || {
            match switcher.watch_drain(&old, Limits { max_drain_ms, ..Limits::default() }, None) {
                Ok(end) => {
                    let resumed = end.resumed.filter(|resumed| *resumed > 0).map_or(String::new(), |resumed| format!(" ({resumed} run(s) continued in the active generation)"));
                    core.info(&format!("generation {} ended after draining: {}{resumed}", old.id, end.outcome));
                }
                Err(error) => core.info(&format!("draining generation {} watch failed: {error}", old.id)),
            }
            drains.lock().unwrap().remove(&old.id);
        });
        if started.is_err() {
            self.drains.lock().unwrap().remove(&id);
        }
    }
    fn take_request(self: &Arc<Self>) {
        let Some(request) = self.core.store.get(REQUEST_FILE).ok().flatten().and_then(|raw| SwitchRequest::parse(&raw)) else { return };
        if !self.handled.lock().unwrap().insert(request.id.clone()) {
            return;
        }
        let answered = self.core.store.get(RESULT_FILE).ok().flatten().and_then(|raw| json::parse(raw.as_bytes()).ok()?.get("id")?.as_str().map(|id| id == request.id));
        // Requests older than ten minutes were left by an update that gave up waiting.
        if answered == Some(true) || parse_iso(&request.at).is_some_and(|at| now_ms() - at > 600_000) {
            return;
        }
        self.switching.store(true, Ordering::SeqCst);
        let own = self.clone();
        let id = request.id.clone();
        let started = std::thread::Builder::new().name("switch".into()).stack_size(512 * 1024).spawn(move || {
            let result = own.switch(&request);
            if let Err(error) = result {
                own.refuse(&request.id, &format!("supervisor 오류: {error}"));
            }
            own.switching.store(false, Ordering::SeqCst);
        });
        if let Err(error) = started {
            self.refuse(&id, &format!("supervisor 오류: {error}"));
            self.switching.store(false, Ordering::SeqCst);
        }
    }
    fn reply(&self, id: &str, outcome: &str, reason: Option<&str>, active: Option<String>, draining: Option<&str>, owned: i64) -> Result<(), String> {
        let text = |value: Option<&str>| value.map_or(Json::Null, |value| Json::String(value.into()));
        let reply = Json::object(vec![
            ("id", text(Some(id))),
            ("outcome", text(Some(outcome))),
            ("reason", text(reason)),
            ("active", text(active.as_deref())),
            ("draining", text(draining)),
            ("ownedByDraining", Json::Number(owned as f64)),
        ]);
        self.core.store.set(RESULT_FILE, &reply.stringify())
    }
    fn refuse(&self, id: &str, reason: &str) {
        let _ = self.reply(id, "refused", Some(reason), self.active().map(|active| active.id), None, 0);
    }
    fn switch(&self, request: &SwitchRequest) -> Result<(), String> {
        let state = self.switcher.state();
        let Some(old) = state.active else {
            self.refuse(&request.id, "활성 세대가 없음");
            return Ok(());
        };
        let releases = fs::canonicalize(self.core.config.home.join("releases")).ok();
        let root = fs::canonicalize(&request.root).ok().filter(|root| releases.as_ref().is_some_and(|releases| root.starts_with(releases) && root != releases) && has_entry(root, CONTROL_ENTRY));
        let Some(root) = root else {
            self.refuse(&request.id, &format!("새 릴리스 경로가 이 홈의 releases 아래 Control이 아님: {}", request.root));
            return Ok(());
        };
        if let Some(first) = state.draining.first() {
            let versions: Vec<&str> = state.draining.iter().map(|item| item.process.version.as_str()).collect();
            return self.reply(&request.id, "refused", Some(&format!("이전 업데이트의 세대가 아직 작업을 마무리하는 중 ({})", versions.join(", "))), Some(old.id), Some(&first.process.id), 0);
        }
        self.core.info(&format!("switch requested: {} → {} ({})", old.version, request.version, root.display()));
        let started = now_ms();
        match self.switcher.switch_to(&request.version, &root.to_string_lossy(), Limits::default())? {
            Switched::RolledBack { stage, reason } => {
                self.core.info(&format!("switch to {} rolled back at {stage}: {reason}", request.version));
                let _ = self.record(&old);
                self.reply(&request.id, "rolled_back", Some(&reason), Some(old.id), None, 0)
            }
            Switched::Promoted { active, draining, .. } => {
                self.record(&active)?;
                let owned = self.switcher.deps.call(draining.port, "status", None, 5_000).map_or(0, |status| count(&status, "ownedRuns") + count(&status, "queuedRuns"));
                self.core.info(&format!("switch to {} done in {} ms; {} drains with {owned} run(s)", request.version, now_ms() - started, draining.id));
                self.reply(&request.id, "promoted", None, Some(active.id), Some(&draining.id), owned)?;
                self.watch(draining, request.max_drain_ms.unwrap_or(self.mode.max_drain_ms));
                Ok(())
            }
        }
    }
    /// Stops the router: open connections get two seconds, then they are cut (generations keep running).
    pub fn close(&self) {
        self.router.close(false);
        if !self.router.wait_closed(Duration::from_secs(2)) {
            self.router.close(true);
            self.router.wait_closed(Duration::from_secs(2));
        }
    }
}
