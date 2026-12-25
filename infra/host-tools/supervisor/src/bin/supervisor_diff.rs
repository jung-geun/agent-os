//! Differential-test driver (feature `diff`): the router and the switcher behind JSON lines on stdin/stdout, so the TypeScript tests
//! run the same cases against both implementations (tests/integration/rust-supervisor.ts).
//!   router <port>  {"op":"target","id","port"} | {"op":"stats"} | {"op":"close","force"}
//!   switcher       {"op":"switch"|"drain", …}; every dependency is asked for as {"ask":n,"method","args"} and answered {"answer":n,…}
use std::collections::HashMap;
use std::io::{BufRead, Write};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc::{channel, Sender};
use std::sync::{Arc, Mutex};
use supervisor::json::{parse, Json};
use supervisor::router::Router;
use supervisor::switcher::{Deps, Limits, Process, Spawn, State, Switched, Switcher};

fn text(value: &str) -> Json {
    Json::String(value.into())
}
fn number(value: f64) -> Json {
    Json::Number(value)
}
fn say(value: Json) {
    let mut out = std::io::stdout().lock();
    let _ = writeln!(out, "{}", value.stringify());
    let _ = out.flush();
}
fn lines() -> impl Iterator<Item = Json> {
    std::io::stdin().lock().lines().map_while(Result::ok).filter_map(|line| parse(line.as_bytes()).ok())
}
fn field(value: &Json, key: &str) -> String {
    value.get(key).and_then(Json::as_str).unwrap_or_default().to_string()
}
fn whole(value: &Json, key: &str) -> Option<i64> {
    value.get(key).and_then(Json::as_f64).map(|number| number as i64)
}

fn router(port: u16) {
    supervisor::sys::raise_descriptor_limit();
    let router = Router::listen(port, Box::new(|error| eprintln!("router error: {error}"))).expect("listen");
    say(Json::object(vec![("port", number(router.port().into()))]));
    for command in lines() {
        match &*field(&command, "op") {
            "target" => {
                let id = field(&command, "id");
                router.set_target(whole(&command, "port").map(|port| (&*id, port as u16)));
                say(Json::object(vec![]));
            }
            "stats" => {
                let (open, accepted, refused) = router.stats();
                let target = router.target().map_or(Json::Null, |(id, port)| Json::object(vec![("id", text(&id)), ("port", number(port.into()))]));
                let open = Json::Object(open.into_iter().map(|(id, count)| (id, number(count as f64))).collect());
                say(Json::object(vec![("target", target), ("open", open), ("accepted", number(accepted as f64)), ("refused", number(refused as f64))]));
            }
            _ => {
                router.close(command.get("force") == Some(&Json::Bool(true)));
                router.wait_closed(std::time::Duration::from_secs(3600));
                say(Json::object(vec![]));
                return;
            }
        }
    }
}

#[derive(Default)]
struct Remote {
    next: AtomicU64,
    waiting: Mutex<HashMap<u64, Sender<Json>>>,
}
impl Remote {
    fn ask(&self, method: &str, args: Vec<Json>) -> Result<Json, String> {
        let id = self.next.fetch_add(1, Ordering::SeqCst);
        let (sender, receiver) = channel();
        self.waiting.lock().unwrap().insert(id, sender);
        say(Json::object(vec![("ask", number(id as f64)), ("method", text(method)), ("args", Json::Array(args))]));
        let answer = receiver.recv().map_err(|error| error.to_string())?;
        match answer.get("error").and_then(Json::as_str) {
            Some(error) => Err(error.to_string()),
            None => Ok(answer.get("value").cloned().unwrap_or(Json::Null)),
        }
    }
    fn holds(&self, method: &str, args: Vec<Json>) -> bool {
        self.ask(method, args) == Ok(Json::Bool(true))
    }
}
struct RemoteDeps(Arc<Remote>);
impl Deps for RemoteDeps {
    fn spawn(&self, input: &Spawn) -> Result<Process, String> {
        let input = Json::object(vec![("id", text(input.id)), ("version", text(input.version)), ("root", text(input.root)), ("port", number(input.port.into())), ("role", text(input.role))]);
        Process::from_json(&self.0.ask("spawn", vec![input])?).ok_or_else(|| "bad process".into())
    }
    fn call(&self, port: u16, path: &str, body: Option<&Json>, timeout_ms: u64) -> Result<Json, String> {
        self.0.ask("call", vec![number(port.into()), text(path), body.cloned().unwrap_or(Json::Null), number(timeout_ms as f64)])
    }
    fn health(&self, port: u16) -> bool {
        self.0.holds("health", vec![number(port.into())])
    }
    fn alive(&self, process: &Process) -> bool {
        self.0.holds("alive", vec![process.to_json()])
    }
    fn stop(&self, process: &Process, force: bool) -> Result<(), String> {
        self.0.ask("stop", vec![process.to_json(), Json::object(vec![("force", Json::Bool(force))])]).map(|_| ())
    }
    fn set_target(&self, target: Option<(&str, u16)>) {
        let _ = self.0.ask("setTarget", vec![target.map_or(Json::Null, |(id, port)| Json::object(vec![("id", text(id)), ("port", number(port.into()))]))]);
    }
    fn free_port(&self) -> Result<u16, String> {
        Ok(self.0.ask("freePort", vec![])?.as_f64().ok_or("bad port")? as u16)
    }
    fn save(&self, state: &State) -> Result<(), String> {
        self.0.ask("save", vec![state.to_json()]).map(|_| ())
    }
    fn log(&self, line: &str) {
        let _ = self.0.ask("log", vec![text(line)]);
    }
    fn now(&self) -> i64 {
        self.0.ask("now", vec![]).ok().and_then(|now| now.as_f64()).unwrap_or(0.0) as i64
    }
    fn sleep(&self, ms: i64) {
        let _ = self.0.ask("sleep", vec![number(ms as f64)]);
    }
}
fn limits(value: &Json) -> Limits {
    let (options, base) = (value.get("options").cloned().unwrap_or(Json::Null), Limits::default());
    let of = |key: &str, fallback: i64| whole(&options, key).unwrap_or(fallback);
    Limits {
        health_ms: of("healthMs", base.health_ms),
        watch_ms: of("watchMs", base.watch_ms),
        watch_misses: of("watchMisses", base.watch_misses.into()) as u32,
        max_drain_ms: of("maxDrainMs", base.max_drain_ms),
        grace_ms: of("graceMs", base.grace_ms),
        poll_ms: of("pollMs", base.poll_ms),
        suspend_grace_ms: of("suspendGraceMs", base.suspend_grace_ms),
    }
}
fn switcher() {
    let remote = Arc::new(Remote::default());
    let mut own: Option<Arc<Switcher<RemoteDeps>>> = None;
    for command in lines() {
        if let Some(id) = whole(&command, "answer") {
            if let Some(waiting) = remote.waiting.lock().unwrap().remove(&(id as u64)) {
                let _ = waiting.send(command);
            }
            continue;
        }
        if let Some(state) = command.get("state").and_then(State::from_json) {
            own = Some(Arc::new(Switcher::new(RemoteDeps(remote.clone()), state)));
        }
        let switcher = own.clone().expect("state first");
        let op = field(&command, "op");
        if op == "init" {
            continue;
        }
        std::thread::spawn(move || {
            let result = if op == "switch" {
                switcher.switch_to(&field(&command, "version"), &field(&command, "root"), limits(&command)).map(|result| match result {
                    Switched::Promoted { active, draining, moved } => Json::object(vec![("outcome", text("promoted")), ("active", active.to_json()), ("draining", draining.to_json()), ("moved", number(moved as f64))]),
                    Switched::RolledBack { stage, reason } => Json::object(vec![("outcome", text("rolled_back")), ("reason", text(&reason)), ("stage", text(stage))]),
                })
            } else {
                let old = command.get("process").and_then(Process::from_json).expect("process");
                switcher.watch_drain(&old, limits(&command), command.get("options").and_then(|options| options.get("upgradeId")?.as_str())).map(|end| {
                    let mut members = vec![("outcome", text(end.outcome)), ("ownedAtEnd", number(end.owned as f64))];
                    members.extend(end.resumed.map(|resumed| ("resumed", number(resumed as f64))));
                    Json::object(members)
                })
            };
            let id = command.get("request").cloned().unwrap_or(Json::Null);
            say(match result {
                Ok(value) => Json::object(vec![("done", id), ("value", value)]),
                Err(error) => Json::object(vec![("done", id), ("error", text(&error))]),
            });
        });
    }
}

fn main() {
    let arguments: Vec<String> = std::env::args().collect();
    match arguments.get(1).map(String::as_str) {
        Some("router") => router(arguments.get(2).and_then(|port| port.parse().ok()).unwrap_or(0)),
        Some("switcher") => switcher(),
        _ => std::process::exit(64),
    }
}
