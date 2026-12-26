//! The AgentOS supervisor. Started by scripts/rust-supervisor.ts, which replaces itself with this program (same pid), so launchd,
//! systemd and `agentos up` start it exactly as they start the TypeScript supervisor.
use supervisor::service::{supervise, Config};

fn main() {
    let arguments: Vec<String> = std::env::args().skip(1).collect();
    if arguments.first().map(String::as_str) == Some("--version") {
        println!("agentos-supervisor {}", env!("CARGO_PKG_VERSION"));
        return;
    }
    let config = std::env::var("AGENTOS_SUPERVISOR_CONFIG").map_err(|_| "AGENTOS_SUPERVISOR_CONFIG is missing; start it with: agentos up".to_string());
    // Paths and ports only, but no child needs it.
    std::env::remove_var("AGENTOS_SUPERVISOR_CONFIG");
    match config.and_then(|text| Config::parse(&text)) {
        Ok(config) => std::process::exit(supervise(config)),
        Err(error) => {
            eprintln!("{error}");
            std::process::exit(78);
        }
    }
}
