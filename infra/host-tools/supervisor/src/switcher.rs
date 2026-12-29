//! Switching Control generations: the state machine of scripts/control-generations.ts (GenerationSwitcher), step for step.
//!
//!   start the new release as a standby generation → wait for its health → router: new connections to it → promote it → the old one
//!   drains → watch the new one for a moment (five missed checks in a row, or its end: everything goes back) → the old one ends when it
//!   owns no work, or its runs are suspended after the longest drain and the new one continues them.
use crate::json::Json;
use crate::store::random_hex;
use crate::time::{iso, parse_iso};
use std::sync::Mutex;

#[derive(Clone, Debug, PartialEq)]
pub struct Process {
    pub id: String,
    pub version: String,
    pub root: String,
    pub port: u16,
    pub pid: Option<i32>,
}
#[derive(Clone, Debug, PartialEq)]
pub struct Draining {
    pub process: Process,
    pub started_at: String,
}
/// private/generations.json (format 1).
#[derive(Clone, Debug, Default)]
pub struct State {
    pub active: Option<Process>,
    pub draining: Vec<Draining>,
    pub updated_at: String,
}
impl Process {
    fn members(&self) -> Vec<(&'static str, Json)> {
        let text = |value: &String| Json::String(value.clone());
        vec![("id", text(&self.id)), ("version", text(&self.version)), ("root", text(&self.root)), ("port", Json::Number(self.port.into())), ("pid", self.pid.map_or(Json::Null, |pid| Json::Number(pid.into())))]
    }
    pub fn to_json(&self) -> Json {
        Json::object(self.members())
    }
    pub fn from_json(value: &Json) -> Option<Process> {
        let text = |key: &str| value.get(key)?.as_str().map(str::to_string);
        let whole = |value: &Json| value.as_f64().filter(|number| number.fract() == 0.0);
        let pid = match value.get("pid")? {
            Json::Null => None,
            pid => Some(whole(pid)? as i32),
        };
        Some(Process { id: text("id")?, version: text("version")?, root: text("root")?, port: whole(value.get("port")?).filter(|port| (0.0..=65535.0).contains(port))? as u16, pid })
    }
}
impl State {
    pub fn to_json(&self) -> Json {
        let draining = self.draining.iter().map(|item| {
            let mut members = item.process.members();
            members.push(("drainStartedAt", Json::String(item.started_at.clone())));
            Json::object(members)
        });
        Json::object(vec![
            ("format", Json::Number(1.0)),
            ("active", self.active.as_ref().map_or(Json::Null, Process::to_json)),
            ("draining", Json::Array(draining.collect())),
            ("updatedAt", Json::String(self.updated_at.clone())),
        ])
    }
    pub fn from_json(value: &Json) -> Option<State> {
        if value.get("format")?.as_f64()? != 1.0 {
            return None;
        }
        let active = match value.get("active")? {
            Json::Null => None,
            active => Some(Process::from_json(active)?),
        };
        let draining = value.get("draining")?.as_array()?.iter().map(|item| Some(Draining { process: Process::from_json(item)?, started_at: item.get("drainStartedAt")?.as_str()?.to_string() })).collect::<Option<_>>()?;
        Some(State { active, draining, updated_at: value.get("updatedAt")?.as_str()?.to_string() })
    }
}

/// `watch_misses`: failed health checks in a row after promotion before the switch is undone (a process that ended: at once).
#[derive(Clone, Copy)]
pub struct Limits {
    pub health_ms: i64,
    pub watch_ms: i64,
    pub watch_misses: u32,
    pub max_drain_ms: i64,
    pub grace_ms: i64,
    pub poll_ms: i64,
    pub suspend_grace_ms: i64,
}
impl Default for Limits {
    fn default() -> Limits {
        Limits { health_ms: 180_000, watch_ms: 30_000, watch_misses: 5, max_drain_ms: 30 * 60_000, grace_ms: 30_000, poll_ms: 1_000, suspend_grace_ms: 30_000 }
    }
}
pub struct Spawn<'a> {
    pub id: &'a str,
    pub version: &'a str,
    pub root: &'a str,
    pub port: u16,
    pub role: &'a str,
}
/// Process start and stop, HTTP and the router are handed in, so the differential tests drive this with their own generations.
pub trait Deps: Send + Sync {
    fn spawn(&self, input: &Spawn) -> Result<Process, String>;
    /// /api/generation/<path> of the generation on `port`.
    fn call(&self, port: u16, path: &str, body: Option<&Json>, timeout_ms: u64) -> Result<Json, String>;
    fn health(&self, port: u16) -> bool;
    fn alive(&self, process: &Process) -> bool;
    fn stop(&self, process: &Process, force: bool) -> Result<(), String>;
    fn set_target(&self, target: Option<(&str, u16)>);
    fn free_port(&self) -> Result<u16, String>;
    fn save(&self, state: &State) -> Result<(), String>;
    fn log(&self, line: &str);
    fn now(&self) -> i64;
    fn sleep(&self, ms: i64);
    /// The supervisor is going away: a generation that is not promoted yet is given up instead of waited for.
    fn stopping(&self) -> bool {
        false
    }
}
pub enum Switched {
    Promoted { active: Process, draining: Process, moved: i64 },
    RolledBack { stage: &'static str, reason: String },
}
pub struct Drained {
    pub outcome: &'static str,
    pub owned: i64,
    pub resumed: Option<i64>,
}

pub fn new_generation_id(version: &str) -> String {
    let safe: String = version.chars().map(|ch| if ch.is_ascii_alphanumeric() || ch == '.' { ch } else { '-' }).take(24).collect();
    format!("g-{safe}-{}", random_hex(4))
}
pub fn count(value: &Json, key: &str) -> i64 {
    value.get(key).and_then(Json::as_f64).unwrap_or(0.0) as i64
}
fn empty() -> Json {
    Json::object(vec![])
}
/// JavaScript's Math.round(ms / 1000).
pub fn seconds(ms: i64) -> i64 {
    (ms + 500).div_euclid(1000)
}

pub struct Switcher<D: Deps> {
    pub deps: D,
    state: Mutex<State>,
}
impl<D: Deps> Switcher<D> {
    pub fn new(deps: D, state: State) -> Switcher<D> {
        Switcher { deps, state: Mutex::new(state) }
    }
    pub fn state(&self) -> State {
        self.state.lock().unwrap().clone()
    }
    /// Changes the state and writes it, in one order for every thread.
    pub fn update(&self, change: impl FnOnce(&mut State)) -> Result<(), String> {
        let mut state = self.state.lock().unwrap();
        change(&mut state);
        state.updated_at = iso(self.deps.now());
        self.deps.save(&state)
    }

    /// Starts `root` beside the active generation and makes it active; the old one drains. Nothing changes when the new one fails.
    pub fn switch_to(&self, version: &str, root: &str, limits: Limits) -> Result<Switched, String> {
        let deps = &self.deps;
        let old = self.state().active.ok_or("No active generation to switch from")?;
        let (id, port) = (new_generation_id(version), deps.free_port()?);
        let fresh = match deps.spawn(&Spawn { id: &id, version, root, port, role: "standby" }) {
            Ok(fresh) => fresh,
            Err(error) => return Ok(Switched::RolledBack { stage: "start", reason: format!("새 세대를 시작하지 못함: {error}") }),
        };
        deps.log(&format!("generation {id} ({version}) started on port {port}"));
        // 1. Health: /health/ready and the generation's own state.
        let until = deps.now() + limits.health_ms;
        let mut reason = format!("헬스 확인 시간 초과 ({}초)", seconds(limits.health_ms));
        let mut ready = false;
        while deps.now() < until {
            if !deps.alive(&fresh) {
                reason = "새 세대 프로세스가 끝남".into();
                break;
            }
            if deps.stopping() {
                reason = "supervisor가 멈추는 중".into();
                break;
            }
            if deps.health(port) {
                if let Ok(status) = deps.call(port, "status", None, 5_000) {
                    let is = |key: &str, value: &str| status.get(key).and_then(Json::as_str) == Some(value);
                    if is("id", &id) && is("state", "standby") {
                        ready = true;
                        break;
                    }
                }
            }
            deps.sleep(limits.poll_ms);
        }
        if !ready {
            let _ = deps.stop(&fresh, true);
            deps.log(&format!("generation {id} rolled back: {reason}"));
            return Ok(Switched::RolledBack { stage: "health", reason });
        }
        // 2. Promote: new connections go to the new generation, it becomes active, the old one drains and hands the leader lease back.
        deps.set_target(Some((&id, port)));
        if let Err(error) = deps.call(port, "promote", Some(&empty()), 15_000) {
            self.roll_back(&old, &fresh)?;
            return Ok(Switched::RolledBack { stage: "promote", reason: format!("승격 실패: {error}") });
        }
        let moved = match deps.call(old.port, "drain", Some(&Json::object(vec![("activeId", Json::String(id.clone()))])), 15_000) {
            Ok(answer) => count(&answer, "moved"),
            Err(error) => {
                deps.log(&format!("old generation drain call failed: {error}"));
                0
            }
        };
        let started_at = iso(deps.now());
        self.update(|state| {
            state.active = Some(fresh.clone());
            state.draining.retain(|item| item.process.id != old.id);
            state.draining.push(Draining { process: old.clone(), started_at });
        })?;
        // 3. Watch the new generation for a moment: its end, or health that keeps failing, goes back to the old one, which is alive and
        // draining. One late answer is no failure: on a busy small computer both generations answer late (2026-12-25, load 15 on 8 GB).
        let until = deps.now() + limits.watch_ms;
        let mut misses = 0;
        while deps.now() < until || misses > 0 {
            deps.sleep(limits.poll_ms);
            let alive = deps.alive(&fresh);
            misses = if alive && deps.health(port) { 0 } else { misses + 1 };
            if !alive || misses >= limits.watch_misses {
                let back = self.roll_back(&old, &fresh)?;
                let end = if back { "응답하지 않아 이전 세대로 되돌림" } else { "응답하지 않고 이전 세대도 다시 활성화하지 못함" };
                return Ok(Switched::RolledBack { stage: "watch", reason: format!("승격 뒤 새 세대가 {end}") });
            }
            if deps.stopping() {
                break;
            }
        }
        deps.log(&format!("generation {id} active; {} draining", old.id));
        Ok(Switched::Promoted { active: fresh, draining: old, moved })
    }

    /// Back to `old` (router, active state, lease), `fresh` stopped. False when the old generation could not take over again.
    fn roll_back(&self, old: &Process, fresh: &Process) -> Result<bool, String> {
        self.deps.set_target(Some((&old.id, old.port)));
        let ok = self.deps.call(old.port, "reactivate", Some(&empty()), 15_000).is_ok();
        let _ = self.deps.stop(fresh, true);
        self.update(|state| {
            state.active = Some(old.clone());
            state.draining.retain(|item| item.process.id != old.id && item.process.id != fresh.id);
        })?;
        self.deps.log(&format!("rolled back to {}{}", old.id, if ok { "" } else { " (reactivate failed)" }));
        Ok(ok)
    }

    /// Until the draining generation owns no work: then a grace period (new runs may still appear, e.g. a child of a finishing run) and it
    /// ends. After the longest drain its remaining runs are suspended and the active generation continues them like after a restart.
    pub fn watch_drain(&self, old: &Process, limits: Limits, upgrade_id: Option<&str>) -> Result<Drained, String> {
        let deps = &self.deps;
        let started = self.state().draining.iter().find(|item| item.process.id == old.id).and_then(|item| parse_iso(&item.started_at)).unwrap_or_else(|| deps.now());
        let (mut idle_since, mut owned) = (None, 0);
        let reactivated = || self.state().active.is_some_and(|active| active.id == old.id);
        loop {
            if reactivated() {
                return Ok(Drained { outcome: "reactivated", owned, resumed: None });
            }
            if !deps.alive(old) {
                self.forget(old)?;
                return Ok(Drained { outcome: "exited", owned, resumed: None });
            }
            let status = deps.call(old.port, "status", None, 5_000).ok();
            if reactivated() || status.as_ref().and_then(|status| status.get("state")).and_then(Json::as_str) == Some("active") {
                return Ok(Drained { outcome: "reactivated", owned, resumed: None });
            }
            if let Some(status) = &status {
                owned = count(status, "ownedRuns") + count(status, "queuedRuns");
            }
            if status.is_some() && owned == 0 {
                let since = *idle_since.get_or_insert_with(|| deps.now());
                if deps.now() - since >= limits.grace_ms {
                    deps.stop(old, false)?;
                    self.forget(old)?;
                    deps.log(&format!("{} retired (no work left)", old.id));
                    return Ok(Drained { outcome: "retired", owned: 0, resumed: None });
                }
            } else {
                idle_since = None;
            }
            if deps.now() - started >= limits.max_drain_ms {
                let active = self.state().active;
                deps.log(&format!("{} reached the longest drain with {owned} run(s): suspending them for {}", old.id, active.as_ref().map_or("?", |active| &active.id)));
                let body = Json::object(vec![("upgradeId", Json::String(upgrade_id.map_or_else(|| format!("generation-{}", old.id), str::to_string))), ("graceMs", Json::Number(limits.suspend_grace_ms as f64))]);
                if let Err(error) = deps.call(old.port, "suspend", Some(&body), 180_000) {
                    deps.log(&format!("suspend failed: {error}"));
                }
                if reactivated() {
                    return Ok(Drained { outcome: "reactivated", owned, resumed: None });
                }
                let adopt = Json::object(vec![("result", Json::String("succeeded".into()))]);
                let resumed = self.state().active.and_then(|active| deps.call(active.port, "adopt", Some(&adopt), 60_000).ok()).map_or(0, |answer| count(&answer, "resumed"));
                if reactivated() {
                    return Ok(Drained { outcome: "reactivated", owned, resumed: Some(resumed) });
                }
                deps.stop(old, false)?;
                self.forget(old)?;
                return Ok(Drained { outcome: "suspended", owned, resumed: Some(resumed) });
            }
            deps.sleep(limits.poll_ms);
        }
    }
    fn forget(&self, old: &Process) -> Result<(), String> {
        self.update(|state| state.draining.retain(|item| item.process.id != old.id))
    }
}
