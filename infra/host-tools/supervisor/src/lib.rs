//! AgentOS supervisor and Control router (docs/zero-downtime-update.md, docs/rust-supervisor.md): the Rust counterpart of
//! scripts/services.ts `supervise`, scripts/generation-supervisor.ts, scripts/control-generations.ts and scripts/control-router.ts.
//! Same files, formats, log lines and HTTP protocol, so a CLI, a Control or a TypeScript supervisor of another version understands it.
pub mod generations;
pub mod http;
pub mod identity;
#[path = "../../host-bridge/src/json.rs"]
#[allow(dead_code)]
pub mod json;
pub mod lock;
pub mod proc;
pub mod router;
pub mod service;
pub mod store;
pub mod switcher;
pub mod sys;
pub mod time;
