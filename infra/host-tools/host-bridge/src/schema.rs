//! Typed validators for the host bridge wire protocol. Each parser reproduces the accept/reject
//! decision and the parsed output (defaults, trims, URL normalisation, dropped `__proto__` record
//! keys, shape key order) of the zod 4.6.7 schemas in apps/host-bridge/src/{protocol,registry}.ts
//! and packages/contracts/src/remote-hosts.ts. Error texts are not zod's; only three classes are
//! distinguishable, matching what the TypeScript daemon can observe:
//! - `ORIGIN_ERROR`: the AppError('invalid_input') thrown by the browser Origin transform;
//! - `INVALID_URL_ERROR`: the TypeError thrown by `new URL` inside that transform;
//! - anything else: a ZodError. Transform throws escape zod immediately, so they win over any other
//!   issue in the same parse, exactly as in TypeScript.
use crate::json::Json;
use std::fmt;

#[derive(Clone, Debug, PartialEq)]
pub struct SchemaError(pub String);

impl fmt::Display for SchemaError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

pub const ORIGIN_ERROR: &str = "Expected an exact HTTP origin";
pub const INVALID_URL_ERROR: &str = "Invalid URL";

impl SchemaError {
    fn zod(path: &str, reason: &str) -> SchemaError {
        SchemaError(format!("Invalid input at {}: {}", if path.is_empty() { "(root)" } else { path }, reason))
    }

    /// True when TypeScript would have thrown `AppError('invalid_input', ORIGIN_ERROR)`.
    pub fn is_origin_error(&self) -> bool {
        self.0 == ORIGIN_ERROR
    }

    /// True when TypeScript would have thrown `TypeError('Invalid URL')` from the Origin transform.
    pub fn is_invalid_url(&self) -> bool {
        self.0 == INVALID_URL_ERROR
    }
}

type Result<T, E = SchemaError> = std::result::Result<T, E>;
type Members = [(String, Json)];

// ---------------------------------------------------------------------------------------------
// Primitive checks
// ---------------------------------------------------------------------------------------------

fn join(path: &str, key: &str) -> String {
    if path.is_empty() {
        key.to_owned()
    } else {
        format!("{}.{}", path, key)
    }
}

/// `z.object(...).strict()` input: a non-array object without undeclared keys.
fn strict_object<'a>(value: &'a Json, path: &str, keys: &[&str]) -> Result<&'a Members> {
    let members = value.as_object().ok_or_else(|| SchemaError::zod(path, "expected object"))?;
    if let Some((key, _)) = members.iter().find(|(key, _)| !keys.contains(&key.as_str())) {
        return Err(SchemaError::zod(path, &format!("unrecognized key {:?}", key)));
    }
    Ok(members)
}

fn field<'a>(members: &'a Members, key: &str) -> Option<&'a Json> {
    members.iter().find(|(name, _)| name == key).map(|(_, value)| value)
}

fn required<'a>(members: &'a Members, key: &str, path: &str) -> Result<&'a Json> {
    field(members, key).ok_or_else(|| SchemaError::zod(&join(path, key), "required"))
}

fn string<'a>(value: &'a Json, path: &str) -> Result<&'a str> {
    value.as_str().ok_or_else(|| SchemaError::zod(path, "expected string"))
}

/// zod measures string lengths in Unicode code points.
fn length_between<'a>(value: &'a str, min: usize, max: usize, path: &str) -> Result<&'a str> {
    let length = value.chars().count();
    if length < min || length > max {
        return Err(SchemaError::zod(path, &format!("length must be {}..={}", min, max)));
    }
    Ok(value)
}

fn matches<'a>(value: &'a Json, path: &str, test: fn(&str) -> bool) -> Result<&'a str> {
    let text = string(value, path)?;
    if test(text) {
        Ok(text)
    } else {
        Err(SchemaError::zod(path, "invalid format"))
    }
}

fn boolean(value: &Json, path: &str) -> Result<bool> {
    value.as_bool().ok_or_else(|| SchemaError::zod(path, "expected boolean"))
}

/// `z.number()`: finite numbers only.
fn number(value: &Json, path: &str) -> Result<f64> {
    match value {
        Json::Number(number) if number.is_finite() => Ok(*number),
        _ => Err(SchemaError::zod(path, "expected number")),
    }
}

const MAX_SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;

/// `z.number().int()` with an inclusive range; the int check also enforces the safe range.
fn integer(value: &Json, path: &str, min: f64, max: f64) -> Result<u64> {
    let number = number(value, path)?;
    if number.trunc() != number || number.abs() > MAX_SAFE_INTEGER {
        return Err(SchemaError::zod(path, "expected safe integer"));
    }
    if number < min || number > max {
        return Err(SchemaError::zod(path, "integer out of range"));
    }
    // min >= 0 for every caller; -0 converts to 0, which serialises identically.
    Ok(number as u64)
}

fn nonnegative_integer(value: &Json, path: &str) -> Result<u64> {
    integer(value, path, 0.0, MAX_SAFE_INTEGER)
}

fn positive_integer(value: &Json, path: &str) -> Result<u64> {
    integer(value, path, 1.0, MAX_SAFE_INTEGER)
}

fn array<'a>(value: &'a Json, path: &str, min: usize, max: usize) -> Result<&'a [Json]> {
    let items = value.as_array().ok_or_else(|| SchemaError::zod(path, "expected array"))?;
    if items.len() < min || items.len() > max {
        return Err(SchemaError::zod(path, &format!("array length must be {}..={}", min, max)));
    }
    Ok(items)
}

/// `z.record(z.string(), value)`: a non-array object; `__proto__` members are dropped.
fn record<'a>(value: &'a Json, path: &str) -> Result<impl Iterator<Item = &'a (String, Json)>> {
    let members = value.as_object().ok_or_else(|| SchemaError::zod(path, "expected record"))?;
    Ok(members.iter().filter(|(key, _)| key != "__proto__"))
}

fn enumeration<T: Copy>(value: &Json, path: &str, options: &[(&str, T)]) -> Result<T> {
    let text = string(value, path)?;
    options
        .iter()
        .find(|(name, _)| *name == text)
        .map(|(_, option)| *option)
        .ok_or_else(|| SchemaError::zod(path, "invalid enum value"))
}

fn label_of<T: Copy + PartialEq>(value: T, options: &[(&'static str, T)]) -> &'static str {
    options.iter().find(|(_, option)| *option == value).map_or("", |(name, _)| name)
}

fn hex_digit_lower(byte: u8) -> bool {
    byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte)
}

/// `/^[a-f0-9]{64}$/`
pub fn is_hex64(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(hex_digit_lower)
}

/// `z.uuid()`: RFC 9562 versions 1-8 with the RFC variant, plus the nil and max UUIDs.
pub fn is_uuid(value: &str) -> bool {
    if value == "00000000-0000-0000-0000-000000000000" || value == "ffffffff-ffff-ffff-ffff-ffffffffffff" {
        return true;
    }
    let bytes = value.as_bytes();
    bytes.len() == 36
        && bytes.iter().enumerate().all(|(i, byte)| match i {
            8 | 13 | 18 | 23 => *byte == b'-',
            _ => byte.is_ascii_hexdigit(),
        })
        && (b'1'..=b'8').contains(&bytes[14])
        && matches!(bytes[19], b'8' | b'9' | b'a' | b'b' | b'A' | b'B')
}

/// `/^[a-zA-Z0-9_-]{1,100}$/`
fn is_identifier(value: &str) -> bool {
    (1..=100).contains(&value.len()) && value.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

/// `SshAlias`: `/^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$/`
pub fn is_ssh_alias(value: &str) -> bool {
    let bytes = value.as_bytes();
    (1..=63).contains(&bytes.len())
        && bytes[0].is_ascii_alphanumeric()
        && bytes[1..].iter().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'-'))
}

/// `SshUser`: `/^[A-Za-z_][A-Za-z0-9_.-]{0,31}$/`
fn is_ssh_user(value: &str) -> bool {
    let bytes = value.as_bytes();
    (1..=32).contains(&bytes.len())
        && (bytes[0].is_ascii_alphabetic() || bytes[0] == b'_')
        && bytes[1..].iter().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'-'))
}

/// `/^SHA256:[A-Za-z0-9+/]{43}$/`
fn is_ssh_fingerprint(value: &str) -> bool {
    value.strip_prefix("SHA256:").is_some_and(|body| body.len() == 43 && body.bytes().all(is_base64_symbol))
}

fn is_base64_symbol(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || byte == b'+' || byte == b'/'
}

/// `/^[A-Za-z0-9+/]{40,8192}={0,2}$/`
fn is_ssh_key_body(value: &str) -> bool {
    let body = value.trim_end_matches('=');
    value.len() - body.len() <= 2 && (40..=8192).contains(&body.len()) && body.bytes().all(is_base64_symbol)
}

/// `SshHostName` refine: every dot label is `/^(?!-)[A-Za-z0-9-]{1,63}(?<!-)$/`, or an IPv4
/// literal with `(25[0-5]|2[0-4]\d|1?\d?\d)` octets, or `/^[0-9A-Fa-f:]{2,39}$/` with a colon.
fn is_ssh_host_name(value: &str) -> bool {
    let dns = value.split('.').all(|label| {
        let bytes = label.as_bytes();
        (1..=63).contains(&bytes.len())
            && bytes.iter().all(|b| b.is_ascii_alphanumeric() || *b == b'-')
            && bytes[0] != b'-'
            && bytes[bytes.len() - 1] != b'-'
    });
    let octet = |part: &str| {
        let b = part.as_bytes();
        match b.len() {
            1 | 2 => b.iter().all(u8::is_ascii_digit),
            3 => {
                b.iter().all(u8::is_ascii_digit)
                    && (b[0] == b'1' || (b[0] == b'2' && (b[1] <= b'4' || (b[1] == b'5' && b[2] <= b'5'))))
            }
            _ => false,
        }
    };
    let ipv4 = value.split('.').count() == 4 && value.split('.').all(octet);
    let ipv6 = (2..=39).contains(&value.len())
        && value.bytes().all(|b| b.is_ascii_hexdigit() || b == b':')
        && value.contains(':');
    dns || ipv4 || ipv6
}

/// `z.iso.datetime()`: `YYYY-MM-DDTHH:MM:SS[.fraction]Z` with real calendar days (leap years
/// included), no offset and no local form.
pub fn is_iso_datetime(value: &str) -> bool {
    let b = value.as_bytes();
    let digit = |i: usize| b.get(i).is_some_and(u8::is_ascii_digit);
    if b.len() < 20 || !(0..4).all(digit) || b[4] != b'-' || b[7] != b'-' || b[10] != b'T' {
        return false;
    }
    if !digit(5) || !digit(6) || !digit(8) || !digit(9) {
        return false;
    }
    let month = (b[5] - b'0') * 10 + (b[6] - b'0');
    let day = (b[8] - b'0') * 10 + (b[9] - b'0');
    let leap = {
        let (d1, d2, d3, d4) = (b[0] - b'0', b[1] - b'0', b[2] - b'0', b[3] - b'0');
        let tail = d3 * 10 + d4;
        if tail == 0 {
            (d1 * 10 + d2) % 4 == 0
        } else {
            tail % 4 == 0
        }
    };
    let days = match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 if leap => 29,
        2 => 28,
        _ => return false,
    };
    if day == 0 || day > days {
        return false;
    }
    if !digit(11) || !digit(12) || b[13] != b':' || !digit(14) || !digit(15) || b[16] != b':' || !digit(17) || !digit(18) {
        return false;
    }
    let hour = (b[11] - b'0') * 10 + (b[12] - b'0');
    if hour > 23 || b[14] > b'5' || b[17] > b'5' {
        return false;
    }
    let mut i = 19;
    if b[i] == b'.' {
        i += 1;
        let start = i;
        while digit(i) {
            i += 1;
        }
        if i == start {
            return false;
        }
    }
    i + 1 == b.len() && b[i] == b'Z'
}

/// ECMAScript WhiteSpace and LineTerminator, the set `String.prototype.trim` removes.
pub fn is_js_whitespace(c: char) -> bool {
    matches!(
        c,
        '\u{9}' | '\u{a}' | '\u{b}' | '\u{c}' | '\u{d}' | ' ' | '\u{a0}' | '\u{1680}' | '\u{2000}'
            ..='\u{200a}' | '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}'
    )
}

/// `String.prototype.trim`.
pub fn js_trim(value: &str) -> &str {
    value.trim_matches(is_js_whitespace)
}

/// `z.string().url()`: accepted when `URL.canParse(value.trim())`; the output is the trimmed
/// value with every ASCII tab, LF and CR removed.
fn url_string(value: &Json, path: &str) -> Result<String> {
    let trimmed = js_trim(string(value, path)?);
    if !url::can_parse(trimmed) {
        return Err(SchemaError::zod(path, "invalid url"));
    }
    Ok(trimmed.chars().filter(|c| !matches!(c, '\t' | '\n' | '\r')).collect())
}

/// The registry's browser `Origin` transform. Its failures are thrown, not collected.
pub fn exact_http_origin(value: &str) -> Result<String> {
    let parsed = url::parse(value).ok_or_else(|| SchemaError(INVALID_URL_ERROR.to_owned()))?;
    let origin = parsed.origin();
    if !matches!(parsed.scheme.as_str(), "http" | "https")
        || !parsed.username.is_empty()
        || !parsed.password.is_empty()
        || origin != value
    {
        return Err(SchemaError(ORIGIN_ERROR.to_owned()));
    }
    Ok(origin)
}

/// The first Origin transform that would throw while zod walks a ResourceInput value. An array
/// longer than its `.max(30)` is rejected by zod's size precheck before any element runs.
fn origin_throw(resource: &Json) -> Option<SchemaError> {
    if resource.get("kind").and_then(Json::as_str) != Some("browser") {
        return None;
    }
    let origins = resource.get("origins")?.as_array().filter(|origins| origins.len() <= 30)?;
    origins.iter().filter_map(Json::as_str).find_map(|origin| exact_http_origin(origin).err())
}

// ---------------------------------------------------------------------------------------------
// Protocol types
// ---------------------------------------------------------------------------------------------

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ToolId {
    XcodeBuild,
    XcodeTest,
    AppleScriptRun,
    BrowserNavigate,
    BrowserSnapshot,
    BrowserClick,
    BrowserFill,
    SshExec,
}

const TOOL_IDS: [(&str, ToolId); 8] = [
    ("xcode_build", ToolId::XcodeBuild),
    ("xcode_test", ToolId::XcodeTest),
    ("applescript_run", ToolId::AppleScriptRun),
    ("browser_navigate", ToolId::BrowserNavigate),
    ("browser_snapshot", ToolId::BrowserSnapshot),
    ("browser_click", ToolId::BrowserClick),
    ("browser_fill", ToolId::BrowserFill),
    ("ssh_exec", ToolId::SshExec),
];

impl ToolId {
    pub const ALL: [ToolId; 8] = [
        ToolId::XcodeBuild,
        ToolId::XcodeTest,
        ToolId::AppleScriptRun,
        ToolId::BrowserNavigate,
        ToolId::BrowserSnapshot,
        ToolId::BrowserClick,
        ToolId::BrowserFill,
        ToolId::SshExec,
    ];

    pub fn parse(value: &str) -> Option<ToolId> {
        TOOL_IDS.iter().find(|(name, _)| *name == value).map(|(_, id)| *id)
    }

    pub fn as_str(self) -> &'static str {
        label_of(self, &TOOL_IDS)
    }
}

/// Invocation: `{operation_id, run_id, lease_epoch, tool_id, input, input_hash, grant_revision}`.
#[derive(Clone, Debug, PartialEq)]
pub struct Invocation {
    pub operation_id: String,
    pub run_id: String,
    pub lease_epoch: u64,
    pub tool_id: ToolId,
    /// The parsed `z.record` output: input member order, `__proto__` members removed.
    pub input: Vec<(String, Json)>,
    pub input_hash: String,
    pub grant_revision: u64,
}

const INVOCATION_KEYS: [&str; 7] = ["operation_id", "run_id", "lease_epoch", "tool_id", "input", "input_hash", "grant_revision"];

impl Invocation {
    pub fn parse(value: &Json) -> Result<Invocation> {
        Self::parse_at(value, "")
    }

    fn parse_at(value: &Json, path: &str) -> Result<Invocation> {
        let m = strict_object(value, path, &INVOCATION_KEYS)?;
        let at = |key: &str| join(path, key);
        Ok(Invocation {
            operation_id: matches(required(m, "operation_id", path)?, &at("operation_id"), is_uuid)?.to_owned(),
            run_id: matches(required(m, "run_id", path)?, &at("run_id"), is_uuid)?.to_owned(),
            lease_epoch: nonnegative_integer(required(m, "lease_epoch", path)?, &at("lease_epoch"))?,
            tool_id: enumeration(required(m, "tool_id", path)?, &at("tool_id"), &TOOL_IDS)?,
            input: record(required(m, "input", path)?, &at("input"))?.cloned().collect(),
            input_hash: matches(required(m, "input_hash", path)?, &at("input_hash"), is_hex64)?.to_owned(),
            grant_revision: positive_integer(required(m, "grant_revision", path)?, &at("grant_revision"))?,
        })
    }

    pub fn input_json(&self) -> Json {
        Json::Object(self.input.clone())
    }

    pub fn to_json(&self) -> Json {
        Json::object(vec![
            ("operation_id", self.operation_id.as_str().into()),
            ("run_id", self.run_id.as_str().into()),
            ("lease_epoch", self.lease_epoch.into()),
            ("tool_id", self.tool_id.as_str().into()),
            ("input", self.input_json()),
            ("input_hash", self.input_hash.as_str().into()),
            ("grant_revision", self.grant_revision.into()),
        ])
    }
}

/// Authorization returned by the Control callback.
#[derive(Clone, Debug, PartialEq)]
pub struct Authorization {
    pub operation_id: String,
    pub input_hash: String,
    pub grant_revision: u64,
    pub implementation_hash: String,
    pub resource: ResourceConfig,
    pub origins: Vec<String>,
    pub timeout_ms: u64,
    pub max_output_bytes: u64,
}

const AUTHORIZATION_KEYS: [&str; 8] =
    ["operation_id", "input_hash", "grant_revision", "implementationHash", "resource", "origins", "timeoutMs", "maxOutputBytes"];

impl Authorization {
    pub fn parse(value: &Json) -> Result<Authorization> {
        if let Some(error) = value.as_object().and_then(|_| value.get("resource")).and_then(origin_throw) {
            return Err(error);
        }
        let m = strict_object(value, "", &AUTHORIZATION_KEYS)?;
        let origins = array(required(m, "origins", "")?, "origins", 0, usize::MAX)?
            .iter()
            .enumerate()
            .map(|(i, item)| string(item, &format!("origins.{}", i)).map(str::to_owned))
            .collect::<Result<Vec<_>>>()?;
        Ok(Authorization {
            operation_id: matches(required(m, "operation_id", "")?, "operation_id", is_uuid)?.to_owned(),
            input_hash: string(required(m, "input_hash", "")?, "input_hash")?.to_owned(),
            grant_revision: positive_integer(required(m, "grant_revision", "")?, "grant_revision")?,
            implementation_hash: matches(required(m, "implementationHash", "")?, "implementationHash", is_hex64)?.to_owned(),
            resource: ResourceConfig::parse_at(required(m, "resource", "")?, "resource")?,
            origins,
            timeout_ms: positive_integer(required(m, "timeoutMs", "")?, "timeoutMs")?,
            max_output_bytes: positive_integer(required(m, "maxOutputBytes", "")?, "maxOutputBytes")?,
        })
    }

    pub fn to_json(&self) -> Json {
        Json::object(vec![
            ("operation_id", self.operation_id.as_str().into()),
            ("input_hash", self.input_hash.as_str().into()),
            ("grant_revision", self.grant_revision.into()),
            ("implementationHash", self.implementation_hash.as_str().into()),
            ("resource", self.resource.to_json()),
            ("origins", strings(&self.origins)),
            ("timeoutMs", self.timeout_ms.into()),
            ("maxOutputBytes", self.max_output_bytes.into()),
        ])
    }
}

fn strings(values: &[String]) -> Json {
    Json::Array(values.iter().map(|value| value.as_str().into()).collect())
}

#[derive(Clone, Debug, PartialEq)]
pub struct XcodeBuild {
    pub id: String,
    pub scheme: String,
    pub destination: String,
    pub configuration: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ArgumentType {
    String,
    Number,
    Boolean,
}

const ARGUMENT_TYPES: [(&str, ArgumentType); 3] =
    [("string", ArgumentType::String), ("number", ArgumentType::Number), ("boolean", ArgumentType::Boolean)];

impl ArgumentType {
    pub fn as_str(self) -> &'static str {
        label_of(self, &ARGUMENT_TYPES)
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct ScriptArgument {
    pub name: String,
    pub argument_type: ArgumentType,
    /// Allowed values; each is a Json string, number or boolean.
    pub allowed: Option<Vec<Json>>,
    pub max_length: Option<u64>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ConnectionMode {
    OwnerAttached,
    QaProfile,
}

const CONNECTION_MODES: [(&str, ConnectionMode); 2] =
    [("owner-attached", ConnectionMode::OwnerAttached), ("qa-profile", ConnectionMode::QaProfile)];

impl ConnectionMode {
    pub fn as_str(self) -> &'static str {
        label_of(self, &CONNECTION_MODES)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SshSource {
    Config,
    Manual,
}

const SSH_SOURCES: [(&str, SshSource); 2] = [("config", SshSource::Config), ("manual", SshSource::Manual)];

impl SshSource {
    pub fn as_str(self) -> &'static str {
        label_of(self, &SSH_SOURCES)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SshHostKeyType {
    Ed25519,
    EcdsaNistp256,
    EcdsaNistp384,
    EcdsaNistp521,
    Rsa,
}

const SSH_HOST_KEY_TYPES: [(&str, SshHostKeyType); 5] = [
    ("ssh-ed25519", SshHostKeyType::Ed25519),
    ("ecdsa-sha2-nistp256", SshHostKeyType::EcdsaNistp256),
    ("ecdsa-sha2-nistp384", SshHostKeyType::EcdsaNistp384),
    ("ecdsa-sha2-nistp521", SshHostKeyType::EcdsaNistp521),
    ("ssh-rsa", SshHostKeyType::Rsa),
];

impl SshHostKeyType {
    pub fn as_str(self) -> &'static str {
        label_of(self, &SSH_HOST_KEY_TYPES)
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct SshHostKey {
    pub key_type: SshHostKeyType,
    pub key: String,
    pub fingerprint: String,
}

/// `SshHostConfiguration` (kind 'ssh'). `label` holds the trimmed value zod outputs.
#[derive(Clone, Debug, PartialEq)]
pub struct SshHostConfiguration {
    pub alias: String,
    pub label: String,
    pub user: String,
    pub host: String,
    pub port: u16,
    pub source: SshSource,
    pub host_key: SshHostKey,
}

/// `ResourceInput`, discriminated by `kind`.
#[derive(Clone, Debug, PartialEq)]
pub enum ResourceConfig {
    Xcode { root: String, project_path: String, builds: Vec<XcodeBuild> },
    AppleScript { root: String, script_path: String, script_hash: String, arguments: Vec<ScriptArgument> },
    /// `endpoint` is the zod url output (trimmed, tabs/newlines removed); `origins` are exact.
    Browser { endpoint: String, origins: Vec<String>, connection_mode: ConnectionMode },
    Ssh(SshHostConfiguration),
}

impl ResourceConfig {
    pub fn parse(value: &Json) -> Result<ResourceConfig> {
        if let Some(error) = origin_throw(value) {
            return Err(error);
        }
        Self::parse_at(value, "")
    }

    pub fn kind(&self) -> &'static str {
        match self {
            ResourceConfig::Xcode { .. } => "xcode",
            ResourceConfig::AppleScript { .. } => "applescript",
            ResourceConfig::Browser { .. } => "browser",
            ResourceConfig::Ssh(_) => "ssh",
        }
    }

    /// Callers run `origin_throw` first; here every Origin is known not to throw.
    fn parse_at(value: &Json, path: &str) -> Result<ResourceConfig> {
        value.as_object().ok_or_else(|| SchemaError::zod(path, "expected object"))?;
        let at = |key: &str| join(path, key);
        match value.get("kind").and_then(Json::as_str) {
            Some("xcode") => {
                let m = strict_object(value, path, &["kind", "root", "projectPath", "builds"])?;
                let builds = array(required(m, "builds", path)?, &at("builds"), 1, 50)?
                    .iter()
                    .enumerate()
                    .map(|(i, build)| parse_build(build, &format!("{}.{}", at("builds"), i)))
                    .collect::<Result<Vec<_>>>()?;
                Ok(ResourceConfig::Xcode {
                    root: string(required(m, "root", path)?, &at("root"))?.to_owned(),
                    project_path: string(required(m, "projectPath", path)?, &at("projectPath"))?.to_owned(),
                    builds,
                })
            }
            Some("applescript") => {
                let m = strict_object(value, path, &["kind", "root", "scriptPath", "scriptHash", "arguments"])?;
                let arguments = array(required(m, "arguments", path)?, &at("arguments"), 0, 30)?
                    .iter()
                    .enumerate()
                    .map(|(i, argument)| parse_argument(argument, &format!("{}.{}", at("arguments"), i)))
                    .collect::<Result<Vec<_>>>()?;
                Ok(ResourceConfig::AppleScript {
                    root: string(required(m, "root", path)?, &at("root"))?.to_owned(),
                    script_path: string(required(m, "scriptPath", path)?, &at("scriptPath"))?.to_owned(),
                    script_hash: matches(required(m, "scriptHash", path)?, &at("scriptHash"), is_hex64)?.to_owned(),
                    arguments,
                })
            }
            Some("browser") => {
                let m = strict_object(value, path, &["kind", "endpoint", "origins", "connectionMode"])?;
                let origins = array(required(m, "origins", path)?, &at("origins"), 1, 30)?
                    .iter()
                    .enumerate()
                    .map(|(i, origin)| {
                        let text = string(origin, &format!("{}.{}", at("origins"), i))?;
                        exact_http_origin(text)
                    })
                    .collect::<Result<Vec<_>>>()?;
                Ok(ResourceConfig::Browser {
                    endpoint: url_string(required(m, "endpoint", path)?, &at("endpoint"))?,
                    origins,
                    connection_mode: enumeration(required(m, "connectionMode", path)?, &at("connectionMode"), &CONNECTION_MODES)?,
                })
            }
            Some("ssh") => parse_ssh_host(value, path).map(ResourceConfig::Ssh),
            _ => Err(SchemaError::zod(&at("kind"), "no matching discriminator")),
        }
    }

    pub fn to_json(&self) -> Json {
        match self {
            ResourceConfig::Xcode { root, project_path, builds } => Json::object(vec![
                ("kind", "xcode".into()),
                ("root", root.as_str().into()),
                ("projectPath", project_path.as_str().into()),
                (
                    "builds",
                    Json::Array(
                        builds
                            .iter()
                            .map(|build| {
                                Json::object(vec![
                                    ("id", build.id.as_str().into()),
                                    ("scheme", build.scheme.as_str().into()),
                                    ("destination", build.destination.as_str().into()),
                                    ("configuration", build.configuration.as_str().into()),
                                ])
                            })
                            .collect(),
                    ),
                ),
            ]),
            ResourceConfig::AppleScript { root, script_path, script_hash, arguments } => Json::object(vec![
                ("kind", "applescript".into()),
                ("root", root.as_str().into()),
                ("scriptPath", script_path.as_str().into()),
                ("scriptHash", script_hash.as_str().into()),
                (
                    "arguments",
                    Json::Array(
                        arguments
                            .iter()
                            .map(|argument| {
                                let mut members = vec![
                                    ("name", argument.name.as_str().into()),
                                    ("type", argument.argument_type.as_str().into()),
                                ];
                                if let Some(allowed) = &argument.allowed {
                                    members.push(("enum", Json::Array(allowed.clone())));
                                }
                                if let Some(max_length) = argument.max_length {
                                    members.push(("maxLength", max_length.into()));
                                }
                                Json::object(members)
                            })
                            .collect(),
                    ),
                ),
            ]),
            ResourceConfig::Browser { endpoint, origins, connection_mode } => Json::object(vec![
                ("kind", "browser".into()),
                ("endpoint", endpoint.as_str().into()),
                ("origins", strings(origins)),
                ("connectionMode", connection_mode.as_str().into()),
            ]),
            ResourceConfig::Ssh(host) => host.to_json(),
        }
    }
}

fn parse_build(value: &Json, path: &str) -> Result<XcodeBuild> {
    let m = strict_object(value, path, &["id", "scheme", "destination", "configuration"])?;
    let at = |key: &str| join(path, key);
    let text = |key: &str, max: usize| -> Result<String> {
        Ok(length_between(string(required(m, key, path)?, &at(key))?, 1, max, &at(key))?.to_owned())
    };
    Ok(XcodeBuild {
        id: matches(required(m, "id", path)?, &at("id"), is_identifier)?.to_owned(),
        scheme: text("scheme", 200)?,
        destination: text("destination", 500)?,
        configuration: text("configuration", 100)?,
    })
}

fn parse_argument(value: &Json, path: &str) -> Result<ScriptArgument> {
    let m = strict_object(value, path, &["name", "type", "enum", "maxLength"])?;
    let at = |key: &str| join(path, key);
    let allowed = match field(m, "enum") {
        None => None,
        Some(values) => Some(
            array(values, &at("enum"), 0, usize::MAX)?
                .iter()
                .enumerate()
                .map(|(i, item)| match item {
                    Json::String(_) | Json::Bool(_) => Ok(item.clone()),
                    Json::Number(n) if n.is_finite() => Ok(item.clone()),
                    _ => Err(SchemaError::zod(&format!("{}.{}", at("enum"), i), "expected string, number or boolean")),
                })
                .collect::<Result<Vec<_>>>()?,
        ),
    };
    Ok(ScriptArgument {
        name: matches(required(m, "name", path)?, &at("name"), is_identifier)?.to_owned(),
        argument_type: enumeration(required(m, "type", path)?, &at("type"), &ARGUMENT_TYPES)?,
        allowed,
        max_length: field(m, "maxLength").map(|v| integer(v, &at("maxLength"), 1.0, 10_000.0)).transpose()?,
    })
}

fn parse_ssh_host(value: &Json, path: &str) -> Result<SshHostConfiguration> {
    let m = strict_object(value, path, &["kind", "alias", "label", "user", "host", "port", "source", "hostKey"])?;
    let at = |key: &str| join(path, key);
    let label = js_trim(string(required(m, "label", path)?, &at("label"))?);
    let host = string(required(m, "host", path)?, &at("host"))?;
    length_between(host, 1, 253, &at("host"))?;
    if !is_ssh_host_name(host) {
        return Err(SchemaError::zod(&at("host"), "invalid host name"));
    }
    let key_path = at("hostKey");
    let k = strict_object(required(m, "hostKey", path)?, &key_path, &["type", "key", "fingerprint"])?;
    let key_at = |key: &str| join(&key_path, key);
    Ok(SshHostConfiguration {
        alias: matches(required(m, "alias", path)?, &at("alias"), is_ssh_alias)?.to_owned(),
        label: length_between(label, 1, 100, &at("label"))?.to_owned(),
        user: matches(required(m, "user", path)?, &at("user"), is_ssh_user)?.to_owned(),
        host: host.to_owned(),
        port: integer(required(m, "port", path)?, &at("port"), 1.0, 65535.0)? as u16,
        source: enumeration(required(m, "source", path)?, &at("source"), &SSH_SOURCES)?,
        host_key: SshHostKey {
            key_type: enumeration(required(k, "type", &key_path)?, &key_at("type"), &SSH_HOST_KEY_TYPES)?,
            key: matches(required(k, "key", &key_path)?, &key_at("key"), is_ssh_key_body)?.to_owned(),
            fingerprint: matches(required(k, "fingerprint", &key_path)?, &key_at("fingerprint"), is_ssh_fingerprint)?.to_owned(),
        },
    })
}

impl SshHostConfiguration {
    pub fn to_json(&self) -> Json {
        Json::object(vec![
            ("kind", "ssh".into()),
            ("alias", self.alias.as_str().into()),
            ("label", self.label.as_str().into()),
            ("user", self.user.as_str().into()),
            ("host", self.host.as_str().into()),
            ("port", u64::from(self.port).into()),
            ("source", self.source.as_str().into()),
            (
                "hostKey",
                Json::object(vec![
                    ("type", self.host_key.key_type.as_str().into()),
                    ("key", self.host_key.key.as_str().into()),
                    ("fingerprint", self.host_key.fingerprint.as_str().into()),
                ]),
            ),
        ])
    }
}

pub const SSH_EXEC_DEFAULT_TIMEOUT: u64 = 30_000;
pub const SSH_EXEC_MAX_TIMEOUT: u64 = 120_000;
pub const SSH_EXEC_DEFAULT_OUTPUT: u64 = 64 * 1024;
pub const SSH_EXEC_MAX_OUTPUT: u64 = 1024 * 1024;

/// `SshExecInput` with defaults applied.
#[derive(Clone, Debug, PartialEq)]
pub struct SshExecInput {
    pub alias: String,
    pub argv: Vec<String>,
    pub timeout_ms: u64,
    pub max_output: u64,
}

impl SshExecInput {
    pub fn parse(value: &Json) -> Result<SshExecInput> {
        let m = strict_object(value, "", &["alias", "argv", "timeoutMs", "maxOutput"])?;
        let argv = array(required(m, "argv", "")?, "argv", 1, 64)?
            .iter()
            .enumerate()
            .map(|(i, item)| {
                let at = format!("argv.{}", i);
                let text = length_between(string(item, &at)?, 1, 4096, &at)?;
                if text.contains('\0') {
                    return Err(SchemaError::zod(&at, "NUL is not allowed"));
                }
                Ok(text.to_owned())
            })
            .collect::<Result<Vec<_>>>()?;
        if argv.iter().map(String::len).sum::<usize>() > 12_000 {
            return Err(SchemaError::zod("argv", "argv is too large"));
        }
        Ok(SshExecInput {
            alias: matches(required(m, "alias", "")?, "alias", is_ssh_alias)?.to_owned(),
            argv,
            timeout_ms: field(m, "timeoutMs")
                .map(|v| integer(v, "timeoutMs", 1000.0, SSH_EXEC_MAX_TIMEOUT as f64))
                .transpose()?
                .unwrap_or(SSH_EXEC_DEFAULT_TIMEOUT),
            max_output: field(m, "maxOutput")
                .map(|v| integer(v, "maxOutput", 1024.0, SSH_EXEC_MAX_OUTPUT as f64))
                .transpose()?
                .unwrap_or(SSH_EXEC_DEFAULT_OUTPUT),
        })
    }

    pub fn to_json(&self) -> Json {
        Json::object(vec![
            ("alias", self.alias.as_str().into()),
            ("argv", strings(&self.argv)),
            ("timeoutMs", self.timeout_ms.into()),
            ("maxOutput", self.max_output.into()),
        ])
    }
}

/// `parseInput(toolId, input)`: the zod output object (shape key order, defaults applied).
pub fn parse_input(tool_id: ToolId, input: &Json) -> Result<Json> {
    let target = |extra: &[&str]| -> Result<Vec<(&'static str, Json)>> {
        let mut keys = vec!["browser_id", "target_id"];
        keys.extend_from_slice(extra);
        let m = strict_object(input, "", &keys)?;
        let target_id = length_between(string(required(m, "target_id", "")?, "target_id")?, 1, 200, "target_id")?;
        Ok(vec![
            ("browser_id", matches(required(m, "browser_id", "")?, "browser_id", is_uuid)?.into()),
            ("target_id", target_id.into()),
        ])
    };
    let selector = |m: &Members| -> Result<Json> {
        Ok(length_between(string(required(m, "selector", "")?, "selector")?, 1, 2000, "selector")?.into())
    };
    match tool_id {
        ToolId::XcodeBuild | ToolId::XcodeTest => {
            let m = strict_object(input, "", &["project_id", "build_config_id"])?;
            Ok(Json::object(vec![
                ("project_id", matches(required(m, "project_id", "")?, "project_id", is_uuid)?.into()),
                ("build_config_id", matches(required(m, "build_config_id", "")?, "build_config_id", is_identifier)?.into()),
            ]))
        }
        ToolId::AppleScriptRun => {
            let m = strict_object(input, "", &["workflow_id", "args"])?;
            let workflow_id = matches(required(m, "workflow_id", "")?, "workflow_id", is_uuid)?;
            let args = record(required(m, "args", "")?, "args")?
                .map(|(key, value)| {
                    let at = join("args", key);
                    match value {
                        Json::String(text) => length_between(text, 0, 10_000, &at).map(|_| ()),
                        Json::Number(n) if n.is_finite() => Ok(()),
                        Json::Bool(_) => Ok(()),
                        _ => Err(SchemaError::zod(&at, "expected string, number or boolean")),
                    }
                    .map(|()| (key.clone(), value.clone()))
                })
                .collect::<Result<Vec<_>>>()?;
            Ok(Json::object(vec![("workflow_id", workflow_id.into()), ("args", Json::Object(args))]))
        }
        ToolId::BrowserNavigate => {
            let mut out = target(&["url"])?;
            let m = input.as_object().unwrap_or_default();
            let url = url_string(required(m, "url", "")?, "url")?;
            length_between(&url, 0, 10_000, "url")?;
            out.push(("url", url.into()));
            Ok(Json::object(out))
        }
        ToolId::BrowserSnapshot => Ok(Json::object(target(&[])?)),
        ToolId::BrowserClick => {
            let mut out = target(&["selector"])?;
            out.push(("selector", selector(input.as_object().unwrap_or_default())?));
            Ok(Json::object(out))
        }
        ToolId::BrowserFill => {
            let mut out = target(&["selector", "text"])?;
            let m = input.as_object().unwrap_or_default();
            out.push(("selector", selector(m)?));
            out.push(("text", length_between(string(required(m, "text", "")?, "text")?, 0, 100_000, "text")?.into()));
            Ok(Json::object(out))
        }
        ToolId::SshExec => SshExecInput::parse(input).map(|parsed| parsed.to_json()),
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RecordState {
    Pending,
    Running,
    Cancelling,
    Succeeded,
    Failed,
    Cancelled,
    Interrupted,
    Uncertain,
}

const RECORD_STATES: [(&str, RecordState); 8] = [
    ("pending", RecordState::Pending),
    ("running", RecordState::Running),
    ("cancelling", RecordState::Cancelling),
    ("succeeded", RecordState::Succeeded),
    ("failed", RecordState::Failed),
    ("cancelled", RecordState::Cancelled),
    ("interrupted", RecordState::Interrupted),
    ("uncertain", RecordState::Uncertain),
];

impl RecordState {
    pub fn as_str(self) -> &'static str {
        label_of(self, &RECORD_STATES)
    }

    /// pending, running and cancelling: the states recovery turns into `uncertain`.
    pub fn is_running(self) -> bool {
        matches!(self, RecordState::Pending | RecordState::Running | RecordState::Cancelling)
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct RecordError {
    pub code: String,
    pub message: String,
}

/// Journal record (`BridgeRecordSchema`).
#[derive(Clone, Debug, PartialEq)]
pub struct BridgeRecord {
    pub invocation: Invocation,
    pub identity: String,
    pub state: RecordState,
    pub process_group_id: Option<u64>,
    pub started_at: Option<String>,
    pub completed_at: Option<String>,
    pub result: Option<Json>,
    pub error: Option<RecordError>,
    pub uncertain_effects: bool,
    pub quiescent: bool,
}

const RECORD_KEYS: [&str; 10] = [
    "invocation",
    "identity",
    "state",
    "processGroupId",
    "startedAt",
    "completedAt",
    "result",
    "error",
    "uncertainEffects",
    "quiescent",
];

impl BridgeRecord {
    pub fn parse(value: &Json) -> Result<BridgeRecord> {
        let m = strict_object(value, "", &RECORD_KEYS)?;
        let datetime = |key: &str| field(m, key).map(|v| matches(v, key, is_iso_datetime).map(str::to_owned)).transpose();
        let error = match field(m, "error") {
            None => None,
            Some(error) => {
                let e = strict_object(error, "error", &["code", "message"])?;
                Some(RecordError {
                    code: string(required(e, "code", "error")?, "error.code")?.to_owned(),
                    message: string(required(e, "message", "error")?, "error.message")?.to_owned(),
                })
            }
        };
        Ok(BridgeRecord {
            invocation: Invocation::parse_at(required(m, "invocation", "")?, "invocation")?,
            identity: matches(required(m, "identity", "")?, "identity", is_hex64)?.to_owned(),
            state: enumeration(required(m, "state", "")?, "state", &RECORD_STATES)?,
            process_group_id: field(m, "processGroupId").map(|v| positive_integer(v, "processGroupId")).transpose()?,
            started_at: datetime("startedAt")?,
            completed_at: datetime("completedAt")?,
            result: field(m, "result").cloned(),
            error,
            uncertain_effects: boolean(required(m, "uncertainEffects", "")?, "uncertainEffects")?,
            quiescent: boolean(required(m, "quiescent", "")?, "quiescent")?,
        })
    }

    /// Field order: invocation, identity, state, processGroupId?, startedAt?, completedAt?,
    /// result?, error?, uncertainEffects, quiescent.
    pub fn to_json(&self) -> Json {
        let mut members = vec![
            ("invocation", self.invocation.to_json()),
            ("identity", self.identity.as_str().into()),
            ("state", self.state.as_str().into()),
        ];
        if let Some(pgid) = self.process_group_id {
            members.push(("processGroupId", pgid.into()));
        }
        if let Some(started) = &self.started_at {
            members.push(("startedAt", started.as_str().into()));
        }
        if let Some(completed) = &self.completed_at {
            members.push(("completedAt", completed.as_str().into()));
        }
        if let Some(result) = &self.result {
            members.push(("result", result.clone()));
        }
        if let Some(error) = &self.error {
            members.push((
                "error",
                Json::object(vec![("code", error.code.as_str().into()), ("message", error.message.as_str().into())]),
            ));
        }
        members.push(("uncertainEffects", self.uncertain_effects.into()));
        members.push(("quiescent", self.quiescent.into()));
        Json::object(members)
    }
}

/// `/status` body.
#[derive(Clone, Debug, PartialEq)]
pub struct StatusRequest {
    pub operation_id: String,
}

impl StatusRequest {
    pub fn parse(value: &Json) -> Result<StatusRequest> {
        let m = strict_object(value, "", &["operation_id"])?;
        Ok(StatusRequest { operation_id: matches(required(m, "operation_id", "")?, "operation_id", is_uuid)?.to_owned() })
    }
}

/// `/cancel` body.
#[derive(Clone, Debug, PartialEq)]
pub struct CancelRequest {
    pub operation_id: String,
    pub run_id: String,
    pub lease_epoch: u64,
}

impl CancelRequest {
    pub fn parse(value: &Json) -> Result<CancelRequest> {
        let m = strict_object(value, "", &["operation_id", "run_id", "lease_epoch"])?;
        Ok(CancelRequest {
            operation_id: matches(required(m, "operation_id", "")?, "operation_id", is_uuid)?.to_owned(),
            run_id: matches(required(m, "run_id", "")?, "run_id", is_uuid)?.to_owned(),
            lease_epoch: nonnegative_integer(required(m, "lease_epoch", "")?, "lease_epoch")?,
        })
    }
}

// ---------------------------------------------------------------------------------------------
// WHATWG URL
// ---------------------------------------------------------------------------------------------

/// The WHATWG URL parser (no base URL), sufficient to reproduce Node's `URL.canParse`, `origin`,
/// `protocol`, `username`, `password`, `hostname`, `port`, `search` and `hash`.
///
/// Documented deviation: IDNA (UTS #46) for non-ASCII hosts is approximated without the Unicode
/// data tables: lowercase mapping, the ignored/dot/fullwidth/space mappings, noncharacters, private
/// use, controls, tags and unassigned planes are handled; Bidi/joiner checks use a reduced
/// character classification. ASCII hosts are exact (they are only lowercased, as in Node).
///
/// URL ACCEPTANCE GAP (fails open): unassigned code points inside assigned blocks (e.g. U+0378,
/// U+0530, U+05FF) are accepted here but rejected by Node, so `z.string().url()` fields (the browser
/// `endpoint`, `browser_navigate.url`) accept host names TypeScript rejects. Compatibility mappings
/// (e.g. U+FB01 -> "fi") also produce a different `hostname`. Exact Origin checks are unaffected:
/// a non-ASCII host never equals its serialized origin, so it is always rejected there.
pub mod url {
    use std::fmt::Write;

    #[derive(Clone, Debug, PartialEq)]
    pub enum Host {
        Domain(String),
        Ipv4(u32),
        Ipv6([u16; 8]),
        Opaque(String),
    }

    #[derive(Clone, Debug, PartialEq)]
    pub struct Url {
        /// Lowercase scheme without ':'.
        pub scheme: String,
        /// Percent-encoded, as `URL.username` / `URL.password` report them.
        pub username: String,
        pub password: String,
        pub host: Option<Host>,
        /// `None` when absent or equal to the scheme's default port.
        pub port: Option<u16>,
        /// Path text before '?' / '#' (C0-control percent-encoded, not normalised).
        pub path: String,
        pub query: Option<String>,
        pub fragment: Option<String>,
    }

    pub fn can_parse(input: &str) -> bool {
        parse(input).is_some()
    }

    fn special_port(scheme: &str) -> Option<Option<u16>> {
        match scheme {
            "ftp" => Some(Some(21)),
            "http" | "ws" => Some(Some(80)),
            "https" | "wss" => Some(Some(443)),
            "file" => Some(None),
            _ => None,
        }
    }

    impl Url {
        pub fn is_special(&self) -> bool {
            special_port(&self.scheme).is_some()
        }

        /// `URL.protocol`.
        pub fn protocol(&self) -> String {
            format!("{}:", self.scheme)
        }

        /// `URL.hostname`.
        pub fn hostname(&self) -> String {
            self.host.as_ref().map_or_else(String::new, serialize_host)
        }

        /// `URL.port`.
        pub fn port_string(&self) -> String {
            self.port.map_or_else(String::new, |port| port.to_string())
        }

        /// `URL.search`.
        pub fn search(&self) -> String {
            match &self.query {
                Some(query) if !query.is_empty() => format!("?{}", query),
                _ => String::new(),
            }
        }

        /// `URL.hash`.
        pub fn hash(&self) -> String {
            match &self.fragment {
                Some(fragment) if !fragment.is_empty() => format!("#{}", fragment),
                _ => String::new(),
            }
        }

        /// `URL.origin` (ASCII serialization; "null" for opaque origins).
        pub fn origin(&self) -> String {
            match self.scheme.as_str() {
                "http" | "https" | "ws" | "wss" | "ftp" => {
                    let mut out = format!("{}://{}", self.scheme, self.hostname());
                    if let Some(port) = self.port {
                        let _ = write!(out, ":{}", port);
                    }
                    out
                }
                "blob" => match parse(&self.path) {
                    Some(inner) if matches!(inner.scheme.as_str(), "http" | "https") => inner.origin(),
                    _ => "null".to_owned(),
                },
                _ => "null".to_owned(),
            }
        }
    }

    pub fn serialize_host(host: &Host) -> String {
        match host {
            Host::Domain(domain) | Host::Opaque(domain) => domain.clone(),
            Host::Ipv4(address) => {
                let [a, b, c, d] = address.to_be_bytes();
                format!("{}.{}.{}.{}", a, b, c, d)
            }
            Host::Ipv6(pieces) => {
                // Compress the first longest run of two or more zero pieces.
                let (mut best, mut best_len, mut i) = (None, 1, 0);
                while i < 8 {
                    if pieces[i] == 0 {
                        let start = i;
                        while i < 8 && pieces[i] == 0 {
                            i += 1;
                        }
                        if i - start > best_len {
                            best = Some(start);
                            best_len = i - start;
                        }
                    } else {
                        i += 1;
                    }
                }
                let mut out = String::from("[");
                let mut i = 0;
                while i < 8 {
                    if Some(i) == best {
                        out.push_str(if i == 0 { "::" } else { ":" });
                        i += best_len;
                        continue;
                    }
                    let _ = write!(out, "{:x}", pieces[i]);
                    if i < 7 {
                        out.push(':');
                    }
                    i += 1;
                }
                out.push(']');
                out
            }
        }
    }

    fn is_c0_control_encoded(c: char) -> bool {
        c < ' ' || c > '~'
    }

    fn percent_encode(chars: &[char], set: fn(char) -> bool) -> String {
        let mut out = String::new();
        let mut buffer = [0u8; 4];
        for &c in chars {
            if set(c) {
                for byte in c.encode_utf8(&mut buffer).bytes() {
                    let _ = write!(out, "%{:02X}", byte);
                }
            } else {
                out.push(c);
            }
        }
        out
    }

    fn userinfo_set(c: char) -> bool {
        is_c0_control_encoded(c) || " \"#<>?`{}/:;=@[\\]^|".contains(c)
    }

    fn special_query_set(c: char) -> bool {
        is_c0_control_encoded(c) || " \"#<>'".contains(c)
    }

    fn query_set(c: char) -> bool {
        is_c0_control_encoded(c) || " \"#<>".contains(c)
    }

    fn fragment_set(c: char) -> bool {
        is_c0_control_encoded(c) || " \"<>`".contains(c)
    }

    fn forbidden_host(c: char) -> bool {
        matches!(c, '\0' | '\t' | '\n' | '\r' | ' ' | '#' | '/' | ':' | '<' | '>' | '?' | '@' | '[' | '\\' | ']' | '^' | '|')
    }

    fn forbidden_domain(c: char) -> bool {
        forbidden_host(c) || c <= '\u{1f}' || c == '%' || c == '\u{7f}'
    }

    pub fn parse(input: &str) -> Option<Url> {
        let trimmed = input.trim_matches(|c: char| c <= ' ');
        let chars: Vec<char> = trimmed.chars().filter(|c| !matches!(c, '\t' | '\n' | '\r')).collect();
        if !chars.first()?.is_ascii_alphabetic() {
            return None;
        }
        let end = chars.iter().position(|c| !(c.is_ascii_alphanumeric() || matches!(c, '+' | '-' | '.')))?;
        if chars[end] != ':' {
            return None;
        }
        let scheme: String = chars[..end].iter().map(char::to_ascii_lowercase).collect();
        let rest = &chars[end + 1..];
        let special = special_port(&scheme).is_some();
        let mut url = Url {
            scheme,
            username: String::new(),
            password: String::new(),
            host: None,
            port: None,
            path: String::new(),
            query: None,
            fragment: None,
        };
        let tail: &[char] = if url.scheme == "file" {
            url.host = Some(Host::Domain(String::new()));
            parse_file_host(&mut url, rest)?
        } else if special {
            let skip = rest.iter().take_while(|c| matches!(c, '/' | '\\')).count();
            parse_authority(&mut url, &rest[skip..], true)?
        } else if rest.starts_with(&['/', '/']) {
            parse_authority(&mut url, &rest[2..], false)?
        } else {
            rest
        };
        split_path_query_fragment(&mut url, tail, special);
        Some(url)
    }

    /// file state through file host state; returns the remaining path/query/fragment input.
    fn parse_file_host<'a>(url: &mut Url, rest: &'a [char]) -> Option<&'a [char]> {
        let slash = |c: Option<&char>| matches!(c, Some('/' | '\\'));
        if !(slash(rest.first()) && slash(rest.get(1))) {
            return Some(rest);
        }
        let input = &rest[2..];
        let end = input.iter().position(|c| matches!(c, '/' | '\\' | '?' | '#')).unwrap_or(input.len());
        let buffer = &input[..end];
        let drive = buffer.len() == 2 && buffer[0].is_ascii_alphabetic() && matches!(buffer[1], ':' | '|');
        if drive || buffer.is_empty() {
            // A drive letter stays in the path; the host remains empty.
            return Some(if drive { input } else { &input[end..] });
        }
        let host = parse_host(buffer, false)?;
        url.host = Some(match host {
            Host::Domain(domain) if domain == "localhost" => Host::Domain(String::new()),
            other => other,
        });
        Some(&input[end..])
    }

    /// authority, host and port states; returns the remaining path/query/fragment input.
    fn parse_authority<'a>(url: &mut Url, input: &'a [char], special: bool) -> Option<&'a [char]> {
        let end = input
            .iter()
            .position(|c| matches!(c, '/' | '?' | '#') || (special && *c == '\\'))
            .unwrap_or(input.len());
        let authority = &input[..end];
        let host_start = match authority.iter().rposition(|c| *c == '@') {
            Some(at) => {
                let userinfo = &authority[..at];
                match userinfo.iter().position(|c| *c == ':') {
                    Some(colon) => {
                        url.username = percent_encode(&userinfo[..colon], userinfo_set);
                        url.password = percent_encode(&userinfo[colon + 1..], userinfo_set);
                    }
                    None => url.username = percent_encode(userinfo, userinfo_set),
                }
                if at + 1 == authority.len() {
                    return None;
                }
                at + 1
            }
            None => 0,
        };
        let host_port = &authority[host_start..];
        let mut inside_brackets = false;
        let mut colon = None;
        for (i, c) in host_port.iter().enumerate() {
            match c {
                '[' => inside_brackets = true,
                ']' => inside_brackets = false,
                ':' if !inside_brackets => {
                    colon = Some(i);
                    break;
                }
                _ => {}
            }
        }
        let (host, port) = match colon {
            Some(i) => (&host_port[..i], Some(&host_port[i + 1..])),
            None => (host_port, None),
        };
        if host.is_empty() && (special || port.is_some()) {
            return None;
        }
        url.host = Some(parse_host(host, !special)?);
        if let Some(digits) = port {
            if !digits.iter().all(char::is_ascii_digit) {
                return None;
            }
            if !digits.is_empty() {
                let value = digits.iter().fold(0u32, |acc, d| acc.saturating_mul(10).saturating_add(*d as u32 - '0' as u32));
                if value > 65535 {
                    return None;
                }
                let value = value as u16;
                url.port = (special_port(&url.scheme).flatten() != Some(value)).then_some(value);
            }
        }
        Some(&input[end..])
    }

    fn split_path_query_fragment(url: &mut Url, tail: &[char], special: bool) {
        let hash = tail.iter().position(|c| *c == '#');
        let before_hash = &tail[..hash.unwrap_or(tail.len())];
        let question = before_hash.iter().position(|c| *c == '?');
        url.path = percent_encode(&before_hash[..question.unwrap_or(before_hash.len())], is_c0_control_encoded);
        if let Some(q) = question {
            url.query = Some(percent_encode(&before_hash[q + 1..], if special { special_query_set } else { query_set }));
        }
        if let Some(h) = hash {
            url.fragment = Some(percent_encode(&tail[h + 1..], fragment_set));
        }
    }

    fn parse_host(input: &[char], opaque: bool) -> Option<Host> {
        if input.first() == Some(&'[') {
            if input.len() < 2 || input.last() != Some(&']') {
                return None;
            }
            return parse_ipv6(&input[1..input.len() - 1]).map(Host::Ipv6);
        }
        if opaque {
            if input.iter().any(|c| forbidden_host(*c)) {
                return None;
            }
            return Some(Host::Opaque(percent_encode(input, is_c0_control_encoded)));
        }
        let text: String = input.iter().collect();
        let decoded = String::from_utf8_lossy(&percent_decode(text.as_bytes())).into_owned();
        let ascii = super::idna::domain_to_ascii(&decoded)?;
        if ascii.chars().any(forbidden_domain) {
            return None;
        }
        if ends_in_number(&ascii) {
            return parse_ipv4(&ascii).map(Host::Ipv4);
        }
        Some(Host::Domain(ascii))
    }

    fn percent_decode(bytes: &[u8]) -> Vec<u8> {
        let mut out = Vec::with_capacity(bytes.len());
        let mut i = 0;
        while i < bytes.len() {
            if bytes[i] == b'%' && i + 2 < bytes.len() {
                let hex = |b: u8| (b as char).to_digit(16);
                if let (Some(high), Some(low)) = (hex(bytes[i + 1]), hex(bytes[i + 2])) {
                    out.push((high * 16 + low) as u8);
                    i += 3;
                    continue;
                }
            }
            out.push(bytes[i]);
            i += 1;
        }
        out
    }

    fn ends_in_number(domain: &str) -> bool {
        let mut parts: Vec<&str> = domain.split('.').collect();
        if parts.last() == Some(&"") {
            if parts.len() == 1 {
                return false;
            }
            parts.pop();
        }
        let last = parts.last().copied().unwrap_or("");
        (!last.is_empty() && last.bytes().all(|b| b.is_ascii_digit())) || ipv4_number(last).is_some()
    }

    fn ipv4_number(part: &str) -> Option<u64> {
        if part.is_empty() {
            return None;
        }
        let (digits, radix) = if let Some(hex) = part.strip_prefix("0x").or_else(|| part.strip_prefix("0X")) {
            (hex, 16)
        } else if part.len() >= 2 && part.starts_with('0') {
            (&part[1..], 8)
        } else {
            (part, 10)
        };
        digits.chars().try_fold(0u64, |acc, c| {
            c.to_digit(radix).map(|d| acc.saturating_mul(u64::from(radix)).saturating_add(u64::from(d)))
        })
    }

    fn parse_ipv4(domain: &str) -> Option<u32> {
        let mut parts: Vec<&str> = domain.split('.').collect();
        if parts.last() == Some(&"") && parts.len() > 1 {
            parts.pop();
        }
        if parts.len() > 4 {
            return None;
        }
        let numbers = parts.iter().map(|part| ipv4_number(part)).collect::<Option<Vec<u64>>>()?;
        let (last, init) = numbers.split_last()?;
        if init.iter().any(|n| *n > 255) || *last >= 256u64.pow(5 - numbers.len() as u32) {
            return None;
        }
        let mut address = *last;
        for (i, n) in init.iter().enumerate() {
            address += n * 256u64.pow(3 - i as u32);
        }
        Some(address as u32)
    }

    fn parse_ipv6(input: &[char]) -> Option<[u16; 8]> {
        let mut address = [0u16; 8];
        let mut piece = 0usize;
        let mut compress: Option<usize> = None;
        let mut p = 0usize;
        let at = |i: usize| input.get(i).copied();
        if at(0) == Some(':') {
            if at(1) != Some(':') {
                return None;
            }
            p = 2;
            piece = 1;
            compress = Some(1);
        }
        while p < input.len() {
            if piece == 8 {
                return None;
            }
            if at(p) == Some(':') {
                if compress.is_some() {
                    return None;
                }
                p += 1;
                piece += 1;
                compress = Some(piece);
                continue;
            }
            let (mut value, mut length) = (0u32, 0usize);
            while length < 4 {
                match at(p).and_then(|c| c.to_digit(16)) {
                    Some(d) => {
                        value = value * 16 + d;
                        p += 1;
                        length += 1;
                    }
                    None => break,
                }
            }
            if at(p) == Some('.') {
                if length == 0 {
                    return None;
                }
                p -= length;
                if piece > 6 {
                    return None;
                }
                let mut seen = 0;
                while p < input.len() {
                    let mut octet: Option<u32> = None;
                    if seen > 0 {
                        if at(p) == Some('.') && seen < 4 {
                            p += 1;
                        } else {
                            return None;
                        }
                    }
                    if !at(p).is_some_and(|c| c.is_ascii_digit()) {
                        return None;
                    }
                    while let Some(d) = at(p).and_then(|c| c.to_digit(10)) {
                        octet = match octet {
                            None => Some(d),
                            Some(0) => return None,
                            Some(v) => Some(v * 10 + d),
                        };
                        if octet > Some(255) {
                            return None;
                        }
                        p += 1;
                    }
                    address[piece] = (u32::from(address[piece]) * 0x100 + octet.unwrap_or(0)) as u16;
                    seen += 1;
                    if seen == 2 || seen == 4 {
                        piece += 1;
                    }
                }
                if seen != 4 {
                    return None;
                }
                break;
            } else if at(p) == Some(':') {
                p += 1;
                if p >= input.len() {
                    return None;
                }
            } else if p < input.len() {
                return None;
            }
            address[piece] = value as u16;
            piece += 1;
        }
        match compress {
            Some(start) => {
                let mut swaps = piece - start;
                piece = 7;
                while piece != 0 && swaps > 0 {
                    address.swap(piece, start + swaps - 1);
                    piece -= 1;
                    swaps -= 1;
                }
            }
            None if piece != 8 => return None,
            None => {}
        }
        Some(address)
    }
}

/// Approximate UTS #46 ToASCII as used by the URL host parser (see `url` for the deviation).
mod idna {
    pub fn domain_to_ascii(domain: &str) -> Option<String> {
        if domain.is_ascii() {
            // Node (ada) lowercases ASCII domains without validating "xn--" labels.
            let lower = domain.to_ascii_lowercase();
            return (!lower.is_empty()).then_some(lower);
        }
        let mut mapped = String::with_capacity(domain.len());
        for c in domain.chars() {
            map_char(c, &mut mapped)?;
        }
        let labels: Vec<&str> = mapped.split('.').collect();
        let bidi_domain = mapped.chars().any(|c| matches!(bidi_class(c), Bidi::R | Bidi::Al | Bidi::An));
        let mut out = String::new();
        for (i, label) in labels.iter().enumerate() {
            if i > 0 {
                out.push('.');
            }
            if let Some(encoded) = label.strip_prefix("xn--") {
                if !label.is_ascii() || encoded.is_empty() {
                    return None;
                }
                let decoded = punycode_decode(encoded)?;
                if decoded.iter().all(char::is_ascii) {
                    return None;
                }
                validate_label(&decoded, bidi_domain)?;
                out.push_str(label);
            } else if label.is_ascii() {
                if bidi_domain {
                    let chars: Vec<char> = label.chars().collect();
                    check_bidi(&chars)?;
                }
                out.push_str(label);
            } else {
                let chars: Vec<char> = label.chars().collect();
                validate_label(&chars, bidi_domain)?;
                out.push_str("xn--");
                out.push_str(&punycode_encode(&chars)?);
            }
        }
        (!out.is_empty()).then_some(out)
    }

    fn map_char(c: char, out: &mut String) -> Option<()> {
        let code = c as u32;
        match code {
            0x00ad | 0x034f | 0x180b..=0x180f | 0x200b | 0x2060 | 0x2064 | 0xfe00..=0xfe0f | 0xfeff | 0x1bca0..=0x1bca3
            | 0xe0100..=0xe01ef => {}
            0x3002 | 0xff0e | 0xff61 => out.push('.'),
            0xff01..=0xff5e => out.push(char::from_u32(code - 0xfee0)?.to_ascii_lowercase()),
            _ if disallowed(code) => return None,
            _ if c.is_ascii() => out.push(c.to_ascii_lowercase()),
            _ => out.extend(c.to_lowercase()),
        }
        Some(())
    }

    fn disallowed(code: u32) -> bool {
        matches!(
            code,
            0x80..=0xa0
                | 0x061c
                | 0x1680
                | 0x2000..=0x200a
                | 0x200e..=0x200f
                | 0x2028..=0x202f
                | 0x205f
                | 0x2061..=0x2063
                | 0x2065..=0x206f
                | 0x3000
                | 0xd800..=0xf8ff
                | 0xfdd0..=0xfdef
                | 0xfff0..=0xfffd
                | 0x2fa1e..=0x2ffff
                | 0x323b0..=0xe00ff
                | 0xe01f0..=0x10ffff
        ) || (code & 0xfffe) == 0xfffe
    }

    fn is_combining_mark(c: char) -> bool {
        matches!(c as u32,
            0x0300..=0x036f | 0x0483..=0x0489 | 0x0591..=0x05bd | 0x05bf | 0x05c1..=0x05c2 | 0x05c4..=0x05c5 | 0x05c7
            | 0x0610..=0x061a | 0x064b..=0x065f | 0x0670 | 0x06d6..=0x06dc | 0x06df..=0x06e4 | 0x06e7..=0x06e8
            | 0x06ea..=0x06ed | 0x0900..=0x0903 | 0x093a..=0x093c | 0x093e..=0x094f | 0x0951..=0x0957
            | 0x0962..=0x0963 | 0x0e31 | 0x0e34..=0x0e3a | 0x0e47..=0x0e4e | 0x1ab0..=0x1aff | 0x1dc0..=0x1dff
            | 0x20d0..=0x20ff | 0x302a..=0x302f | 0x3099..=0x309a | 0xfe20..=0xfe2f)
    }

    fn is_virama(c: char) -> bool {
        matches!(c as u32,
            0x094d | 0x09cd | 0x0a4d | 0x0acd | 0x0b4d | 0x0bcd | 0x0c4d | 0x0ccd | 0x0d3b | 0x0d3c | 0x0d4d | 0x0dca
            | 0x0e3a | 0x0eba | 0x0f84 | 0x1039 | 0x103a | 0x1714 | 0x1734 | 0x17d2 | 0x1a60 | 0x1b44 | 0x1baa
            | 0x1bab | 0x1bf2 | 0x1bf3 | 0x2d7f | 0xa806 | 0xa8c4 | 0xa953 | 0xa9c0 | 0xaaf6 | 0xabed)
    }

    fn validate_label(chars: &[char], bidi_domain: bool) -> Option<()> {
        if chars.first().is_some_and(|c| is_combining_mark(*c)) {
            return None;
        }
        for (i, c) in chars.iter().enumerate() {
            let code = *c as u32;
            if *c == '.' || disallowed(code) || c.to_lowercase().ne(std::iter::once(*c)) {
                return None;
            }
            if matches!(code, 0x200c | 0x200d) && !(i > 0 && is_virama(chars[i - 1])) {
                return None;
            }
        }
        if bidi_domain {
            check_bidi(chars)?;
        }
        Some(())
    }

    #[derive(Clone, Copy, PartialEq, Eq)]
    enum Bidi {
        L,
        R,
        Al,
        An,
        En,
        Es,
        Cs,
        Et,
        On,
        Nsm,
    }

    fn bidi_class(c: char) -> Bidi {
        match c as u32 {
            0x30..=0x39 | 0x06f0..=0x06f9 => Bidi::En,
            0x2b | 0x2d => Bidi::Es,
            0x2c | 0x2e | 0x2f | 0x3a => Bidi::Cs,
            0x23..=0x25 => Bidi::Et,
            0x41..=0x5a | 0x61..=0x7a => Bidi::L,
            0x00..=0x7f => Bidi::On,
            0x0660..=0x0669 | 0x066b..=0x066c => Bidi::An,
            code if is_combining_mark(c) && (0x0591..=0x06ff).contains(&code) => Bidi::Nsm,
            0x0590..=0x05ff | 0x07c0..=0x085f | 0xfb1d..=0xfb4f => Bidi::R,
            0x0600..=0x07bf | 0x0860..=0x08ff | 0xfb50..=0xfdff | 0xfe70..=0xfefe => Bidi::Al,
            _ if is_combining_mark(c) => Bidi::Nsm,
            _ => Bidi::L,
        }
    }

    /// RFC 5893 Bidi rule, applied to every label of a Bidi domain name.
    fn check_bidi(chars: &[char]) -> Option<()> {
        let Some(first) = chars.first() else { return Some(()) };
        let classes: Vec<Bidi> = chars.iter().map(|c| bidi_class(*c)).collect();
        let last = classes.iter().rev().find(|class| **class != Bidi::Nsm).copied();
        match bidi_class(*first) {
            Bidi::R | Bidi::Al => {
                let allowed = classes.iter().all(|class| !matches!(class, Bidi::L));
                let ends = matches!(last, Some(Bidi::R | Bidi::Al | Bidi::En | Bidi::An));
                let mixed = classes.contains(&Bidi::En) && classes.contains(&Bidi::An);
                (allowed && ends && !mixed).then_some(())
            }
            Bidi::L => {
                let allowed = classes.iter().all(|class| !matches!(class, Bidi::R | Bidi::Al | Bidi::An));
                let ends = matches!(last, Some(Bidi::L | Bidi::En));
                (allowed && ends).then_some(())
            }
            _ => None,
        }
    }

    const BASE: u32 = 36;
    const T_MIN: u32 = 1;
    const T_MAX: u32 = 26;
    const SKEW: u32 = 38;
    const DAMP: u32 = 700;
    const INITIAL_BIAS: u32 = 72;
    const INITIAL_N: u32 = 128;

    fn adapt(mut delta: u32, points: u32, first: bool) -> u32 {
        delta /= if first { DAMP } else { 2 };
        delta += delta / points;
        let mut k = 0;
        while delta > ((BASE - T_MIN) * T_MAX) / 2 {
            delta /= BASE - T_MIN;
            k += BASE;
        }
        k + (BASE - T_MIN + 1) * delta / (delta + SKEW)
    }

    fn digit_value(c: u8) -> Option<u32> {
        match c {
            b'a'..=b'z' => Some(u32::from(c - b'a')),
            b'A'..=b'Z' => Some(u32::from(c - b'A')),
            b'0'..=b'9' => Some(u32::from(c - b'0') + 26),
            _ => None,
        }
    }

    fn digit_char(d: u32) -> char {
        if d < 26 {
            (b'a' + d as u8) as char
        } else {
            (b'0' + (d - 26) as u8) as char
        }
    }

    fn threshold(k: u32, bias: u32) -> u32 {
        if k <= bias {
            T_MIN
        } else if k >= bias + T_MAX {
            T_MAX
        } else {
            k - bias
        }
    }

    pub fn punycode_decode(input: &str) -> Option<Vec<char>> {
        let bytes = input.as_bytes();
        let (basic, extended) = match bytes.iter().rposition(|b| *b == b'-') {
            Some(i) => (&bytes[..i], &bytes[i + 1..]),
            None => (&bytes[..0], bytes),
        };
        let mut output: Vec<char> = basic.iter().map(|b| *b as char).collect();
        let (mut n, mut i, mut bias) = (INITIAL_N, 0u32, INITIAL_BIAS);
        let mut pos = 0;
        while pos < extended.len() {
            let old_i = i;
            let mut w = 1u32;
            let mut k = BASE;
            loop {
                let digit = digit_value(*extended.get(pos)?)?;
                pos += 1;
                i = i.checked_add(digit.checked_mul(w)?)?;
                let t = threshold(k, bias);
                if digit < t {
                    break;
                }
                w = w.checked_mul(BASE - t)?;
                k += BASE;
            }
            let count = output.len() as u32 + 1;
            bias = adapt(i - old_i, count, old_i == 0);
            n = n.checked_add(i / count)?;
            i %= count;
            output.insert(i as usize, char::from_u32(n)?);
            i += 1;
        }
        Some(output)
    }

    pub fn punycode_encode(input: &[char]) -> Option<String> {
        let mut output: String = input.iter().filter(|c| c.is_ascii()).collect();
        let basic = output.len() as u32;
        let mut handled = basic;
        if basic > 0 {
            output.push('-');
        }
        let (mut n, mut delta, mut bias) = (INITIAL_N, 0u32, INITIAL_BIAS);
        let total = input.len() as u32;
        while handled < total {
            let m = input.iter().map(|c| *c as u32).filter(|c| *c >= n).min()?;
            delta = delta.checked_add((m - n).checked_mul(handled + 1)?)?;
            n = m;
            for c in input {
                let code = *c as u32;
                if code < n {
                    delta = delta.checked_add(1)?;
                }
                if code == n {
                    let mut q = delta;
                    let mut k = BASE;
                    loop {
                        let t = threshold(k, bias);
                        if q < t {
                            break;
                        }
                        output.push(digit_char(t + (q - t) % (BASE - t)));
                        q = (q - t) / (BASE - t);
                        k += BASE;
                    }
                    output.push(digit_char(q));
                    bias = adapt(delta, handled + 1, handled == basic);
                    delta = 0;
                    handled += 1;
                }
            }
            delta += 1;
            n += 1;
        }
        Some(output)
    }
}
