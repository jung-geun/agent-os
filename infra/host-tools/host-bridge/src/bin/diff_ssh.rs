//! Differential-test driver for src/ssh.rs (feature `diff`, never shipped).
//! stdin: one JSON command per line; stdout: one JSON result per line, consumed by
//! .qa/host-bridge-ssh-diff.mjs which runs the same command against apps/host-bridge/src/ssh.ts.
//! The tiny JSON reader/writer here is deliberately independent of the crate's json.rs.
#![cfg(target_os = "macos")]

#[allow(dead_code)]
#[path = "../ssh.rs"]
mod ssh;

use std::io::{self, BufRead, Write};
use std::os::unix::fs::PermissionsExt;

#[derive(Clone, Debug)]
enum Value {
    Null,
    Bool(bool),
    Number(String),
    Str(String),
    Array(Vec<Value>),
    Object(Vec<(String, Value)>),
}

impl Value {
    fn get(&self, key: &str) -> &Value {
        match self {
            Value::Object(entries) => entries.iter().rev().find(|(name, _)| name == key).map_or(&Value::Null, |(_, value)| value),
            _ => &Value::Null,
        }
    }
    fn str(&self) -> &str {
        match self {
            Value::Str(text) => text,
            _ => panic!("expected string"),
        }
    }
    fn opt_str(&self) -> Option<&str> {
        match self {
            Value::Str(text) => Some(text),
            _ => None,
        }
    }
    fn number(&self) -> f64 {
        match self {
            Value::Number(text) => text.parse().expect("number"),
            Value::Str(text) => match text.as_str() {
                "NaN" => f64::NAN,
                "Infinity" => f64::INFINITY,
                "-Infinity" => f64::NEG_INFINITY,
                other => panic!("bad number token {other}"),
            },
            _ => panic!("expected number"),
        }
    }
    fn array(&self) -> &[Value] {
        match self {
            Value::Array(items) => items,
            _ => panic!("expected array"),
        }
    }
    fn strings(&self) -> Vec<String> {
        self.array().iter().map(|item| item.str().to_string()).collect()
    }
}

struct Reader<'a> {
    bytes: &'a [u8],
    at: usize,
}

impl Reader<'_> {
    fn space(&mut self) {
        while self.at < self.bytes.len() && matches!(self.bytes[self.at], b' ' | b'\t' | b'\n' | b'\r') {
            self.at += 1;
        }
    }
    fn value(&mut self) -> Value {
        self.space();
        match self.bytes[self.at] {
            b'n' => {
                self.at += 4;
                Value::Null
            }
            b't' => {
                self.at += 4;
                Value::Bool(true)
            }
            b'f' => {
                self.at += 5;
                Value::Bool(false)
            }
            b'"' => Value::Str(self.string()),
            b'[' => {
                self.at += 1;
                let mut items = Vec::new();
                self.space();
                if self.bytes[self.at] == b']' {
                    self.at += 1;
                    return Value::Array(items);
                }
                loop {
                    items.push(self.value());
                    self.space();
                    let separator = self.bytes[self.at];
                    self.at += 1;
                    if separator == b']' {
                        return Value::Array(items);
                    }
                }
            }
            b'{' => {
                self.at += 1;
                let mut entries = Vec::new();
                self.space();
                if self.bytes[self.at] == b'}' {
                    self.at += 1;
                    return Value::Object(entries);
                }
                loop {
                    self.space();
                    let key = self.string();
                    self.space();
                    self.at += 1; // ':'
                    entries.push((key, self.value()));
                    self.space();
                    let separator = self.bytes[self.at];
                    self.at += 1;
                    if separator == b'}' {
                        return Value::Object(entries);
                    }
                }
            }
            _ => {
                let start = self.at;
                while self.at < self.bytes.len() && matches!(self.bytes[self.at], b'-' | b'+' | b'.' | b'e' | b'E' | b'0'..=b'9') {
                    self.at += 1;
                }
                Value::Number(String::from_utf8(self.bytes[start..self.at].to_vec()).expect("ascii"))
            }
        }
    }
    fn hex4(&mut self) -> u32 {
        let text = std::str::from_utf8(&self.bytes[self.at..self.at + 4]).expect("hex");
        self.at += 4;
        u32::from_str_radix(text, 16).expect("hex")
    }
    fn string(&mut self) -> String {
        self.at += 1; // opening quote
        let mut out: Vec<u8> = Vec::new();
        loop {
            let b = self.bytes[self.at];
            self.at += 1;
            match b {
                b'"' => break,
                b'\\' => {
                    let escape = self.bytes[self.at];
                    self.at += 1;
                    let c = match escape {
                        b'n' => '\n',
                        b't' => '\t',
                        b'r' => '\r',
                        b'b' => '\u{8}',
                        b'f' => '\u{c}',
                        b'u' => {
                            let high = self.hex4();
                            let code = if (0xD800..0xDC00).contains(&high) {
                                self.at += 2; // "\u"
                                let low = self.hex4();
                                0x10000 + ((high - 0xD800) << 10) + (low - 0xDC00)
                            } else {
                                high
                            };
                            char::from_u32(code).expect("lone surrogates are not part of the corpus")
                        }
                        other => other as char,
                    };
                    let mut buffer = [0u8; 4];
                    out.extend_from_slice(c.encode_utf8(&mut buffer).as_bytes());
                }
                _ => out.push(b),
            }
        }
        String::from_utf8(out).expect("utf-8")
    }
}

fn quote(text: &str) -> String {
    let mut out = String::with_capacity(text.len() + 2);
    out.push('"');
    for c in text.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            c if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

fn string_array<S: AsRef<str>>(items: &[S]) -> String {
    format!("[{}]", items.iter().map(|item| quote(item.as_ref())).collect::<Vec<_>>().join(","))
}

fn number_bits(value: f64) -> String {
    if value.is_nan() {
        "NaN".to_string()
    } else {
        format!("{:x}", value.to_bits())
    }
}

fn host(value: &Value) -> ssh::SshHost {
    ssh::SshHost {
        alias: value.get("alias").str().to_string(),
        user: value.get("user").str().to_string(),
        host: value.get("host").str().to_string(),
        port: value.get("port").number() as u16,
        key_type: value.get("type").str().to_string(),
        key_base64: value.get("key").str().to_string(),
    }
}

struct MemorySource {
    files: Vec<(String, String)>,
}

impl ssh::SshConfigSource for MemorySource {
    fn read(&self, path: &str) -> Option<String> {
        self.files.iter().find(|(name, _)| name == path).map(|(_, text)| text.clone())
    }
    fn list(&self, directory: &str) -> Vec<String> {
        let prefix = format!("{directory}/");
        self.files
            .iter()
            .filter_map(|(path, _)| path.strip_prefix(&prefix).filter(|rest| !rest.contains('/')).map(str::to_string))
            .collect()
    }
}

fn listing_json(listing: &ssh::SshConfigListing) -> String {
    let aliases: Vec<String> = listing
        .aliases
        .iter()
        .map(|item| format!("{{\"alias\":{},\"file\":{},\"line\":{}}}", quote(&item.alias), quote(&item.file), item.line))
        .collect();
    let skipped: Vec<String> =
        listing.skipped.iter().map(|item| format!("{{\"pattern\":{},\"reason\":{}}}", quote(&item.pattern), quote(item.reason.as_str()))).collect();
    format!(
        "{{\"aliases\":[{}],\"skipped\":[{}],\"warnings\":{},\"truncated\":{}}}",
        aliases.join(","),
        skipped.join(","),
        string_array(&listing.warnings),
        listing.truncated
    )
}

fn run(command: &Value) -> String {
    match command.get("op").str() {
        "env" => {
            let env = command.get("env").clone();
            let lookup = |key: &str| env.get(key).opt_str().map(str::to_string);
            let pairs = ssh::ssh_environment(matches!(command.get("withAgent"), Value::Bool(true)), lookup);
            let items: Vec<String> = pairs.iter().map(|(key, value)| format!("[{},{}]", quote(key), quote(value))).collect();
            format!("{{\"env\":[{}]}}", items.join(","))
        }
        "argv" => {
            let config = host(command.get("config"));
            match ssh::ssh_exec_argv(&config, command.get("knownHosts").str(), &command.get("argv").strings(), command.get("timeout").number()) {
                Ok(argv) => format!("{{\"ok\":{}}}", string_array(&argv)),
                Err(error) => format!("{{\"err\":{{\"code\":{},\"message\":{}}}}}", quote(error.code), quote(error.message)),
            }
        }
        "remote" => format!("{{\"ok\":{}}}", quote(&ssh::remote_command(&command.get("argv").strings()))),
        "failure" => {
            let code = match command.get("code") {
                Value::Null => None,
                value => Some(value.number() as i32),
            };
            match ssh::ssh_failure(code, command.get("output").str()) {
                None => "{\"result\":null}".to_string(),
                Some(failure) => format!(
                    "{{\"result\":{{\"code\":{},\"message\":{},\"effects\":{}}}}}",
                    quote(failure.code),
                    quote(failure.message),
                    quote(failure.effects.as_str())
                ),
            }
        }
        "ssh_g" => {
            let effective = ssh::parse_ssh_g(command.get("output").str());
            format!(
                "{{\"hostname\":{},\"user\":{},\"port\":{},\"proxy\":{},\"hostKeyAlias\":{}}}",
                quote(&effective.hostname),
                quote(&effective.user),
                quote(&number_bits(effective.port)),
                effective.proxy,
                effective.host_key_alias.as_deref().map_or("null".to_string(), quote)
            )
        }
        "host_keys" => {
            let keys: Vec<String> = ssh::parse_host_keys(command.get("output").str())
                .iter()
                .map(|key| {
                    format!(
                        "{{\"type\":{},\"key\":{},\"fingerprint\":{},\"revoked\":{}}}",
                        quote(&key.key_type),
                        quote(&key.key),
                        quote(&key.fingerprint),
                        key.revoked
                    )
                })
                .collect();
            format!("{{\"keys\":[{}]}}", keys.join(","))
        }
        "fingerprint" => format!("{{\"ok\":{}}}", quote(&ssh::ssh_fingerprint(command.get("key").str()))),
        "base64" => {
            let hex: String = ssh::node_base64_decode(command.get("text").str()).iter().map(|b| format!("{b:02x}")).collect();
            format!("{{\"ok\":{}}}", quote(&hex))
        }
        "number" => format!("{{\"ok\":{}}}", quote(&number_bits(ssh::js_number(command.get("text").str())))),
        "known_hosts_name" => {
            format!("{{\"ok\":{}}}", quote(&ssh::known_hosts_name(command.get("host").str(), command.get("port").number() as u16)))
        }
        "known_hosts_line" => {
            let config = host(command.get("config"));
            format!("{{\"line\":{},\"alias\":{}}}", quote(&ssh::known_hosts_line(&config)), quote(&ssh::pinned_host_key_alias(&config)))
        }
        "path" => {
            let args = command.get("args").strings();
            let refs: Vec<&str> = args.iter().map(String::as_str).collect();
            let result = match command.get("fn").str() {
                "join" => ssh::join(&refs),
                "resolve" => ssh::resolve(&refs),
                "normalize" => ssh::normalize(refs[0]),
                "dirname" => ssh::dirname(refs[0]),
                "basename" => ssh::basename(refs[0]).to_string(),
                other => panic!("unknown path fn {other}"),
            };
            format!("{{\"ok\":{}}}", quote(&result))
        }
        "config" => {
            let home = command.get("home").str();
            let entry = command.get("entry").opt_str();
            let listing = match command.get("files") {
                Value::Array(files) => {
                    let files = files.iter().map(|pair| (pair.array()[0].str().to_string(), pair.array()[1].str().to_string())).collect();
                    ssh::parse_ssh_config(&MemorySource { files }, home, entry)
                }
                _ => ssh::parse_ssh_config(&ssh::FsConfigSource, home, entry),
            };
            listing_json(&listing)
        }
        "pinned" => {
            let config = host(command.get("config"));
            let directory = command.get("dir").str();
            let outcome = ssh::with_pinned_known_hosts(directory, &config, |path| {
                let content = std::fs::read_to_string(path).unwrap_or_default();
                let file_mode = std::fs::metadata(path).map(|meta| meta.permissions().mode() & 0o7777).unwrap_or(0);
                let dir_mode = std::fs::metadata(directory).map(|meta| meta.permissions().mode() & 0o7777).unwrap_or(0);
                (path.to_string(), content, file_mode, dir_mode)
            });
            match outcome {
                Ok((path, content, file_mode, dir_mode)) => format!(
                    "{{\"path\":{},\"content\":{},\"fileMode\":{},\"dirMode\":{},\"removed\":{}}}",
                    quote(&path),
                    quote(&content),
                    file_mode,
                    dir_mode,
                    !std::path::Path::new(&path).exists()
                ),
                Err(error) => format!("{{\"error\":{}}}", quote(&error.kind().to_string())),
            }
        }
        other => panic!("unknown op {other}"),
    }
}

fn main() {
    let stdin = io::stdin();
    let mut stdout = io::BufWriter::new(io::stdout().lock());
    for line in stdin.lock().lines() {
        let line = line.expect("stdin");
        if line.is_empty() {
            continue;
        }
        let command = Reader { bytes: line.as_bytes(), at: 0 }.value();
        writeln!(stdout, "{}", run(&command)).expect("stdout");
    }
    stdout.flush().expect("stdout");
}
