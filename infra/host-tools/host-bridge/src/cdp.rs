//! Chrome DevTools Protocol client: `GET <endpoint>/json/version/` discovery (as Playwright's `connectOverCDP` does),
//! then JSON-RPC over one browser WebSocket with flattened target sessions (`sessionId` on every message).
//!
//! The WebSocket is opened to the same loopback address the registered endpoint resolved to; only the path of the
//! advertised `webSocketDebuggerUrl` is used, so discovery cannot redirect the bridge to another host.
use std::io::{ErrorKind, Read, Write};
use std::net::{SocketAddr, TcpStream, ToSocketAddrs};
use std::time::{Duration, Instant};

use crate::json::{self, Json};
use crate::schema::url;
use crate::ws::{self, WebSocket, WsError};

#[derive(Debug)]
pub enum Fail {
    Timeout,
    Closed,
    /// A CDP error response (`error.message`) or an unusable message.
    Remote(String),
}

pub enum Incoming {
    Response { id: u64, outcome: Result<Json, String> },
    Event { session: Option<String>, method: String, params: Json },
}

pub struct Cdp {
    socket: WebSocket,
    next_id: u64,
}

const MAX_DISCOVERY_RESPONSE: usize = 1024 * 1024;

fn remaining(deadline: Instant) -> Duration {
    deadline.saturating_duration_since(Instant::now()).max(Duration::from_millis(1))
}

fn find(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    haystack.windows(needle.len()).position(|window| window == needle)
}

fn dechunk(mut data: &[u8]) -> Option<Vec<u8>> {
    let mut out = Vec::new();
    loop {
        let line_end = find(data, b"\r\n")?;
        let size = usize::from_str_radix(String::from_utf8_lossy(&data[..line_end]).split(';').next()?.trim(), 16).ok()?;
        data = &data[line_end + 2..];
        if size == 0 {
            return Some(out);
        }
        if data.len() < size + 2 {
            return None;
        }
        out.extend_from_slice(&data[..size]);
        data = &data[size + 2..];
    }
}

/// HTTP/1.1 GET over an already connected loopback stream; `Connection: close`, body framed by length, chunks or EOF.
fn http_get(mut stream: TcpStream, host: &str, path: &str, deadline: Instant) -> Result<(u16, Vec<u8>), String> {
    let _ = stream.set_write_timeout(Some(remaining(deadline)));
    stream.write_all(format!("GET {path} HTTP/1.1\r\nHost: {host}\r\nAccept: application/json\r\nConnection: close\r\n\r\n").as_bytes()).map_err(|error| error.to_string())?;
    let mut raw = Vec::new();
    let mut chunk = [0u8; 16384];
    loop {
        if let Some(split) = find(&raw, b"\r\n\r\n") {
            let head = String::from_utf8_lossy(&raw[..split]).to_ascii_lowercase();
            let length = head.split("\r\n").find_map(|line| line.strip_prefix("content-length:")).and_then(|value| value.trim().parse::<usize>().ok());
            if length.is_some_and(|length| raw.len() >= split + 4 + length) {
                break;
            }
        }
        if Instant::now() >= deadline {
            return Err("timed out".into());
        }
        let _ = stream.set_read_timeout(Some(remaining(deadline)));
        match stream.read(&mut chunk) {
            Ok(0) => break,
            Ok(count) => {
                raw.extend_from_slice(&chunk[..count]);
                if raw.len() > MAX_DISCOVERY_RESPONSE {
                    return Err("response too large".into());
                }
            }
            Err(error) if error.kind() == ErrorKind::Interrupted => {}
            Err(error) if matches!(error.kind(), ErrorKind::WouldBlock | ErrorKind::TimedOut) => return Err("timed out".into()),
            Err(error) => return Err(error.to_string()),
        }
    }
    let split = find(&raw, b"\r\n\r\n").ok_or("malformed HTTP response")?;
    let head = String::from_utf8_lossy(&raw[..split]).into_owned();
    let mut lines = head.split("\r\n");
    let status: u16 = lines.next().and_then(|line| line.split(' ').nth(1)).and_then(|code| code.parse().ok()).ok_or("malformed HTTP status")?;
    let lower: Vec<String> = lines.map(str::to_ascii_lowercase).collect();
    let chunked = lower.iter().any(|line| line.starts_with("transfer-encoding:") && line.contains("chunked"));
    let length = lower.iter().find_map(|line| line.strip_prefix("content-length:")).and_then(|value| value.trim().parse::<usize>().ok());
    let payload = &raw[split + 4..];
    let body = if chunked {
        dechunk(payload).ok_or("malformed chunked HTTP response")?
    } else if let Some(length) = length {
        payload.get(..length).ok_or("truncated HTTP response")?.to_vec()
    } else {
        payload.to_vec()
    };
    Ok((status, body))
}

impl Cdp {
    /// Discovers and opens the browser WebSocket of a registered `http://` loopback endpoint within `timeout`.
    pub fn connect(endpoint: &str, timeout: Duration) -> Result<Cdp, String> {
        let deadline = Instant::now() + timeout;
        let parsed = url::parse(endpoint).ok_or("Invalid URL")?;
        if parsed.scheme != "http" {
            return Err("only http:// CDP endpoints are supported".into());
        }
        let hostname = parsed.hostname();
        let port = parsed.port.unwrap_or(80);
        let authority = if parsed.port.is_some() { format!("{hostname}:{port}") } else { hostname.clone() };
        let addresses: Vec<SocketAddr> = (hostname.trim_start_matches('[').trim_end_matches(']'), port).to_socket_addrs().map_err(|error| error.to_string())?.filter(|address| address.ip().is_loopback()).collect();
        if addresses.is_empty() {
            return Err(format!("{hostname} does not resolve to a loopback address"));
        }
        let mut last_error = String::new();
        let mut connected = None;
        for address in addresses {
            match TcpStream::connect_timeout(&address, remaining(deadline)) {
                Ok(stream) => {
                    connected = Some((address, stream));
                    break;
                }
                Err(error) => last_error = format!("connect {} {address}", error_code(&error)),
            }
        }
        let (address, stream) = connected.ok_or(last_error)?;
        let base = if parsed.path.ends_with('/') { parsed.path.clone() } else { format!("{}/", parsed.path) };
        let (status, body) = http_get(stream, &authority, &format!("{base}json/version/"), deadline)?;
        if status != 200 {
            return Err(format!("Unexpected status {status} when connecting to {endpoint}json/version/"));
        }
        let version = json::parse(&body).map_err(|error| format!("Invalid /json/version/ response: {error}"))?;
        let advertised = version.get("webSocketDebuggerUrl").and_then(Json::as_str).ok_or("/json/version/ has no webSocketDebuggerUrl")?;
        let socket_url = url::parse(advertised).filter(|socket_url| socket_url.scheme == "ws").ok_or("webSocketDebuggerUrl is not a ws:// URL")?;
        let path = format!("{}{}", socket_url.path, socket_url.search());
        let socket = ws::connect(address, &authority, &path, remaining(deadline))?;
        Ok(Cdp { socket, next_id: 1 })
    }

    /// See `WebSocket::abort_handle`.
    pub fn abort_handle(&self) -> Result<TcpStream, String> {
        self.socket.abort_handle().map_err(|error| error.to_string())
    }

    pub fn is_connected(&self) -> bool {
        !self.socket.is_closed()
    }

    /// Writes one command and returns its id; the response arrives through `next`.
    pub fn send(&mut self, session: Option<&str>, method: &str, params: Json, deadline: Instant) -> Result<u64, Fail> {
        let id = self.next_id;
        self.next_id += 1;
        let mut members = vec![("id", Json::from(id)), ("method", method.into()), ("params", params)];
        if let Some(session) = session {
            members.push(("sessionId", session.into()));
        }
        self.socket.send_text(&Json::object(members).stringify(), deadline).map_err(|error| match error {
            WsError::Timeout => Fail::Timeout,
            WsError::Closed(_) => Fail::Closed,
        })?;
        Ok(id)
    }

    /// The next response or event.
    pub fn next(&mut self, deadline: Instant) -> Result<Incoming, Fail> {
        let text = self.socket.read_text(deadline).map_err(|error| match error {
            WsError::Timeout => Fail::Timeout,
            WsError::Closed(_) => Fail::Closed,
        })?;
        let message = json::parse(text.as_bytes()).map_err(|error| Fail::Remote(format!("Malformed CDP message: {error}")))?;
        if let Some(id) = message.get("id").and_then(Json::as_f64) {
            let outcome = match message.get("error") {
                Some(error) => Err(error.get("message").and_then(Json::as_str).unwrap_or("Protocol error").to_string()),
                None => Ok(message.get("result").cloned().unwrap_or(Json::Object(Vec::new()))),
            };
            return Ok(Incoming::Response { id: id as u64, outcome });
        }
        let method = message.get("method").and_then(Json::as_str).ok_or_else(|| Fail::Remote("Malformed CDP message".into()))?.to_string();
        let session = message.get("sessionId").and_then(Json::as_str).map(str::to_string);
        let params = message.get("params").cloned().unwrap_or(Json::Object(Vec::new()));
        Ok(Incoming::Event { session, method, params })
    }

    pub fn close(&mut self) {
        self.socket.close();
    }
}

/// Node-style error code for connection failures (`ECONNREFUSED`, ...), falling back to the OS message.
fn error_code(error: &std::io::Error) -> String {
    match error.kind() {
        ErrorKind::ConnectionRefused => "ECONNREFUSED".into(),
        ErrorKind::TimedOut | ErrorKind::WouldBlock => "ETIMEDOUT".into(),
        ErrorKind::AddrNotAvailable => "EADDRNOTAVAIL".into(),
        _ => error.to_string(),
    }
}
