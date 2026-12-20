//! Private worker NDJSON. Control owns the public FsScanResponse, including
//! categories and ordering; don't reproduce those contracts in the helper.
use std::fmt::Write as _;
use std::io::{self, Write};
pub fn string(out: &mut String, s: &str) {
    out.push('"');
    for c in s.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            '\0'..='\u{1f}' => write!(out, "\\u{:04x}", c as u32).unwrap(),
            _ => out.push(c),
        }
    }
    out.push('"')
}
pub fn array<T>(out: &mut String, key: &str, items: &[T], mut item: impl FnMut(&mut String, &T)) {
    write!(out, ",\"{key}\":[").unwrap();
    for (i, x) in items.iter().enumerate() {
        if i > 0 {
            out.push(',')
        }
        item(out, x)
    }
    out.push(']');
}
pub fn send(mut out: String) {
    out.push_str("}\n");
    if io::stdout().lock().write_all(out.as_bytes()).is_err() {
        std::process::exit(1)
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn escapes() {
        let mut s = String::new();
        string(&mut s, "한글\n\"\\\t\r\u{1}");
        assert_eq!(s, "\"한글\\n\\\"\\\\\\t\\r\\u0001\"")
    }
}
