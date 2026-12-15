//! Minimal RFC 6455 WebSocket client for the loopback Chrome DevTools endpoint.
//!
//! Text messages only (CDP never sends binary), masked client frames, fragmentation, ping/pong and the closing
//! handshake. No extensions or subprotocols are negotiated. Reads keep partially received frames across timeouts, and
//! a blocked read is released by shutting down a clone of the socket from another thread (`abort_handle`).
use std::fs::File;
use std::io::{ErrorKind, Read, Write};
use std::net::{Shutdown, SocketAddr, TcpStream};
use std::time::{Duration, Instant};

/// Largest accepted message, after reassembling fragments.
pub const MAX_MESSAGE: usize = 64 * 1024 * 1024;
const MAX_HEAD: usize = 64 * 1024;
const ACCEPT_GUID: &str = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

#[derive(Debug)]
pub enum WsError {
    /// The deadline passed; buffered bytes are kept and the socket stays usable.
    Timeout,
    /// The connection ended (peer close, local shutdown, I/O or protocol failure); the socket is unusable.
    Closed(String),
}

pub struct WebSocket {
    stream: TcpStream,
    random: File,
    buffer: Vec<u8>,
    fragments: Option<Vec<u8>>,
    closed: bool,
}

fn remaining(deadline: Instant) -> Duration {
    deadline.saturating_duration_since(Instant::now()).max(Duration::from_millis(1))
}

fn find(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    haystack.windows(needle.len()).position(|window| window == needle)
}

/// Opens `address`, sends the upgrade request for `path` with `Host: host`, and verifies `Sec-WebSocket-Accept`.
pub fn connect(address: SocketAddr, host: &str, path: &str, timeout: Duration) -> Result<WebSocket, String> {
    let deadline = Instant::now() + timeout;
    let stream = TcpStream::connect_timeout(&address, timeout).map_err(|error| error.to_string())?;
    let _ = stream.set_nodelay(true);
    let mut random = File::open("/dev/urandom").map_err(|error| error.to_string())?;
    let mut nonce = [0u8; 16];
    random.read_exact(&mut nonce).map_err(|error| error.to_string())?;
    let key = base64_encode(&nonce);
    let request = format!("GET {path} HTTP/1.1\r\nHost: {host}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: {key}\r\nSec-WebSocket-Version: 13\r\n\r\n");
    stream.set_write_timeout(Some(remaining(deadline))).map_err(|error| error.to_string())?;
    (&stream).write_all(request.as_bytes()).map_err(|error| error.to_string())?;
    let mut socket = WebSocket { stream, random, buffer: Vec::new(), fragments: None, closed: false };
    let end = loop {
        if let Some(end) = find(&socket.buffer, b"\r\n\r\n") {
            break end;
        }
        if socket.buffer.len() > MAX_HEAD {
            return Err("WebSocket handshake response too large".into());
        }
        match socket.fill(deadline) {
            Ok(()) => {}
            Err(WsError::Timeout) => return Err("WebSocket handshake timed out".into()),
            Err(WsError::Closed(reason)) => return Err(format!("WebSocket handshake failed: {reason}")),
        }
    };
    let head = String::from_utf8_lossy(&socket.buffer[..end]).into_owned();
    socket.buffer.drain(..end + 4);
    let mut lines = head.split("\r\n");
    let status = lines.next().and_then(|line| line.split(' ').nth(1)).unwrap_or("");
    if status != "101" {
        return Err(format!("Unexpected server response: {status}"));
    }
    let headers: Vec<(String, String)> = lines.filter_map(|line| line.split_once(':')).map(|(name, value)| (name.trim().to_ascii_lowercase(), value.trim().to_string())).collect();
    let header = |name: &str| headers.iter().find(|(key, _)| key == name).map(|(_, value)| value.as_str());
    if !header("upgrade").is_some_and(|value| value.eq_ignore_ascii_case("websocket")) || !header("connection").is_some_and(|value| value.split(',').any(|token| token.trim().eq_ignore_ascii_case("upgrade"))) {
        return Err("WebSocket upgrade was not confirmed".into());
    }
    let expected = base64_encode(&sha1(format!("{key}{ACCEPT_GUID}").as_bytes()));
    if header("sec-websocket-accept") != Some(expected.as_str()) {
        return Err("Invalid Sec-WebSocket-Accept".into());
    }
    if header("sec-websocket-extensions").is_some() || header("sec-websocket-protocol").is_some() {
        return Err("Server negotiated an unrequested WebSocket extension or subprotocol".into());
    }
    Ok(socket)
}

impl WebSocket {
    /// A clone whose `shutdown` unblocks reads and writes on this socket from another thread.
    pub fn abort_handle(&self) -> std::io::Result<TcpStream> {
        self.stream.try_clone()
    }

    pub fn is_closed(&self) -> bool {
        self.closed
    }

    fn fail(&mut self, reason: impl Into<String>) -> WsError {
        self.closed = true;
        let _ = self.stream.shutdown(Shutdown::Both);
        WsError::Closed(reason.into())
    }

    fn fill(&mut self, deadline: Instant) -> Result<(), WsError> {
        let mut chunk = [0u8; 65536];
        loop {
            if self.closed {
                return Err(WsError::Closed("WebSocket is closed".into()));
            }
            if Instant::now() >= deadline {
                return Err(WsError::Timeout);
            }
            let _ = self.stream.set_read_timeout(Some(remaining(deadline)));
            match self.stream.read(&mut chunk) {
                Ok(0) => return Err(self.fail("connection closed")),
                Ok(count) => {
                    self.buffer.extend_from_slice(&chunk[..count]);
                    return Ok(());
                }
                Err(error) if error.kind() == ErrorKind::Interrupted => {}
                Err(error) if matches!(error.kind(), ErrorKind::WouldBlock | ErrorKind::TimedOut) => return Err(WsError::Timeout),
                Err(error) => return Err(self.fail(error.to_string())),
            }
        }
    }

    /// One complete frame from the buffer: (fin, opcode, unmasked payload).
    fn take_frame(&mut self) -> Result<Option<(bool, u8, Vec<u8>)>, WsError> {
        if self.buffer.len() < 2 {
            return Ok(None);
        }
        let (first, second) = (self.buffer[0], self.buffer[1]);
        let (fin, opcode) = (first & 0x80 != 0, first & 0x0f);
        if first & 0x70 != 0 || second & 0x80 != 0 {
            return Err(self.fail("invalid WebSocket frame header"));
        }
        let available = self.buffer.len();
        let (length, offset) = match second & 0x7f {
            126 if available >= 4 => (u16::from_be_bytes([self.buffer[2], self.buffer[3]]) as u64, 4),
            127 if available >= 10 => (self.buffer[2..10].iter().fold(0u64, |value, &byte| value << 8 | u64::from(byte)), 10),
            126 | 127 => return Ok(None),
            short => (short as u64, 2),
        };
        if opcode >= 8 && (length > 125 || !fin) {
            return Err(self.fail("invalid WebSocket control frame"));
        }
        let pending = self.fragments.as_ref().map_or(0, Vec::len) as u64;
        if length.saturating_add(pending) > MAX_MESSAGE as u64 {
            return Err(self.fail(format!("WebSocket message exceeds {MAX_MESSAGE} bytes")));
        }
        let end = offset + length as usize;
        if available < end {
            return Ok(None);
        }
        let payload = self.buffer[offset..end].to_vec();
        self.buffer.drain(..end);
        Ok(Some((fin, opcode, payload)))
    }

    /// The next text message, answering pings and the closing handshake on the way.
    pub fn read_text(&mut self, deadline: Instant) -> Result<String, WsError> {
        loop {
            let Some((fin, opcode, payload)) = self.take_frame()? else {
                self.fill(deadline)?;
                continue;
            };
            let message = match opcode {
                0x1 if self.fragments.is_none() => {
                    if fin {
                        payload
                    } else {
                        self.fragments = Some(payload);
                        continue;
                    }
                }
                0x0 if self.fragments.is_some() => {
                    let mut assembled = self.fragments.take().unwrap_or_default();
                    assembled.extend_from_slice(&payload);
                    if !fin {
                        self.fragments = Some(assembled);
                        continue;
                    }
                    assembled
                }
                0x8 => {
                    let code = if payload.len() >= 2 { [payload[0], payload[1]] } else { 1000u16.to_be_bytes() };
                    let _ = self.write_frame(0x8, &code, Instant::now() + Duration::from_secs(1));
                    let reason = String::from_utf8_lossy(payload.get(2..).unwrap_or(&[])).into_owned();
                    return Err(self.fail(format!("WebSocket closed by peer ({}){}", u16::from_be_bytes(code), if reason.is_empty() { String::new() } else { format!(": {reason}") })));
                }
                0x9 => {
                    self.write_frame(0xA, &payload, Instant::now() + Duration::from_secs(5))?;
                    continue;
                }
                0xA => continue,
                _ => return Err(self.fail(format!("unexpected WebSocket opcode {opcode}"))),
            };
            return String::from_utf8(message).map_err(|_| self.fail("WebSocket text message is not UTF-8"));
        }
    }

    pub fn send_text(&mut self, text: &str, deadline: Instant) -> Result<(), WsError> {
        self.write_frame(0x1, text.as_bytes(), deadline)
    }

    fn write_frame(&mut self, opcode: u8, payload: &[u8], deadline: Instant) -> Result<(), WsError> {
        if self.closed {
            return Err(WsError::Closed("WebSocket is closed".into()));
        }
        let mut mask = [0u8; 4];
        if let Err(error) = self.random.read_exact(&mut mask) {
            return Err(self.fail(error.to_string()));
        }
        let mut frame = Vec::with_capacity(payload.len() + 14);
        frame.push(0x80 | opcode);
        match payload.len() {
            length @ 0..=125 => frame.push(0x80 | length as u8),
            length @ 126..=0xffff => {
                frame.push(0x80 | 126);
                frame.extend_from_slice(&(length as u16).to_be_bytes());
            }
            length => {
                frame.push(0x80 | 127);
                frame.extend_from_slice(&(length as u64).to_be_bytes());
            }
        }
        frame.extend_from_slice(&mask);
        frame.extend(payload.iter().enumerate().map(|(index, byte)| byte ^ mask[index % 4]));
        let _ = self.stream.set_write_timeout(Some(remaining(deadline)));
        match self.stream.write_all(&frame) {
            Ok(()) => Ok(()),
            Err(error) => Err(self.fail(error.to_string())),
        }
    }

    /// Best-effort closing handshake, then the socket is shut down.
    pub fn close(&mut self) {
        if !self.closed {
            let _ = self.write_frame(0x8, &1000u16.to_be_bytes(), Instant::now() + Duration::from_millis(500));
            self.closed = true;
            let _ = self.stream.shutdown(Shutdown::Both);
        }
    }
}

const BASE64: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

pub fn base64_encode(data: &[u8]) -> String {
    let mut out = String::with_capacity(data.len().div_ceil(3) * 4);
    for chunk in data.chunks(3) {
        let value = (u32::from(chunk[0]) << 16) | (u32::from(*chunk.get(1).unwrap_or(&0)) << 8) | u32::from(*chunk.get(2).unwrap_or(&0));
        for index in 0..4 {
            if index <= chunk.len() {
                out.push(BASE64[(value >> (18 - 6 * index) & 0x3f) as usize] as char);
            } else {
                out.push('=');
            }
        }
    }
    out
}

/// Strict standard base64 (padded, no whitespace); `None` for anything else.
pub fn base64_decode(text: &str) -> Option<Vec<u8>> {
    let bytes = text.as_bytes();
    if bytes.len() % 4 != 0 {
        return None;
    }
    let mut out = Vec::with_capacity(bytes.len() / 4 * 3);
    for (index, chunk) in bytes.chunks(4).enumerate() {
        let last = index + 1 == bytes.len() / 4;
        let padding = chunk.iter().rev().take_while(|&&byte| byte == b'=').count();
        if padding > 2 || (padding > 0 && !last) {
            return None;
        }
        let mut value = 0u32;
        for &byte in &chunk[..4 - padding] {
            let sextet = BASE64.iter().position(|&symbol| symbol == byte)? as u32;
            value = value << 6 | sextet;
        }
        value <<= 6 * padding as u32;
        let decoded = [(value >> 16) as u8, (value >> 8) as u8, value as u8];
        out.extend_from_slice(&decoded[..3 - padding]);
    }
    Some(out)
}

/// SHA-1 (FIPS 180-4); used only for the handshake accept key.
fn sha1(data: &[u8]) -> [u8; 20] {
    let mut state: [u32; 5] = [0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476, 0xc3d2e1f0];
    let mut message = data.to_vec();
    message.push(0x80);
    while message.len() % 64 != 56 {
        message.push(0);
    }
    message.extend_from_slice(&((data.len() as u64) * 8).to_be_bytes());
    for block in message.chunks(64) {
        let mut words = [0u32; 80];
        for (index, word) in block.chunks(4).enumerate() {
            words[index] = u32::from_be_bytes([word[0], word[1], word[2], word[3]]);
        }
        for index in 16..80 {
            words[index] = (words[index - 3] ^ words[index - 8] ^ words[index - 14] ^ words[index - 16]).rotate_left(1);
        }
        let [mut a, mut b, mut c, mut d, mut e] = state;
        for (index, &word) in words.iter().enumerate() {
            let (f, k) = match index {
                0..=19 => ((b & c) | (!b & d), 0x5a827999),
                20..=39 => (b ^ c ^ d, 0x6ed9eba1),
                40..=59 => ((b & c) | (b & d) | (c & d), 0x8f1bbcdc),
                _ => (b ^ c ^ d, 0xca62c1d6),
            };
            let next = a.rotate_left(5).wrapping_add(f).wrapping_add(e).wrapping_add(k).wrapping_add(word);
            e = d;
            d = c;
            c = b.rotate_left(30);
            b = a;
            a = next;
        }
        for (slot, value) in state.iter_mut().zip([a, b, c, d, e]) {
            *slot = slot.wrapping_add(value);
        }
    }
    let mut digest = [0u8; 20];
    for (index, value) in state.iter().enumerate() {
        digest[index * 4..index * 4 + 4].copy_from_slice(&value.to_be_bytes());
    }
    digest
}
