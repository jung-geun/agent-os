//! Bounded head/tail capture. Live output is unmodified; only masked text reaches disk.
mod redact;
use std::collections::VecDeque;

const HEAD: usize = 64 * 1024;
const TAIL: usize = 192 * 1024;
const RAW_HEAD: usize = 2 * HEAD;
const RAW_TAIL: usize = TAIL + HEAD;

#[derive(Default)]
pub struct Capture {
    head: Vec<u8>,
    tail: VecDeque<u8>,
    total: u64,
    dirty: bool,
}

impl Capture {
    pub fn add(&mut self, bytes: &[u8]) {
        self.total = self.total.saturating_add(bytes.len() as u64);
        self.dirty |= !bytes.is_empty();
        let at = bytes.len().min(RAW_HEAD - self.head.len());
        self.head.extend_from_slice(&bytes[..at]);
        let bytes = &bytes[at..];
        if bytes.is_empty() { return; }
        let extra = (self.tail.len() + bytes.len()).saturating_sub(RAW_TAIL);
        self.tail.drain(..extra);
        self.tail.extend(bytes);
    }

    pub fn dirty(&self) -> bool { self.dirty }
    pub fn has_output(&self) -> bool { self.total > 0 }

    pub fn snapshot(&mut self, masks: &[(String, String)]) -> String {
        self.dirty = false;
        if self.total <= (HEAD + TAIL) as u64 {
            if self.tail.is_empty() { return redact::clean(&self.head, masks).into_owned(); }
            // Decode UTF-8 only after joining: a codepoint can straddle any read boundary.
            let mut bytes = Vec::with_capacity(self.total as usize);
            bytes.extend_from_slice(&self.head);
            bytes.extend(self.tail.iter());
            return redact::clean(&bytes, masks).into_owned();
        }
        let first = redact::clean(&self.head, masks);
        let last = redact::clean(self.tail.make_contiguous(), masks);
        let end = utf16_boundary(first.chars(), HEAD);
        let (end_byte, _) = end;
        let mut text = String::with_capacity(HEAD + TAIL + 32);
        text.push_str(&first[..end_byte]);
        if end.1 { text.push('\u{fffd}'); }
        text.push_str("\n[... output omitted ...]\n");
        let last = if last.is_empty() { &first[end_byte..] } else { &last };
        let (count, split) = utf16_boundary(last.chars().rev(), TAIL);
        if split { text.push('\u{fffd}'); }
        text.push_str(&last[last.len() - count..]);
        text
    }
}

// JS slices in UTF-16 units. A split surrogate encodes as a replacement character on disk.
fn utf16_boundary(chars: impl Iterator<Item = char>, limit: usize) -> (usize, bool) {
    let mut bytes = 0;
    let mut units = 0;
    for ch in chars {
        if units == limit { break; }
        if units + ch.len_utf16() > limit { return (bytes, true); }
        units += ch.len_utf16();
        bytes += ch.len_utf8();
    }
    (bytes, false)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn bounded_capture_and_mask_before_slice() {
        let mut capture = Capture::default();
        capture.add(&vec![b'q'; HEAD - 2]);
        capture.add(b"hidden-exact-value\n");
        for _ in 0..1000 { capture.add(&[b' '; 1024]); }
        capture.add(b"last-line\n");
        assert_eq!(capture.head.len(), RAW_HEAD);
        assert_eq!(capture.tail.len(), RAW_TAIL);
        let text = capture.snapshot(&[("hidden-exact-value".into(), "[hidden]".into())]);
        assert!(!text.contains("hi\n[..."));
        assert!(text.ends_with("last-line\n"));
    }
    #[test]
    fn labels_are_not_masked_again() {
        let label = |n: u8| format!("\u{27e6}secret:secret:{n}\u{27e7}");
        let masks = [("password".into(), label(1)), ("secret".into(), label(2))];
        assert_eq!(redact::replace_values(format!("{} secret password", label(1)).into(), &masks), format!("{} {} {}", label(1), label(2), label(1)));
    }
    #[test]
    fn redact_long_names_without_rescanning() {
        let text = "abc-def_ghi.".repeat(20_000);
        assert_eq!(redact::clean(text.as_bytes(), &[]), text);
    }
    #[test]
    fn lossy_utf8_is_decoded_across_reads() {
        let mut capture = Capture::default();
        capture.add(b"\xe2");
        capture.add(b"\x82\xac\xfftail");
        assert_eq!(capture.snapshot(&[]), "€�tail");
    }
}
