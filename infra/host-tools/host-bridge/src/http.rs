//! Minimal HTTP/1.1 over a unix socket (server) and loopback TCP (client).
//!
//! Only what the bridge protocol needs: one request per connection (`Connection: close`), bodies framed by
//! `Content-Length` or chunked transfer encoding, no pipelining, no upgrades, no redirects.
use std::io::{ErrorKind, Read, Write};
use std::net::{SocketAddr, TcpStream, ToSocketAddrs};
use std::os::unix::net::UnixStream;
use std::time::{Duration, Instant};

const MAX_HEAD: usize = 64 * 1024;

pub struct Head {
    pub method: String,
    pub path: String,
    headers: Vec<(String, String)>,
}

impl Head {
    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers.iter().find(|(key, _)| key.eq_ignore_ascii_case(name)).map(|(_, value)| value.as_str())
    }
}

#[derive(Debug)]
pub enum BodyError {
    TooLarge,
    Malformed,
    Io,
}

/// A request whose head has been parsed; the body is read on demand so the caller can authenticate first.
pub struct Connection {
    stream: UnixStream,
    buffer: Vec<u8>,
}

impl Connection {
    pub fn new(stream: UnixStream) -> Connection {
        Connection { stream, buffer: Vec::new() }
    }

    pub fn set_timeout(&self, timeout: Duration) {
        let _ = self.stream.set_read_timeout(Some(timeout));
        let _ = self.stream.set_write_timeout(Some(timeout));
    }

    pub fn read_head(&mut self) -> Result<Head, BodyError> {
        let end = loop {
            if let Some(position) = find(&self.buffer, b"\r\n\r\n") {
                break position;
            }
            if self.buffer.len() > MAX_HEAD {
                return Err(BodyError::TooLarge);
            }
            self.fill()?;
        };
        let head = String::from_utf8_lossy(&self.buffer[..end]).into_owned();
        self.buffer.drain(..end + 4);
        let mut lines = head.split("\r\n");
        let request_line = lines.next().ok_or(BodyError::Malformed)?;
        let mut parts = request_line.split(' ');
        let (method, path) = match (parts.next(), parts.next(), parts.next()) {
            (Some(method), Some(path), Some(version)) if version.starts_with("HTTP/1.") => (method.to_string(), path.to_string()),
            _ => return Err(BodyError::Malformed),
        };
        let headers = lines
            .filter_map(|line| line.split_once(':').map(|(key, value)| (key.trim().to_string(), value.trim().to_string())))
            .collect();
        Ok(Head { method, path, headers })
    }

    /// Reads the request body, refusing anything over `limit` bytes.
    pub fn read_body(&mut self, head: &Head, limit: usize) -> Result<Vec<u8>, BodyError> {
        if head.header("transfer-encoding").is_some_and(|value| value.to_ascii_lowercase().contains("chunked")) {
            return self.read_chunked(limit);
        }
        let length: usize = match head.header("content-length") {
            Some(value) => value.parse().map_err(|_| BodyError::Malformed)?,
            None => 0,
        };
        if length > limit {
            return Err(BodyError::TooLarge);
        }
        while self.buffer.len() < length {
            self.fill()?;
        }
        Ok(self.buffer.drain(..length).collect())
    }

    fn read_chunked(&mut self, limit: usize) -> Result<Vec<u8>, BodyError> {
        let mut body = Vec::new();
        loop {
            let line_end = loop {
                if let Some(position) = find(&self.buffer, b"\r\n") {
                    break position;
                }
                self.fill()?;
            };
            let size_text = String::from_utf8_lossy(&self.buffer[..line_end]).into_owned();
            self.buffer.drain(..line_end + 2);
            let size = usize::from_str_radix(size_text.split(';').next().unwrap_or("").trim(), 16).map_err(|_| BodyError::Malformed)?;
            if size == 0 {
                // Trailers (if any) end at an empty line.
                loop {
                    let end = loop {
                        if let Some(position) = find(&self.buffer, b"\r\n") {
                            break position;
                        }
                        self.fill()?;
                    };
                    let empty = end == 0;
                    self.buffer.drain(..end + 2);
                    if empty {
                        return Ok(body);
                    }
                }
            }
            if body.len() + size > limit {
                return Err(BodyError::TooLarge);
            }
            while self.buffer.len() < size + 2 {
                self.fill()?;
            }
            body.extend_from_slice(&self.buffer[..size]);
            self.buffer.drain(..size + 2);
        }
    }

    fn fill(&mut self) -> Result<(), BodyError> {
        let mut chunk = [0u8; 16384];
        match self.stream.read(&mut chunk) {
            Ok(0) => Err(BodyError::Io),
            Ok(count) => {
                self.buffer.extend_from_slice(&chunk[..count]);
                Ok(())
            }
            Err(error) if error.kind() == ErrorKind::Interrupted => Ok(()),
            Err(_) => Err(BodyError::Io),
        }
    }

    pub fn respond(&mut self, status: u16, body: &[u8]) {
        let reason = match status {
            200 => "OK",
            401 => "Unauthorized",
            403 => "Forbidden",
            404 => "Not Found",
            409 => "Conflict",
            413 => "Payload Too Large",
            422 => "Unprocessable Entity",
            503 => "Service Unavailable",
            _ => "Error",
        };
        let head = format!("HTTP/1.1 {status} {reason}\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n", body.len());
        // The peer may already be gone; a failed response write has no useful recovery.
        let _ = self.stream.write_all(head.as_bytes()).and_then(|()| self.stream.write_all(body)).and_then(|()| self.stream.flush());
        let _ = self.stream.shutdown(std::net::Shutdown::Write);
    }

    /// After an early response (e.g. 413) the peer may still be sending; swallow what is left so its writes do not fail.
    pub fn drain(&mut self) {
        let _ = self.stream.set_read_timeout(Some(Duration::from_secs(2)));
        let (mut total, mut chunk) = (0usize, [0u8; 65536]);
        while total < 64 * 1024 * 1024 {
            match self.stream.read(&mut chunk) {
                Ok(0) | Err(_) => break,
                Ok(count) => total += count,
            }
        }
    }
}

fn find(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    haystack.windows(needle.len()).position(|window| window == needle)
}

/// A loopback-only HTTP POST used for the Control authorization callback.
pub fn post_json(authority: &str, path: &str, bearer: &str, body: &[u8], timeout: Duration) -> Result<(u16, Vec<u8>), String> {
    let deadline = Instant::now() + timeout;
    let address: SocketAddr = authority.to_socket_addrs().map_err(|error| error.to_string())?.next().ok_or("authorization endpoint did not resolve")?;
    let mut stream = TcpStream::connect_timeout(&address, timeout).map_err(|error| error.to_string())?;
    let remaining = |deadline: Instant| deadline.saturating_duration_since(Instant::now()).max(Duration::from_millis(1));
    let _ = stream.set_write_timeout(Some(remaining(deadline)));
    let request = format!(
        "POST {path} HTTP/1.1\r\nhost: {authority}\r\nauthorization: Bearer {bearer}\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n",
        body.len()
    );
    stream.write_all(request.as_bytes()).and_then(|()| stream.write_all(body)).map_err(|error| error.to_string())?;
    let mut raw = Vec::new();
    let mut chunk = [0u8; 16384];
    loop {
        let _ = stream.set_read_timeout(Some(remaining(deadline)));
        match stream.read(&mut chunk) {
            Ok(0) => break,
            Ok(count) => {
                raw.extend_from_slice(&chunk[..count]);
                if raw.len() > 8 * 1024 * 1024 {
                    return Err("authorization response too large".into());
                }
            }
            Err(error) if error.kind() == ErrorKind::Interrupted => {}
            Err(error) if matches!(error.kind(), ErrorKind::TimedOut | ErrorKind::WouldBlock) => return Err("authorization request timed out".into()),
            Err(error) => return Err(error.to_string()),
        }
        if Instant::now() >= deadline {
            return Err("authorization request timed out".into());
        }
    }
    let split = find(&raw, b"\r\n\r\n").ok_or("malformed authorization response")?;
    let head = String::from_utf8_lossy(&raw[..split]).into_owned();
    let mut lines = head.split("\r\n");
    let status: u16 = lines.next().and_then(|line| line.split(' ').nth(1)).and_then(|code| code.parse().ok()).ok_or("malformed authorization status")?;
    if (300..400).contains(&status) {
        return Err("authorization endpoint redirected".into());
    }
    let chunked = lines.clone().any(|line| line.to_ascii_lowercase().starts_with("transfer-encoding:") && line.to_ascii_lowercase().contains("chunked"));
    let payload = &raw[split + 4..];
    let body = if chunked { dechunk(payload).ok_or("malformed chunked authorization response")? } else { payload.to_vec() };
    Ok((status, body))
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
