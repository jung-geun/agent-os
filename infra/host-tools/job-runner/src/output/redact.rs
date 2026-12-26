//! Native counterpart of apps/control/src/secret-patterns.ts. This is deliberately conservative
//! for assignment values: ambiguous values are masked, never saved as clear text. Keep the shape
//! fixtures in both implementations when introducing a new secret format.
use std::borrow::Cow;

type Class = fn(u8) -> bool;
const ALNUM: Class = |b| b.is_ascii_alphanumeric();
const URL: Class = |b| ALNUM(b) || matches!(b, b'-' | b'_');
const BASE64: Class = |b| ALNUM(b) || matches!(b, b'+' | b'/' | b'=');
const WORD: Class = |b| ALNUM(b) || b == b'_';
const UPPER_DIGIT: Class = |b| b.is_ascii_uppercase() || b.is_ascii_digit();
const HEX: Class = |b| b.is_ascii_hexdigit();
const AUTH: Class = |b| URL(b) || b".~+/=".contains(&b);
const NAME: Class = |b| URL(b) || b == b'.';
const SPACE: Class = |b| b == b' ' || b == b'\t';

const TOKEN: &str = "[redacted: token]";
const API: &str = "[redacted: api key]";
const KEY: &str = "[redacted: private key]";
const PREFIXES: &[(&[u8], Class, usize, &str)] = &[
    (b"sk-", URL, 16, API), (b"rk-", URL, 16, API), (b"pk-", URL, 16, API),
    (b"sk_", URL, 16, API), (b"rk_live_", ALNUM, 16, API), (b"rk_test_", ALNUM, 16, API), (b"rk_", ALNUM, 16, API),
    (b"whsec_", BASE64, 20, "[redacted: secret]"),
    (b"ghp_", ALNUM, 20, TOKEN), (b"gho_", ALNUM, 20, TOKEN), (b"ghu_", ALNUM, 20, TOKEN),
    (b"ghs_", ALNUM, 20, TOKEN), (b"ghr_", ALNUM, 20, TOKEN), (b"github_pat_", WORD, 20, TOKEN),
    (b"glpat-", URL, 20, TOKEN), (b"xoxa-", NAME, 10, TOKEN), (b"xoxb-", NAME, 10, TOKEN),
    (b"xoxp-", NAME, 10, TOKEN), (b"xoxr-", NAME, 10, TOKEN), (b"xoxs-", NAME, 10, TOKEN),
    (b"AIza", URL, 30, API), (b"ya29.", URL, 20, TOKEN), (b"aos_api_", URL, 8, "[redacted: api token]"),
    (b"ntn_", ALNUM, 30, TOKEN), (b"secret_", ALNUM, 30, TOKEN), (b"sess-", ALNUM, 20, TOKEN),
    (b"ops_", URL, 30, TOKEN),
];

fn end(bytes: &[u8], at: usize, class: Class) -> usize {
    at + bytes[at..].iter().position(|&b| !class(b)).unwrap_or(bytes.len() - at)
}
fn byte(bytes: &[u8], at: usize) -> u8 { bytes.get(at).copied().unwrap_or(0) }
fn before(bytes: &[u8], at: usize) -> u8 { at.checked_sub(1).map_or(0, |p| bytes[p]) }
fn loose_space(s: &str, at: usize) -> usize {
    at + s[at..].len() - s[at..].trim_start_matches(|ch: char| ch.is_whitespace() || ch == '\u{feff}').len()
}
fn mixed_upper_lower(bytes: &[u8]) -> bool {
    bytes.iter().any(u8::is_ascii_uppercase) && bytes.iter().any(u8::is_ascii_lowercase)
}

/// Labels already in the text, or put in here, are never searched: a value such as `secret` is part
/// of every label, and replacing it there multiplies the text with each value.
pub fn replace_values<'a>(text: Cow<'a, str>, masks: &[(String, String)]) -> Cow<'a, str> {
    let mut parts: Vec<(&str, bool)> = vec![(&text, false)];
    let mut changed = false;
    let present: Vec<_> = masks.iter().filter(|(value, _)| !value.is_empty() && text.contains(value.as_str())).collect();
    let labels = present.iter().map(|(_, label)| (label.as_str(), label.as_str()));
    let values = present.iter().map(|(value, label)| (value.as_str(), label.as_str()));
    for (find, label) in labels.filter(|(label, _)| !label.is_empty()).chain(values) {
        let mut next = Vec::with_capacity(parts.len());
        for (part, done) in parts {
            if done { next.push((part, true)); continue; }
            let mut from = 0;
            for (at, _) in part.match_indices(find) {
                next.push((&part[from..at], false));
                next.push((label, true));
                from = at + find.len();
                changed = true;
            }
            next.push((&part[from..], false));
        }
        parts = next;
    }
    if !changed { return text; }
    Cow::Owned(parts.into_iter().map(|(part, _)| part).collect())
}

pub fn clean<'a>(bytes: &'a [u8], masks: &[(String, String)]) -> Cow<'a, str> {
    let text = replace_values(String::from_utf8_lossy(bytes), masks);
    let b = text.as_bytes();
    let mut out = String::new();
    let mut at = 0;
    let mut from = 0;
    while at < b.len() {
        let (prefix, stop, replacement) = if let Some(found) = shape(&text, at) {
            found
        } else {
            // The rules begin at ASCII byte boundaries. Skip long runs only if none of their
            // interior positions could be the beginning of another rule.
            if ALNUM(b[at]) && ALNUM(before(b, at)) { at = end(b, at, ALNUM); }
            else { at += 1; }
            continue;
        };
        out.push_str(&text[from..prefix]);
        out.push_str(replacement);
        from = stop;
        at = stop;
    }
    if from == 0 { return text; }
    out.push_str(&text[from..]);
    Cow::Owned(out)
}

/// Output copies input through `prefix`, substitutes `replacement`, and resumes at `stop`.
fn shape(s: &str, at: usize) -> Option<(usize, usize, &'static str)> {
    let b = s.as_bytes();
    let rest = &b[at..];
    let prev = before(b, at);
    let whole = |stop, label| Some((at, stop, label));
    if rest.starts_with(b"-----BEGIN ") {
        if let Some(body) = pem(b, at + 11) {
            let mut next = body;
            while let Some(offset) = s[next..].find("-----END ") {
                next += offset + 9;
                if let Some(stop) = pem(b, next) { return whole(stop, KEY); }
            }
            return whole(b.len(), KEY);
        }
    }
    if !WORD(prev) {
        for &(prefix, class, min, label) in PREFIXES {
            if rest.starts_with(prefix) {
                let value = at + prefix.len();
                let stop = end(b, value, class);
                if stop - value >= min { return whole(stop, label); }
            }
        }
        if rest.starts_with(b"AKIA") && fixed(b, at + 4, 16, UPPER_DIGIT) && !WORD(byte(b, at + 20)) {
            return whole(at + 20, "[redacted: access key]");
        }
        if rest.starts_with(b"SK") && fixed(b, at + 2, 32, HEX) && !WORD(byte(b, at + 34)) { return whole(at + 34, API); }
        if rest.starts_with(b"client-key-data:") {
            let mut value = end(b, at + 16, SPACE);
            value += usize::from(matches!(byte(b, value), b'\'' | b'"'));
            let stop = end(b, value, BASE64);
            if stop - value >= 20 { return Some((value, stop, KEY)); }
        }
        for p in [b"aos_mcp_", b"aos_a2a_"] {
            if rest.starts_with(p) && fixed(b, at + p.len(), 12, URL) && byte(b, at + p.len() + 12) == b'_' {
                let value = at + p.len() + 13;
                let stop = end(b, value, URL);
                if stop - value >= 20 { return whole(stop, "[redacted: client token]"); }
            }
        }
        if rest.starts_with(b"eyJ") {
            if let Some(stop) = dotted(b, at + 3, 8, 8, 5) { return whole(stop, "[redacted: jwt]"); }
        }
        if rest.starts_with(b"SG.") {
            let mid = end(b, at + 3, URL);
            if mid - at >= 19 && byte(b, mid) == b'.' {
                let stop = end(b, mid + 1, URL);
                if stop - mid > 16 { return whole(stop, API); }
            }
        }
        for kind in [b"Bearer".as_slice(), b"Basic"] {
            let next = at + kind.len();
            if rest.get(..kind.len()).is_some_and(|v| v.eq_ignore_ascii_case(kind)) && s.is_char_boundary(next) {
                let value = loose_space(s, next);
                let stop = end(b, value, AUTH);
                if value > next && stop - value >= 12 && (b[value..stop].iter().any(|&v| !v.is_ascii_alphabetic()) ||
                    stop - value >= 20 && mixed_upper_lower(&b[value..stop])) {
                    return Some((next, stop, " [redacted]"));
                }
            }
        }
    }
    // Visit the delimiter, rather than rescanning a long candidate scheme at every word boundary.
    if rest.starts_with(b"://") {
        let mut scheme = at;
        while scheme > 0 && (ALNUM(before(b, scheme)) || b"+.-".contains(&before(b, scheme))) {
            scheme -= 1;
        }
        let has_scheme = b[scheme..at].iter().enumerate().any(|(offset, b)| {
            b.is_ascii_alphabetic() && !WORD(before(s.as_bytes(), scheme + offset))
        });
        if has_scheme {
            let start = at + 3;
            let mut colon = start;
            for ch in s[start..].chars() {
                if ch.is_whitespace() || "/:@".contains(ch) { break; }
                colon += ch.len_utf8();
            }
            if colon > start && byte(b, colon) == b':' {
                let mut stop = colon + 1;
                for ch in s[stop..].chars() {
                    if ch.is_whitespace() || "/@".contains(ch) { break; }
                    stop += ch.len_utf8();
                }
                if stop > colon + 1 && byte(b, stop) == b'@' { return Some((start, stop, "[redacted]")); }
            }
        }
    }
    if !matches!(prev, b'+' | b'/') && !ALNUM(prev) && rest.starts_with(b"AQ") &&
        fixed(b, at + 2, 36, |c| ALNUM(c) || b"+/".contains(&c)) &&
        b.get(at + 38..at + 40) == Some(b"==") && !BASE64(byte(b, at + 40)) {
        return whole(at + 40, "[redacted: key]");
    }
    if !NAME(prev) && NAME(b[at]) {
        if let Some(stop) = dotted(b, at, 23, 6, 27) {
            let a = end(b, at, URL);
            let c = end(b, a + 1, URL);
            let v = &b[at..stop];
            if a - at <= 28 && c - a <= 8 && mixed_upper_lower(v) && v.iter().any(u8::is_ascii_digit) {
                return whole(stop, TOKEN);
            }
        }
        let name = end(b, at, NAME);
        if let Some((value, stop)) = assignment(s, at, name) { return Some((value, stop, "[redacted]")); }
    }
    if !ALNUM(prev) && fixed(b, at, 64, HEX) && !ALNUM(byte(b, at + 64)) { return whole(at + 64, "[redacted: hash-like]"); }
    if !URL(prev) && !b"/.".contains(&prev) && URL(b[at]) {
        let stop = end(b, at, URL);
        let v = &b[at..stop];
        if v.len() >= 40 && byte(b, stop) != b'/' && mixed_upper_lower(v) && v.iter().any(u8::is_ascii_digit) && !v.iter().all(|&x| HEX(x)) {
            return whole(stop, TOKEN);
        }
    }
    None
}

fn fixed(b: &[u8], at: usize, count: usize, class: Class) -> bool {
    b.get(at..at + count).is_some_and(|bytes| bytes.iter().all(|&x| class(x)))
}
fn pem(b: &[u8], at: usize) -> Option<usize> {
    let mut end = at;
    while byte(b, end).is_ascii_uppercase() || byte(b, end) == b' ' { end += 1; }
    // The greedy character run includes "PRIVATE KEY".
    (b[at..end].ends_with(b"PRIVATE KEY") && b[end..].starts_with(b"-----")).then_some(end + 5)
}
fn dotted(b: &[u8], at: usize, a: usize, c: usize, d: usize) -> Option<usize> {
    if !URL(byte(b, at)) { return None; }
    let first = end(b, at, URL);
    if first - at < a || byte(b, first) != b'.' { return None; }
    let second = end(b, first + 1, URL);
    if second - first <= c || byte(b, second) != b'.' { return None; }
    let stop = end(b, second + 1, URL);
    (stop - second > d).then_some(stop)
}

const KEYS: &[&str] = &["password", "passwd", "secret", "token", "apikey", "api_key", "api-key", "privatekey", "private_key", "private-key",
    "accesskey", "access_key", "access-key", "clientsecret", "client_secret", "client-secret", "auth"];
const META: &[&str] = &["type", "method", "name", "names", "file", "path", "dir", "url", "uri", "endpoint", "host", "hostname", "port", "length", "len",
    "count", "size", "ttl", "expire", "expires", "expiry", "expiration", "timeout", "mode", "provider", "header", "enabled", "required", "kind", "format",
    "version", "ref", "id", "ids", "policy", "scope", "scopes", "algorithm", "alg", "prefix", "label", "hint", "env", "var", "field", "location",
    "limit", "source", "store", "backend", "helper", "command", "cmd"];
const PLACEHOLDERS: &[&str] = &["null", "none", "nil", "true", "false", "undefined", "redacted", "hidden", "masked", "required", "optional", "string", "number",
    "boolean", "example", "sample", "placeholder", "changeme", "change_me", "change-me", "not-set", "not_set", "unset", "empty", "secret", "password", "passwd",
    "token", "default", "value", "values"];

/// `name` or `name.part`: the whole text, as in secret-patterns.ts `[A-Za-z_][\w.]*`.
fn identifier(v: &str) -> bool {
    v.starts_with(|c: char| c.is_ascii_alphabetic() || c == '_') && v.bytes().all(|c| WORD(c) || c == b'.')
}
/// Placeholders, templates, paths and URLs. Exactly the shapes of secret-patterns.ts: a password that merely begins with `$` or `@`,
/// or holds `://` further on, is a secret.
fn reference(v: &str) -> bool {
    if ["$(", "{{", "%(", "***", "...", "…", "/", "~/", "./", "../", "your-", "your_"].iter().any(|p| v.starts_with(p)) { return true; }
    if let Some(name) = v.strip_prefix('$') {
        let name = name.strip_prefix('{').unwrap_or(name);
        return identifier(name.strip_suffix('}').unwrap_or(name));
    }
    if let Some(name) = v.strip_prefix('@') { return identifier(name); }
    v.split_once("://").is_some_and(|(scheme, _)| scheme.starts_with(|c: char| c.is_ascii_alphabetic()) &&
        scheme.bytes().all(|c| ALNUM(c) || b"+.-".contains(&c)))
}
/// `12` or `1.5`, not a dotted version or address.
fn number(v: &str) -> bool {
    let (whole, part) = v.split_once('.').unwrap_or((v, "0"));
    [whole, part].iter().all(|p| !p.is_empty() && p.bytes().all(|c| c.is_ascii_digit()))
}

fn assignment(s: &str, start: usize, name_end: usize) -> Option<(usize, usize)> {
    let b = s.as_bytes();
    let mut at = name_end;
    if matches!(byte(b, at), b'\'' | b'"') { at += 1; }
    at = end(b, at, SPACE);
    let sep = byte(b, at);
    if !matches!(sep, b'=' | b':') { return None; }
    let inside = s[start..].starts_with("secret:") && s[..start].ends_with('⟪');
    if inside { return None; }
    let name = s[start..name_end].to_ascii_lowercase();
    if META.contains(&name.rsplit(['.', '_', '-']).next().unwrap_or_default()) || !KEYS.iter().any(|key| {
        name.match_indices(key).any(|(i, k)| i <= 40 && (i+k.len() == name.len() || matches!(name.as_bytes()[i+k.len()], b'_' | b'.' | b'-')))
    }) { return None; }
    at += if sep == b':' && byte(b, at + 1) == b'=' { 2 } else { 1 };
    at = end(b, at, SPACE);
    let quoted = matches!(byte(b, at), b'\'' | b'"');
    if quoted { at += 1; }
    let mut stop = at;
    for ch in s[at..].chars() {
        if matches!(ch, '"' | '\'' | '\n' | '⟪' | '⟫') || !quoted && (ch.is_whitespace() || "`,;&<>(){}[]".contains(ch)) { break; }
        stop += ch.len_utf8();
    }
    let val = s[at..stop].trim();
    if val.len() < 6 || reference(val) || number(val) || PLACEHOLDERS.iter().any(|p| val.eq_ignore_ascii_case(p)) { return None; }
    if !quoted && byte(b, stop) != 0 {
        let following = s[stop..].chars().next()?;
        if !following.is_whitespace() && !"\"'`,;&)}]>".contains(following) { return None; }
        if sep == b':' && matches!(following, ' ' | '\t') && s[stop..].trim_start_matches([' ', '\t']).chars().next().is_some_and(char::is_alphabetic) { return None; }
    }
    Some((at, stop))
}
