//! Canonical JSON and payload hashes, identical to packages/contracts/src/security.ts:
//! object keys sorted by `Array.prototype.sort` (UTF-16 code unit order), arrays in order,
//! scalars via `JSON.stringify`, then SHA-256 hex over the UTF-8 bytes.
use crate::json::{write_string, Json};
use crate::sha256::sha256_hex;
use std::cmp::Ordering;

pub fn canonical(value: &Json) -> String {
    let mut out = String::new();
    write_canonical(value, &mut out);
    out
}

pub fn payload_hash(value: &Json) -> String {
    sha256_hex(canonical(value).as_bytes())
}

/// `constantTimeEqual`: equal lengths compared without an early exit.
pub fn constant_time_equal(a: &str, b: &str) -> bool {
    let (a, b) = (a.as_bytes(), b.as_bytes());
    a.len() == b.len() && a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

/// String comparison in UTF-16 code unit order, the default JavaScript sort order.
pub fn utf16_cmp(a: &str, b: &str) -> Ordering {
    a.encode_utf16().cmp(b.encode_utf16())
}

fn write_canonical(value: &Json, out: &mut String) {
    match value {
        Json::Array(items) => {
            out.push('[');
            for (i, item) in items.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                write_canonical(item, out);
            }
            out.push(']');
        }
        Json::Object(members) => {
            let mut sorted: Vec<&(String, Json)> = members.iter().collect();
            sorted.sort_by(|(a, _), (b, _)| utf16_cmp(a, b));
            out.push('{');
            for (i, (key, item)) in sorted.into_iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                write_string(key, out);
                out.push(':');
                write_canonical(item, out);
            }
            out.push('}');
        }
        scalar => scalar.write_to(out),
    }
}
