//! SSH adapter helpers: a port of apps/host-bridge/src/ssh.ts (runProcess stays Control-side).
//!
//! Every function reproduces the TypeScript result byte for byte, including the JavaScript
//! semantics it relies on: ECMAScript whitespace for `trim`/`\s`/`\S`, regex `.` excluding line
//! terminators, UTF-16 ordering for `Array.prototype.sort`, Node's POSIX `path` normalisation,
//! Node's lenient base64 decoder and `Number(string)`. Regexes are hand-written matchers anchored
//! on whole lines; the auth class is ASCII case-insensitive exactly like a non-unicode `/i` regex.
//! Inputs are Rust strings, so lone UTF-16 surrogates cannot be represented (the daemon's JSON
//! parser rejects them before they get here).

use std::cmp::Ordering;
use std::collections::{HashMap, HashSet};
use std::ffi::c_void;
use std::fmt;
use std::fs;
use std::io::{self, Write};
use std::os::unix::fs::{DirBuilderExt, FileExt, OpenOptionsExt, PermissionsExt};

/// Fixed system binaries; never resolved through a caller PATH.
pub const SSH_BINARY: &str = "/usr/bin/ssh";
pub const SSH_KEYGEN: &str = "/usr/bin/ssh-keygen";
pub const SSH_KEYSCAN: &str = "/usr/bin/ssh-keyscan";
pub const SSH_ADD: &str = "/usr/bin/ssh-add";

pub struct SshConfigLimits {
    pub depth: usize,
    pub files: usize,
    pub bytes: usize,
    pub aliases: usize,
}
pub const SSH_CONFIG_LIMITS: SshConfigLimits = SshConfigLimits { depth: 8, files: 64, bytes: 256 * 1024, aliases: 512 };

macro_rules! agent_required {
    () => {
        "키가 ssh-agent에 등록되어 있어야 합니다. AgentOS는 비밀번호·키 암호문을 묻거나 저장하지 않습니다."
    };
}
pub const SSH_AGENT_REQUIRED: &str = agent_required!();

#[cfg(target_os = "macos")]
const O_NONBLOCK: i32 = 0x0004;
#[cfg(target_os = "linux")]
const O_NONBLOCK: i32 = 0o4000;

#[cfg(target_os = "macos")]
extern "C" {
    fn arc4random_buf(buffer: *mut c_void, count: usize);
}
#[cfg(target_os = "linux")]
extern "C" {
    fn getrandom(buffer: *mut c_void, count: usize, flags: u32) -> isize;
}
/// Kernel randomness that cannot fail on macOS (arc4random_buf); on Linux getrandom(2), which blocks only until the pool is
/// initialised and is retried after a signal.
fn random_bytes(bytes: &mut [u8]) {
    #[cfg(target_os = "macos")]
    unsafe {
        arc4random_buf(bytes.as_mut_ptr().cast(), bytes.len())
    };
    #[cfg(target_os = "linux")]
    {
        let mut filled = 0;
        while filled < bytes.len() {
            let count = unsafe { getrandom(bytes[filled..].as_mut_ptr().cast(), bytes.len() - filled, 0) };
            if count > 0 {
                filled += count as usize;
            } else if std::io::Error::last_os_error().kind() != std::io::ErrorKind::Interrupted {
                panic!("getrandom failed");
            }
        }
    }
}

/// Owner-approved host as the daemon validated it (SshHostConfiguration minus label/source).
#[derive(Clone, Debug, PartialEq)]
pub struct SshHost {
    pub alias: String,
    pub user: String,
    pub host: String,
    pub port: u16,
    pub key_type: String,
    pub key_base64: String,
}

/// An `AppError`-equivalent refusal: stable code plus message.
#[derive(Clone, Debug, PartialEq)]
pub struct SshError {
    pub code: &'static str,
    pub message: &'static str,
}

impl fmt::Display for SshError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(formatter, "{}: {}", self.code, self.message)
    }
}

// ---------------------------------------------------------------------------------------------
// ECMAScript character classes.

/// `\s` / `String.prototype.trim` set: WhiteSpace plus LineTerminator.
fn js_space(c: char) -> bool {
    matches!(
        c,
        '\t' | '\n'
            | '\u{0B}'
            | '\u{0C}'
            | '\r'
            | ' '
            | '\u{A0}'
            | '\u{1680}'
            | '\u{2000}'..='\u{200A}'
            | '\u{2028}'
            | '\u{2029}'
            | '\u{202F}'
            | '\u{205F}'
            | '\u{3000}'
            | '\u{FEFF}'
    )
}

/// Characters a regex `.` never matches.
fn js_terminator(c: char) -> bool {
    matches!(c, '\n' | '\r' | '\u{2028}' | '\u{2029}')
}

fn js_trim(text: &str) -> &str {
    text.trim_matches(js_space)
}

/// `.*` reaching the end of input.
fn dot_star(text: &str) -> bool {
    !text.contains(js_terminator)
}

/// Byte length of the leading `\S+` run (maximal; 0 when it is empty).
fn non_space_run(text: &str) -> usize {
    text.char_indices().find(|&(_, c)| js_space(c)).map_or(text.len(), |(index, _)| index)
}

/// `JS sort()` default order: UTF-16 code units.
fn utf16_cmp(left: &str, right: &str) -> Ordering {
    left.encode_utf16().cmp(right.encode_utf16())
}

// ---------------------------------------------------------------------------------------------
// Node `path.posix`.

fn is_absolute(path: &str) -> bool {
    path.starts_with('/')
}

/// Node's internal `normalizeString` for POSIX separators.
fn normalize_string(path: &str, allow_above_root: bool) -> String {
    let bytes = path.as_bytes();
    let mut res = String::new();
    let mut last_segment_length = 0usize;
    let mut last_slash: isize = -1;
    let mut dots: i32 = 0;
    let mut code = 0u8;
    let mut index = 0usize;
    while index <= bytes.len() {
        if index < bytes.len() {
            code = bytes[index];
        } else if code == b'/' {
            break;
        } else {
            code = b'/';
        }
        if code == b'/' {
            if last_slash == index as isize - 1 || dots == 1 {
                // no-op
            } else if dots == 2 {
                let is_dot_dot = res.len() >= 2 && last_segment_length == 2 && res.ends_with("..");
                let mut handled = false;
                if !is_dot_dot {
                    if res.len() > 2 {
                        match res.rfind('/') {
                            None => {
                                res.clear();
                                last_segment_length = 0;
                            }
                            Some(at) => {
                                res.truncate(at);
                                last_segment_length = (res.len() as isize - 1 - res.rfind('/').map_or(-1, |p| p as isize)) as usize;
                            }
                        }
                        handled = true;
                    } else if !res.is_empty() {
                        res.clear();
                        last_segment_length = 0;
                        handled = true;
                    }
                }
                if handled {
                    last_slash = index as isize;
                    dots = 0;
                    index += 1;
                    continue;
                }
                if allow_above_root {
                    res.push_str(if res.is_empty() { ".." } else { "/.." });
                    last_segment_length = 2;
                }
            } else {
                let segment = &path[(last_slash + 1) as usize..index];
                if !res.is_empty() {
                    res.push('/');
                }
                res.push_str(segment);
                last_segment_length = (index as isize - last_slash - 1) as usize;
            }
            last_slash = index as isize;
            dots = 0;
        } else if code == b'.' && dots != -1 {
            dots += 1;
        } else {
            dots = -1;
        }
        index += 1;
    }
    res
}

pub(crate) fn normalize(path: &str) -> String {
    if path.is_empty() {
        return ".".to_string();
    }
    let absolute = is_absolute(path);
    let trailing = path.ends_with('/');
    let mut res = normalize_string(path, !absolute);
    if res.is_empty() {
        if absolute {
            return "/".to_string();
        }
        return if trailing { "./" } else { "." }.to_string();
    }
    if trailing {
        res.push('/');
    }
    if absolute {
        format!("/{res}")
    } else {
        res
    }
}

pub(crate) fn join(parts: &[&str]) -> String {
    let joined: Vec<&str> = parts.iter().copied().filter(|part| !part.is_empty()).collect();
    if joined.is_empty() {
        return ".".to_string();
    }
    normalize(&joined.join("/"))
}

/// Node `path.posix.resolve`: right-to-left until an absolute part, then the (absolute) process cwd.
pub(crate) fn resolve(parts: &[&str]) -> String {
    let cwd = || std::env::current_dir().map(|dir| dir.to_string_lossy().into_owned()).unwrap_or_else(|_| "/".to_string());
    let mut pending = parts.iter().rev().map(|part| part.to_string());
    let mut resolved = String::new();
    loop {
        let path = pending.next().unwrap_or_else(cwd);
        if path.is_empty() {
            continue;
        }
        resolved = format!("{path}/{resolved}");
        if is_absolute(&path) {
            break;
        }
    }
    format!("/{}", normalize_string(&resolved, false))
}

pub(crate) fn dirname(path: &str) -> String {
    let bytes = path.as_bytes();
    if bytes.is_empty() {
        return ".".to_string();
    }
    let has_root = bytes[0] == b'/';
    let mut end: Option<usize> = None;
    let mut matched_slash = true;
    for index in (1..bytes.len()).rev() {
        if bytes[index] == b'/' {
            if !matched_slash {
                end = Some(index);
                break;
            }
        } else {
            matched_slash = false;
        }
    }
    match end {
        None => if has_root { "/" } else { "." }.to_string(),
        Some(1) if has_root => "//".to_string(),
        Some(end) => path[..end].to_string(),
    }
}

pub(crate) fn basename(path: &str) -> &str {
    let bytes = path.as_bytes();
    let mut start = 0usize;
    let mut end: Option<usize> = None;
    for index in (0..bytes.len()).rev() {
        if bytes[index] == b'/' {
            if end.is_some() {
                start = index + 1;
                break;
            }
        } else if end.is_none() {
            end = Some(index + 1);
        }
    }
    end.map_or("", |end| &path[start..end])
}

// ---------------------------------------------------------------------------------------------
// Environment.

/// Minimal environment: no SSH_ASKPASS/DISPLAY, so ssh can never prompt. SSH_AUTH_SOCK only when
/// the caller is the SSH adapter. `source` looks up the caller's environment (Node `process.env`).
pub fn ssh_environment(with_agent: bool, source: impl Fn(&str) -> Option<String>) -> Vec<(String, String)> {
    let mut env = vec![
        ("PATH".to_string(), "/usr/bin:/bin:/usr/sbin:/sbin".to_string()),
        ("HOME".to_string(), source("HOME").unwrap_or_else(|| "/var/empty".to_string())),
        ("TMPDIR".to_string(), "/tmp".to_string()),
        ("LANG".to_string(), "en_US.UTF-8".to_string()),
        ("SSH_ASKPASS_REQUIRE".to_string(), "never".to_string()),
    ];
    if with_agent {
        if let Some(socket) = source("SSH_AUTH_SOCK").filter(|socket| is_absolute(socket)) {
            env.push(("SSH_AUTH_SOCK".to_string(), socket));
        }
    }
    env
}

// ---------------------------------------------------------------------------------------------
// ssh_config listing.

/// Where ssh_config text comes from; mirrors the TypeScript `SshConfigSource`.
pub trait SshConfigSource {
    fn read(&self, path: &str) -> Option<String>;
    fn list(&self, directory: &str) -> Vec<String>;
}

/// The Control server's file source: regular files only, bounded, never blocking on FIFOs.
pub struct FsConfigSource;

impl SshConfigSource for FsConfigSource {
    fn read(&self, path: &str) -> Option<String> {
        let file = fs::OpenOptions::new().read(true).custom_flags(O_NONBLOCK).open(path).ok()?;
        if !file.metadata().ok()?.is_file() {
            return None;
        }
        let mut buffer = vec![0u8; SSH_CONFIG_LIMITS.bytes + 1];
        let count = file.read_at(&mut buffer, 0).ok()?;
        Some(String::from_utf8_lossy(&buffer[..count]).into_owned())
    }

    fn list(&self, directory: &str) -> Vec<String> {
        match fs::read_dir(directory) {
            Ok(entries) => entries.filter_map(|entry| entry.ok()).map(|entry| entry.file_name().to_string_lossy().into_owned()).collect(),
            Err(_) => Vec::new(),
        }
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct SshConfigAlias {
    pub alias: String,
    pub file: String,
    pub line: usize,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum SkipReason {
    Wildcard,
    Negation,
    Invalid,
}

impl SkipReason {
    pub fn as_str(self) -> &'static str {
        match self {
            SkipReason::Wildcard => "wildcard",
            SkipReason::Negation => "negation",
            SkipReason::Invalid => "invalid",
        }
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct SkippedPattern {
    pub pattern: String,
    pub reason: SkipReason,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct SshConfigListing {
    pub aliases: Vec<SshConfigAlias>,
    pub skipped: Vec<SkippedPattern>,
    pub warnings: Vec<String>,
    pub truncated: bool,
}

/// ssh_config argument splitting: double quotes group, unquoted whitespace separates.
fn tokens(value: &str) -> Vec<String> {
    let mut result = Vec::new();
    let mut current = String::new();
    let (mut quoted, mut started) = (false, false);
    for c in value.chars() {
        if c == '"' {
            quoted = !quoted;
            started = true;
            continue;
        }
        if !quoted && js_space(c) {
            if started {
                result.push(std::mem::take(&mut current));
            }
            started = false;
            continue;
        }
        current.push(c);
        started = true;
    }
    if started {
        result.push(current);
    }
    result
}

/// Glob over one path component: `*` = any run of non-'/' UTF-16 units, `?` = one such unit.
fn glob_match(pattern: &str, name: &str) -> bool {
    let pattern: Vec<u16> = pattern.encode_utf16().collect();
    let name: Vec<u16> = name.encode_utf16().collect();
    let slash = u16::from(b'/');
    let (mut p, mut n) = (0usize, 0usize);
    let mut star: Option<(usize, usize)> = None;
    while n < name.len() {
        if p < pattern.len() && pattern[p] == u16::from(b'*') {
            star = Some((p, n));
            p += 1;
        } else if p < pattern.len() && ((pattern[p] == u16::from(b'?') && name[n] != slash) || pattern[p] == name[n]) {
            p += 1;
            n += 1;
        } else if let Some((star_p, star_n)) = star.filter(|&(_, star_n)| name[star_n] != slash) {
            p = star_p + 1;
            n = star_n + 1;
            star = Some((star_p, star_n + 1));
        } else {
            return false;
        }
    }
    pattern[p..].iter().all(|&unit| unit == u16::from(b'*'))
}

fn has_glob(text: &str) -> bool {
    text.contains(['*', '?'])
}

fn ends_with_ascii_ci(text: &str, suffix: &str) -> bool {
    text.len() >= suffix.len() && text.as_bytes()[text.len() - suffix.len()..].eq_ignore_ascii_case(suffix.as_bytes())
}

fn starts_with_ascii_ci(text: &str, prefix: &str) -> bool {
    text.len() >= prefix.len() && text.as_bytes()[..prefix.len()].eq_ignore_ascii_case(prefix.as_bytes())
}

/// Never parse something that looks like key material, even if an Include points at it.
fn key_file(path: &str) -> bool {
    let name = basename(path);
    starts_with_ascii_ci(name, "id_") || [".pem", ".key", ".ppk"].iter().any(|suffix| ends_with_ascii_ci(name, suffix))
}

fn valid_alias(text: &str) -> bool {
    let bytes = text.as_bytes();
    !bytes.is_empty()
        && bytes.len() <= 63
        && bytes[0].is_ascii_alphanumeric()
        && bytes[1..].iter().all(|&b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'-'))
}

/// `/^([A-Za-z]+)(?:\s*=\s*|\s+)(.*)$/` on a trimmed line.
fn directive(line: &str) -> Option<(&str, &str)> {
    let keyword_end = line.bytes().position(|b| !b.is_ascii_alphabetic()).unwrap_or(line.len());
    if keyword_end == 0 {
        return None;
    }
    let rest = &line[keyword_end..];
    let after_space = rest.trim_start_matches(js_space);
    let value = if let Some(after_equals) = after_space.strip_prefix('=') {
        after_equals.trim_start_matches(js_space)
    } else if after_space.len() < rest.len() {
        after_space
    } else {
        return None;
    };
    dot_star(value).then_some((&line[..keyword_end], value))
}

/// `value.replace(/\s+#.*$/, '')` for a value that already contains no line terminator.
fn strip_comment(value: &str) -> &str {
    let mut chars = value.char_indices().peekable();
    while let Some((index, c)) = chars.next() {
        if !js_space(c) {
            continue;
        }
        while chars.peek().is_some_and(|&(_, next)| js_space(next)) {
            chars.next();
        }
        if chars.peek().is_some_and(|&(_, next)| next == '#') {
            return &value[..index];
        }
    }
    value
}

struct ConfigWalk<'a, S: SshConfigSource + ?Sized> {
    source: &'a S,
    home: &'a str,
    ssh_dir: String,
    listing: SshConfigListing,
    visited: HashSet<String>,
    seen: HashSet<String>,
}

impl<S: SshConfigSource + ?Sized> ConfigWalk<'_, S> {
    fn expand(&mut self, raw: &str) -> Vec<String> {
        let path = if let Some(relative) = raw.strip_prefix("~/") {
            join(&[self.home, relative])
        } else if is_absolute(raw) {
            raw.to_string()
        } else {
            join(&[&self.ssh_dir, raw])
        };
        let directory = dirname(&path);
        if has_glob(&directory) {
            self.listing.warnings.push(format!("디렉터리 와일드카드 Include는 건너뜁니다: {raw}"));
            return Vec::new();
        }
        let name = basename(&path);
        if !has_glob(name) {
            return vec![resolve(&[&path])];
        }
        let mut names: Vec<String> = self.source.list(&directory).into_iter().filter(|entry| glob_match(name, entry)).collect();
        names.sort_by(|left, right| utf16_cmp(left, right));
        names.iter().map(|entry| resolve(&[&directory, entry])).collect()
    }

    fn visit(&mut self, path: &str, depth: usize) {
        if self.listing.truncated {
            return;
        }
        if depth > SSH_CONFIG_LIMITS.depth {
            self.listing.warnings.push(format!("Include 깊이 한도를 넘어 건너뜁니다: {path}"));
            self.listing.truncated = true;
            return;
        }
        if self.visited.contains(path) {
            return;
        }
        if self.visited.len() >= SSH_CONFIG_LIMITS.files {
            self.listing.warnings.push("설정 파일 수 한도에 도달했습니다".to_string());
            self.listing.truncated = true;
            return;
        }
        self.visited.insert(path.to_string());
        if key_file(path) {
            self.listing.warnings.push(format!("키 파일로 보이는 Include는 읽지 않습니다: {}", basename(path)));
            return;
        }
        let Some(text) = self.source.read(path) else {
            if depth > 0 {
                self.listing.warnings.push(format!("Include 파일을 읽지 못했습니다: {path}"));
            }
            return;
        };
        if text.len() > SSH_CONFIG_LIMITS.bytes {
            self.listing.warnings.push(format!("설정 파일이 크기 한도를 넘어 건너뜁니다: {path}"));
            self.listing.truncated = true;
            return;
        }
        if text.contains("PRIVATE KEY-----") {
            self.listing.warnings.push(format!("키 자료가 포함된 파일은 해석하지 않습니다: {}", basename(path)));
            return;
        }
        for (index, raw) in text.split('\n').enumerate() {
            let line = js_trim(raw.strip_suffix('\r').unwrap_or(raw));
            if line.is_empty() || line.starts_with('#') {
                continue;
            }
            let Some((keyword, value)) = directive(line) else { continue };
            let values = tokens(strip_comment(value));
            if keyword.eq_ignore_ascii_case("include") {
                for raw in &values {
                    for child in self.expand(raw) {
                        self.visit(&child, depth + 1);
                    }
                }
                continue;
            }
            if !keyword.eq_ignore_ascii_case("host") {
                continue;
            }
            for pattern in values {
                let reason = if pattern.starts_with('!') {
                    Some(SkipReason::Negation)
                } else if has_glob(&pattern) {
                    Some(SkipReason::Wildcard)
                } else if !valid_alias(&pattern) {
                    Some(SkipReason::Invalid)
                } else {
                    None
                };
                if let Some(reason) = reason {
                    self.listing.skipped.push(SkippedPattern { pattern, reason });
                    continue;
                }
                if self.seen.contains(&pattern) {
                    continue;
                }
                if self.listing.aliases.len() >= SSH_CONFIG_LIMITS.aliases {
                    self.listing.truncated = true;
                    return;
                }
                self.seen.insert(pattern.clone());
                self.listing.aliases.push(SshConfigAlias { alias: pattern, file: path.to_string(), line: index + 1 });
            }
        }
    }
}

/// Lists concrete Host aliases from the host user's ssh_config without connecting or evaluating
/// Match. Wildcards and negations are skipped. Include is followed (relative to ~/.ssh, glob in the
/// last component only) under depth/file/size caps. `entry` defaults to `<home>/.ssh/config`.
pub fn parse_ssh_config<S: SshConfigSource + ?Sized>(source: &S, home: &str, entry: Option<&str>) -> SshConfigListing {
    let ssh_dir = join(&[home, ".ssh"]);
    let entry = entry.map_or_else(|| join(&[home, ".ssh", "config"]), str::to_string);
    let mut walk = ConfigWalk { source, home, ssh_dir, listing: SshConfigListing::default(), visited: HashSet::new(), seen: HashSet::new() };
    walk.visit(&resolve(&[&entry]), 0);
    walk.listing
}

// ---------------------------------------------------------------------------------------------
// ssh -G, host keys, fingerprints.

/// Effective non-secret settings from `ssh -G` output. `port` is JavaScript `Number(...)`.
#[derive(Clone, Debug, PartialEq)]
pub struct SshEffective {
    pub hostname: String,
    pub user: String,
    pub port: f64,
    pub proxy: bool,
    pub host_key_alias: Option<String>,
}

/// Effective non-secret settings from `ssh -G` output (never connects). Identity file paths are not returned.
pub fn parse_ssh_g(output: &str) -> SshEffective {
    let mut values: HashMap<String, String> = HashMap::new();
    for line in output.split('\n') {
        if let Some(at) = line.find(' ') {
            // Same as the original: the presence check uses the raw key, the stored key is lowercased.
            if at > 0 && !values.contains_key(&line[..at]) {
                values.insert(line[..at].to_lowercase(), js_trim(&line[at + 1..]).to_string());
            }
        }
    }
    let proxy = |key: &str| values.get(key).is_some_and(|value| !value.is_empty() && value.to_lowercase() != "none");
    SshEffective {
        hostname: values.get("hostname").cloned().unwrap_or_default(),
        user: values.get("user").cloned().unwrap_or_default(),
        port: js_number(values.get("port").map_or("22", String::as_str)),
        proxy: proxy("proxycommand") || proxy("proxyjump"),
        host_key_alias: values.get("hostkeyalias").cloned(),
    }
}

/// ECMAScript `Number(string)` (StringToNumber).
pub(crate) fn js_number(text: &str) -> f64 {
    let text = js_trim(text);
    if text.is_empty() {
        return 0.0;
    }
    let bytes = text.as_bytes();
    if bytes.len() > 2 && bytes[0] == b'0' {
        let radix_bits = match bytes[1] {
            b'x' | b'X' => 4,
            b'o' | b'O' => 3,
            b'b' | b'B' => 1,
            _ => 0,
        };
        if radix_bits != 0 {
            return power_of_two_radix(&text[2..], radix_bits);
        }
    }
    let (negative, unsigned) = match bytes[0] {
        b'-' => (true, &text[1..]),
        b'+' => (false, &text[1..]),
        _ => (false, text),
    };
    let sign = if negative { -1.0 } else { 1.0 };
    if unsigned == "Infinity" {
        return sign * f64::INFINITY;
    }
    let digits = |s: &str| s.bytes().take_while(u8::is_ascii_digit).count();
    let integer_len = digits(unsigned);
    let mut rest = &unsigned[integer_len..];
    let mut fraction = "";
    if let Some(after_dot) = rest.strip_prefix('.') {
        let fraction_len = digits(after_dot);
        fraction = &after_dot[..fraction_len];
        rest = &after_dot[fraction_len..];
    }
    if integer_len == 0 && fraction.is_empty() {
        return f64::NAN;
    }
    let mut exponent = "0";
    if let Some(after_e) = rest.strip_prefix(['e', 'E']) {
        let unsigned_exponent = after_e.strip_prefix(['+', '-']).unwrap_or(after_e);
        let exponent_len = digits(unsigned_exponent);
        if exponent_len == 0 {
            return f64::NAN;
        }
        exponent = &after_e[..after_e.len() - unsigned_exponent.len() + exponent_len];
        rest = &unsigned_exponent[exponent_len..];
    }
    if !rest.is_empty() {
        return f64::NAN;
    }
    let integer = if integer_len == 0 { "0" } else { &unsigned[..integer_len] };
    let fraction = if fraction.is_empty() { "0" } else { fraction };
    let canonical = format!("{}{integer}.{fraction}e{exponent}", if negative { "-" } else { "" });
    canonical.parse::<f64>().unwrap_or(f64::NAN)
}

/// Correctly rounded value of a binary/octal/hex digit string (empty or invalid digits: NaN).
fn power_of_two_radix(digits: &str, bits_per_digit: u32) -> f64 {
    let radix = 1u32 << bits_per_digit;
    let mut bits: Vec<bool> = Vec::new();
    for c in digits.chars() {
        let Some(value) = c.to_digit(radix) else { return f64::NAN };
        for shift in (0..bits_per_digit).rev() {
            let bit = (value >> shift) & 1 == 1;
            if bit || !bits.is_empty() {
                bits.push(bit);
            }
        }
    }
    let mantissa_bits = bits.len().min(64);
    let mut mantissa = bits[..mantissa_bits].iter().fold(0u64, |acc, &bit| (acc << 1) | u64::from(bit));
    if bits[mantissa_bits..].iter().any(|&bit| bit) {
        // Sticky bit: 64 kept bits leave room below the 54 that matter for round-half-even.
        mantissa |= 1;
    }
    let scale = (bits.len() - mantissa_bits) as i32;
    (mantissa as f64) * 2f64.powi(scale)
}

#[derive(Clone, Debug, PartialEq)]
pub struct HostKey {
    pub key_type: String,
    pub key: String,
    pub fingerprint: String,
    pub revoked: bool,
}

const HOST_KEY_TYPES: [&str; 5] = ["ssh-ed25519", "ecdsa-sha2-nistp256", "ecdsa-sha2-nistp384", "ecdsa-sha2-nistp521", "ssh-rsa"];

fn base64_char(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'+' || b == b'/'
}

/// `/^[A-Za-z0-9+/]+={0,2}$/`
fn base64_key(text: &str) -> bool {
    let body = text.trim_end_matches('=');
    let padding = text.len() - body.len();
    !body.is_empty() && padding <= 2 && body.bytes().all(base64_char)
}

/// Parses known_hosts or ssh-keyscan lines into public keys; markers and hashed host names are tolerated, comments ignored.
pub fn parse_host_keys(output: &str) -> Vec<HostKey> {
    let mut keys = Vec::new();
    for raw in output.split('\n') {
        let line = js_trim(raw);
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let mut parts: Vec<&str> = line.split(js_space).filter(|part| !part.is_empty()).collect();
        let mut revoked = false;
        if parts[0].starts_with('@') {
            revoked = parts[0] == "@revoked";
            if parts[0] == "@cert-authority" {
                continue;
            }
            parts.remove(0);
        }
        let (Some(&key_type), Some(&key)) = (parts.get(1), parts.get(2)) else { continue };
        if !HOST_KEY_TYPES.contains(&key_type) || !base64_key(key) {
            continue;
        }
        keys.push(HostKey { key_type: key_type.to_string(), key: key.to_string(), fingerprint: ssh_fingerprint(key), revoked });
    }
    keys
}

/// Node `Buffer.from(text, 'base64')`: standard and URL-safe alphabets, every other UTF-16 unit
/// truncated to its low byte, non-alphabet bytes skipped, decoding stops at the first '='.
pub(crate) fn node_base64_decode(text: &str) -> Vec<u8> {
    let mut sextets: Vec<u8> = Vec::new();
    for unit in text.encode_utf16() {
        let c = unit as u8;
        let value = match c {
            b'A'..=b'Z' => c - b'A',
            b'a'..=b'z' => c - b'a' + 26,
            b'0'..=b'9' => c - b'0' + 52,
            b'+' | b'-' => 62,
            b'/' | b'_' => 63,
            b'=' => break,
            _ => continue,
        };
        sextets.push(value);
    }
    let mut out = Vec::with_capacity(sextets.len() * 3 / 4);
    let (mut buffer, mut bits) = (0u32, 0u32);
    for sextet in sextets {
        buffer = (buffer << 6) | u32::from(sextet);
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((buffer >> bits) as u8);
            buffer &= (1 << bits) - 1;
        }
    }
    out
}

fn base64_encode(data: &[u8]) -> String {
    const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(data.len().div_ceil(3) * 4);
    for chunk in data.chunks(3) {
        let group = (u32::from(chunk[0]) << 16) | (u32::from(*chunk.get(1).unwrap_or(&0)) << 8) | u32::from(*chunk.get(2).unwrap_or(&0));
        for index in 0..4 {
            if index <= chunk.len() {
                out.push(ALPHABET[(group >> (18 - 6 * index)) as usize & 63] as char);
            } else {
                out.push('=');
            }
        }
    }
    out
}

/// `SHA256:<unpadded base64 of SHA-256(decoded key)>`, exactly as OpenSSH prints it.
pub fn ssh_fingerprint(base64: &str) -> String {
    let digest = sha256(&node_base64_decode(base64));
    format!("SHA256:{}", base64_encode(&digest).trim_end_matches('='))
}

fn sha256(data: &[u8]) -> [u8; 32] {
    const K: [u32; 64] = [
        0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3,
        0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
        0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
        0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
        0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
        0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
    ];
    let mut state: [u32; 8] = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];
    let mut message = data.to_vec();
    message.push(0x80);
    while message.len() % 64 != 56 {
        message.push(0);
    }
    message.extend_from_slice(&((data.len() as u64) * 8).to_be_bytes());
    for block in message.chunks_exact(64) {
        let mut w = [0u32; 64];
        for (index, word) in block.chunks_exact(4).enumerate() {
            w[index] = u32::from_be_bytes([word[0], word[1], word[2], word[3]]);
        }
        for index in 16..64 {
            let s0 = w[index - 15].rotate_right(7) ^ w[index - 15].rotate_right(18) ^ (w[index - 15] >> 3);
            let s1 = w[index - 2].rotate_right(17) ^ w[index - 2].rotate_right(19) ^ (w[index - 2] >> 10);
            w[index] = w[index - 16].wrapping_add(s0).wrapping_add(w[index - 7]).wrapping_add(s1);
        }
        let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut h] = state;
        for index in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let choice = (e & f) ^ (!e & g);
            let t1 = h.wrapping_add(s1).wrapping_add(choice).wrapping_add(K[index]).wrapping_add(w[index]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let majority = (a & b) ^ (a & c) ^ (b & c);
            let t2 = s0.wrapping_add(majority);
            h = g;
            g = f;
            f = e;
            e = d.wrapping_add(t1);
            d = c;
            c = b;
            b = a;
            a = t1.wrapping_add(t2);
        }
        for (slot, value) in state.iter_mut().zip([a, b, c, d, e, f, g, h]) {
            *slot = slot.wrapping_add(value);
        }
    }
    let mut digest = [0u8; 32];
    for (chunk, word) in digest.chunks_exact_mut(4).zip(state) {
        chunk.copy_from_slice(&word.to_be_bytes());
    }
    digest
}

pub fn known_hosts_name(host: &str, port: u16) -> String {
    if port == 22 {
        host.to_string()
    } else {
        format!("[{host}]:{port}")
    }
}

pub fn pinned_host_key_alias(config: &SshHost) -> String {
    format!("agentos-{}", config.alias)
}

pub fn known_hosts_line(config: &SshHost) -> String {
    format!("{} {} {}\n", pinned_host_key_alias(config), config.key_type, config.key_base64)
}

// ---------------------------------------------------------------------------------------------
// Command construction.

/// POSIX single-quote each element so the remote login shell reconstructs exactly this argv; no element is ever interpreted.
pub fn remote_command<S: AsRef<str>>(argv: &[S]) -> String {
    argv.iter().map(|value| format!("'{}'", value.as_ref().replace('\'', "'\\''"))).collect::<Vec<_>>().join(" ")
}

/// Hardened argv for /usr/bin/ssh (no shell). Destination is pinned on the command line, which
/// takes precedence over ssh_config: BatchMode, strict pinned host key in a private known_hosts
/// file, publickey only, no forwarding/proxy/control socket/tty/local command.
/// `connect_timeout_seconds` follows JavaScript `Math.max(1, Math.min(30, Math.floor(x)))`.
pub fn ssh_exec_argv<S: AsRef<str>>(config: &SshHost, known_hosts_file: &str, argv: &[S], connect_timeout_seconds: f64) -> Result<Vec<String>, SshError> {
    if !is_absolute(known_hosts_file) || known_hosts_file.contains(['"', '%', '\0', '\n']) {
        return Err(SshError {
            code: "invalid_input",
            message: "Pinned known_hosts path must be absolute and free of quote, % token or control characters",
        });
    }
    let timeout = if connect_timeout_seconds.is_nan() {
        "NaN".to_string()
    } else {
        (connect_timeout_seconds.floor().clamp(1.0, 30.0) as i64).to_string()
    };
    let host_key_algorithms = if config.key_type == "ssh-rsa" { "rsa-sha2-512,rsa-sha2-256" } else { config.key_type.as_str() };
    let fixed = [
        "BatchMode=yes",
        "StrictHostKeyChecking=yes",
        "PasswordAuthentication=no",
        "KbdInteractiveAuthentication=no",
        "PreferredAuthentications=publickey",
        "PubkeyAuthentication=yes",
        "HostbasedAuthentication=no",
        "GSSAPIAuthentication=no",
        "ClearAllForwardings=yes",
        "ForwardAgent=no",
        "ForwardX11=no",
        "ForwardX11Trusted=no",
        "PermitLocalCommand=no",
        "ProxyCommand=none",
        "ProxyJump=none",
        "ControlMaster=no",
        "ControlPath=none",
        "Tunnel=no",
        "RequestTTY=no",
        "RemoteCommand=none",
        "UpdateHostKeys=no",
        "CheckHostIP=no",
        "VerifyHostKeyDNS=no",
    ];
    let mut options: Vec<String> = fixed.iter().map(|option| option.to_string()).collect();
    options.extend([
        format!("UserKnownHostsFile=\"{known_hosts_file}\""),
        "GlobalKnownHostsFile=/dev/null".to_string(),
        format!("HostKeyAlias={}", pinned_host_key_alias(config)),
        format!("HostKeyAlgorithms={host_key_algorithms}"),
        "KnownHostsCommand=none".to_string(),
        "CanonicalizeHostname=no".to_string(),
        format!("HostName={}", config.host),
        format!("ConnectTimeout={timeout}"),
        "ServerAliveInterval=15".to_string(),
        "ServerAliveCountMax=3".to_string(),
        "LogLevel=ERROR".to_string(),
    ]);
    let mut result: Vec<String> = ["-T", "-n", "-a", "-x", "-k"].iter().map(|flag| flag.to_string()).collect();
    for option in options {
        result.push("-o".to_string());
        result.push(option);
    }
    result.extend([
        "-l".to_string(),
        config.user.clone(),
        "-p".to_string(),
        config.port.to_string(),
        "--".to_string(),
        config.alias.clone(),
        remote_command(argv),
    ]);
    Ok(result)
}

// ---------------------------------------------------------------------------------------------
// Exit-255 classification.

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum SshEffects {
    None,
    Unknown,
}

impl SshEffects {
    pub fn as_str(self) -> &'static str {
        match self {
            SshEffects::None => "none",
            SshEffects::Unknown => "unknown",
        }
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct SshFailure {
    pub code: &'static str,
    pub message: &'static str,
    pub effects: SshEffects,
}

#[derive(Clone, Copy, PartialEq)]
enum Diagnostic {
    HostKeyMismatch,
    AuthFailed,
    ConnectionFailed,
}

/// `prefix .* suffix` anchored on the whole line.
fn framed(line: &str, prefix: &str, suffix: &str) -> bool {
    line.strip_prefix(prefix).and_then(|rest| rest.strip_suffix(suffix)).is_some_and(dot_star)
}

/// `\S+` immediately followed by `literal`; returns what follows the literal.
fn after_run<'a>(text: &'a str, literal: &str) -> Option<&'a str> {
    let run = non_space_run(text);
    if run == 0 {
        return None;
    }
    text[run..].strip_prefix(literal)
}

/// `\S+: ` — the run must end in ':' that is not its only character, then a space.
fn after_colon_run(text: &str) -> Option<&str> {
    let run = non_space_run(text);
    (run >= 2 && text[..run].ends_with(':')).then(|| text[run..].strip_prefix(' ')).flatten()
}

fn host_key_line(line: &str) -> bool {
    const EXACT: [&str; 5] = [
        "Host key verification failed.",
        "IT IS POSSIBLE THAT SOMEONE IS DOING SOMETHING NASTY!",
        "Someone could be eavesdropping on you right now (man-in-the-middle attack)!",
        "It is also possible that a host key has just been changed.",
        "Please contact your system administrator.",
    ];
    const STRICT: &str = " has changed and you have requested strict checking.";
    if !line.is_empty() && line.bytes().all(|b| b == b'@') {
        return true;
    }
    let bytes = line.as_bytes();
    if let (Some(first), Some(last)) = (bytes.iter().position(|&b| b != b'@'), bytes.iter().rposition(|&b| b != b'@')) {
        // `@+ .* @+`: both '@' runs are maximal, each bordered by its own space.
        let suffix_start = last + 1;
        if first > 0 && suffix_start < bytes.len() && first + 2 <= suffix_start && bytes[first] == b' ' && bytes[last] == b' ' && dot_star(&line[first + 1..last]) {
            return true;
        }
    }
    if EXACT.contains(&line) {
        return true;
    }
    if line
        .strip_prefix("The fingerprint for the ")
        .and_then(|rest| rest.strip_suffix(" key sent by the remote host is"))
        .is_some_and(|kind| !kind.is_empty() && non_space_run(kind) == kind.len())
    {
        return true;
    }
    if let Some(rest) = line.strip_prefix("SHA256:") {
        let body = rest.strip_suffix('.').unwrap_or(rest);
        if body.len() == 43 && body.bytes().all(base64_char) {
            return true;
        }
    }
    framed(line, "Add correct host key in ", " to get rid of this message.")
        || line.strip_prefix("Offending ").and_then(|rest| after_run(rest, " key in ")).is_some_and(dot_star)
        || framed(line, "Host key for ", STRICT)
        || line
            .strip_prefix("No ")
            .and_then(|rest| after_run(rest, " host key is known for "))
            .is_some_and(|rest| framed(rest, "", " and you have requested strict checking."))
        || after_run(line, " host key for ").is_some_and(|rest| framed(rest, "", STRICT))
}

/// ASCII case-insensitive `strip_prefix` (a non-unicode `/i` regex folds only ASCII here).
fn strip_prefix_ascii_ci<'a>(text: &'a str, prefix: &str) -> Option<&'a str> {
    starts_with_ascii_ci(text, prefix).then(|| &text[prefix.len()..])
}

fn strip_suffix_ascii_ci<'a>(text: &'a str, suffix: &str) -> Option<&'a str> {
    ends_with_ascii_ci(text, suffix).then(|| &text[..text.len() - suffix.len()])
}

fn auth_line(line: &str) -> bool {
    if let Some(rest) = after_colon_run(line).and_then(|rest| strip_prefix_ascii_ci(rest, "Permission denied (")) {
        if let Some(methods) = rest.strip_suffix(").") {
            if !methods.is_empty() && methods.bytes().all(|b| b.is_ascii_alphabetic() || b == b',' || b == b'-') {
                return true;
            }
        }
    }
    strip_prefix_ascii_ci(line, "Received disconnect from ")
        .and_then(|rest| strip_suffix_ascii_ci(rest, ": Too many authentication failures"))
        .is_some_and(dot_star)
        || strip_prefix_ascii_ci(line, "sign_and_send_pubkey: signing failed for ").is_some_and(dot_star)
        || line.eq_ignore_ascii_case("agent refused operation")
}

fn connection_line(line: &str) -> bool {
    const REASONS: [&str; 6] = ["Connection refused", "Connection timed out", "Operation timed out", "No route to host", "Network is unreachable", "Host is down"];
    if let Some(rest) = line.strip_prefix("ssh: connect to host ").and_then(|rest| after_run(rest, " port ")) {
        let digits = rest.bytes().take_while(u8::is_ascii_digit).count();
        if digits > 0 && rest[digits..].strip_prefix(": ").is_some_and(|reason| REASONS.contains(&reason)) {
            return true;
        }
    }
    line.strip_prefix("ssh: Could not resolve hostname ").and_then(after_colon_run).is_some_and(dot_star)
        || line.strip_prefix("kex_exchange_identification: ").is_some_and(dot_star)
}

fn diagnostic(line: &str) -> Option<Diagnostic> {
    if host_key_line(line) {
        Some(Diagnostic::HostKeyMismatch)
    } else if auth_line(line) {
        Some(Diagnostic::AuthFailed)
    } else if connection_line(line) {
        // Only pre-session failures: a mid-session close may follow remote effects and stays uncertain.
        Some(Diagnostic::ConnectionFailed)
    } else {
        None
    }
}

/// Exit 255 is ssh's own failure code, but remote stderr is merged into the same stream. Effects
/// are "none" only when EVERY non-empty line is a recognised ssh client diagnostic; any other line
/// (possibly remote output) keeps the result uncertain.
pub fn ssh_failure(exit_code: Option<i32>, output: &str) -> Option<SshFailure> {
    if exit_code != Some(255) {
        return None;
    }
    let mut matched = Vec::new();
    let mut all_known = true;
    for raw in output.split('\n') {
        let line = js_trim(raw.strip_suffix('\r').unwrap_or(raw));
        if line.is_empty() {
            continue;
        }
        match diagnostic(line) {
            Some(found) => matched.push(found),
            None => all_known = false,
        }
    }
    let known = if all_known && !matched.is_empty() {
        Some(if matched.contains(&Diagnostic::HostKeyMismatch) {
            Diagnostic::HostKeyMismatch
        } else if matched.contains(&Diagnostic::AuthFailed) {
            Diagnostic::AuthFailed
        } else {
            Diagnostic::ConnectionFailed
        })
    } else {
        None
    };
    Some(match known {
        Some(Diagnostic::HostKeyMismatch) => SshFailure {
            code: "ssh_host_key_mismatch",
            message: "서버의 호스트 키가 소유자가 고정한 지문과 다릅니다. 중간자 공격 가능성이 있어 연결을 거부했습니다. 서버 관리자에게 키 변경을 확인한 뒤 등록을 제거하고 다시 확인하세요.",
            effects: SshEffects::None,
        },
        Some(Diagnostic::AuthFailed) => SshFailure {
            code: "ssh_auth_failed",
            message: concat!("공개 키 인증이 거부되었습니다. ", agent_required!()),
            effects: SshEffects::None,
        },
        Some(Diagnostic::ConnectionFailed) => SshFailure {
            code: "ssh_connection_failed",
            message: "SSH 서버에 연결하지 못했습니다. 주소·포트·네트워크를 확인하세요.",
            effects: SshEffects::None,
        },
        None => SshFailure {
            code: "ssh_exit_255",
            message: "ssh 또는 원격 명령이 255로 종료했습니다. 연결 실패와 원격 효과를 구분할 수 없어 결과가 불확실합니다.",
            effects: SshEffects::Unknown,
        },
    })
}

// ---------------------------------------------------------------------------------------------
// Pinned known_hosts file.

fn random_uuid() -> String {
    let mut bytes = [0u8; 16];
    random_bytes(&mut bytes);
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    let hex: String = bytes.iter().map(|b| format!("{b:02x}")).collect();
    format!("{}-{}-{}-{}-{}", &hex[..8], &hex[8..12], &hex[12..16], &hex[16..20], &hex[20..])
}

/// A private (0700 directory), single-use (0600, exclusive create) known_hosts file holding exactly
/// the pinned public key; removed after `work` returns. A failed write removes the file as well.
pub fn with_pinned_known_hosts<T>(directory: &str, config: &SshHost, work: impl FnOnce(&str) -> T) -> io::Result<T> {
    fs::DirBuilder::new().recursive(true).mode(0o700).create(directory)?;
    fs::set_permissions(directory, fs::Permissions::from_mode(0o700))?;
    let path = join(&[directory, &format!("{}.known_hosts", random_uuid())]);
    let mut file = fs::OpenOptions::new().write(true).create_new(true).mode(0o600).open(&path)?;
    let written = file.write_all(known_hosts_line(config).as_bytes());
    drop(file);
    if let Err(error) = written {
        let _ = fs::remove_file(&path);
        return Err(error);
    }
    let result = work(&path);
    let _ = fs::remove_file(&path);
    Ok(result)
}
