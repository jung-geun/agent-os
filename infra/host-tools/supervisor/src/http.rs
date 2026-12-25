//! One HTTP/1.1 request to Control (loopback) or the host bridge (Unix socket). One connection per request, one deadline for all of it.
use std::io::{ErrorKind, Read, Write};
use std::net::{Ipv4Addr, SocketAddr, TcpStream};
use std::os::unix::net::UnixStream;
use std::path::Path;
use std::time::{Duration, Instant};

const MAX_BODY: usize = 8 * 1024 * 1024;

pub enum Target<'a> {
    Tcp(u16),
    Unix(&'a Path),
}
#[derive(Debug)]
pub enum Failure {
    TimedOut,
    Other(String),
}
impl std::fmt::Display for Failure {
    fn fmt(&self, out: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Failure::TimedOut => out.write_str("The operation was aborted due to timeout"),
            Failure::Other(message) => out.write_str(message),
        }
    }
}
impl From<std::io::Error> for Failure {
    fn from(error: std::io::Error) -> Failure {
        match error.kind() {
            ErrorKind::WouldBlock | ErrorKind::TimedOut => Failure::TimedOut,
            _ => Failure::Other(error.to_string()),
        }
    }
}
enum Stream {
    Tcp(TcpStream),
    Unix(UnixStream),
}
impl Stream {
    fn limit(&self, until: Instant) -> Result<(), Failure> {
        let left = until.saturating_duration_since(Instant::now());
        if left.is_zero() {
            return Err(Failure::TimedOut);
        }
        match self {
            Stream::Tcp(stream) => stream.set_read_timeout(Some(left)).and_then(|()| stream.set_write_timeout(Some(left)))?,
            Stream::Unix(stream) => stream.set_read_timeout(Some(left)).and_then(|()| stream.set_write_timeout(Some(left)))?,
        }
        Ok(())
    }
    fn read(&mut self, buffer: &mut [u8], until: Instant) -> Result<usize, Failure> {
        loop {
            self.limit(until)?;
            let result = match self {
                Stream::Tcp(stream) => stream.read(buffer),
                Stream::Unix(stream) => stream.read(buffer),
            };
            match result {
                Err(error) if error.kind() == ErrorKind::Interrupted => {}
                result => return Ok(result?),
            }
        }
    }
}

pub struct Request<'a> {
    pub target: Target<'a>,
    pub path: &'a str,
    pub host: Option<&'a str>,
    pub bearer: Option<&'a str>,
    /// A JSON body makes it a POST.
    pub body: Option<&'a str>,
    pub timeout: Duration,
}
/// (status, body)
pub fn send(request: &Request) -> Result<(u16, Vec<u8>), Failure> {
    let until = Instant::now() + request.timeout;
    let (mut stream, own_host) = match request.target {
        Target::Tcp(port) => {
            let stream = TcpStream::connect_timeout(&SocketAddr::from((Ipv4Addr::LOCALHOST, port)), request.timeout)?;
            let _ = stream.set_nodelay(true);
            (Stream::Tcp(stream), format!("127.0.0.1:{port}"))
        }
        Target::Unix(path) => (Stream::Unix(UnixStream::connect(path)?), "localhost".to_string()),
    };
    let mut head = format!("{} {} HTTP/1.1\r\nhost: {}\r\nconnection: close\r\naccept: */*\r\n", if request.body.is_some() { "POST" } else { "GET" }, request.path, request.host.unwrap_or(&own_host));
    if let Some(token) = request.bearer {
        head += &format!("authorization: Bearer {token}\r\n");
    }
    if let Some(body) = request.body {
        head += &format!("content-type: application/json\r\ncontent-length: {}\r\n", body.len());
    }
    head += "\r\n";
    head += request.body.unwrap_or("");
    stream.limit(until)?;
    match &mut stream {
        Stream::Tcp(stream) => stream.write_all(head.as_bytes())?,
        Stream::Unix(stream) => stream.write_all(head.as_bytes())?,
    }
    let mut data = Vec::new();
    let mut buffer = [0u8; 8192];
    let end = loop {
        if let Some(at) = data.windows(4).position(|window| window == b"\r\n\r\n") {
            break at;
        }
        let count = stream.read(&mut buffer, until)?;
        if count == 0 || data.len() > 64 * 1024 {
            return Err(Failure::Other("other side closed".into()));
        }
        data.extend_from_slice(&buffer[..count]);
    };
    let head = String::from_utf8_lossy(&data[..end]).to_ascii_lowercase();
    let status = head.split(' ').nth(1).and_then(|status| status.parse::<u16>().ok()).ok_or_else(|| Failure::Other("Invalid HTTP response".into()))?;
    let header = |name: &str| head.split("\r\n").skip(1).find_map(|line| line.strip_prefix(name)?.strip_prefix(':').map(|value| value.trim().to_string()));
    let mut body = data.split_off(end + 4);
    let chunked = header("transfer-encoding").is_some_and(|value| value.contains("chunked"));
    let length = header("content-length").and_then(|value| value.parse::<usize>().ok());
    if status == 204 || status == 304 {
        return Ok((status, Vec::new()));
    }
    loop {
        if chunked {
            if let Some(whole) = unchunk(&body) {
                return Ok((status, whole));
            }
        } else if let Some(length) = length {
            if body.len() >= length {
                body.truncate(length);
                return Ok((status, body));
            }
        }
        let count = stream.read(&mut buffer, until)?;
        if count == 0 {
            return if chunked || length.is_some() { Err(Failure::Other("other side closed".into())) } else { Ok((status, body)) };
        }
        body.extend_from_slice(&buffer[..count]);
        if body.len() > MAX_BODY {
            return Err(Failure::Other("Response too large".into()));
        }
    }
}
/// The decoded body once its last chunk is there.
fn unchunk(mut data: &[u8]) -> Option<Vec<u8>> {
    let mut out = Vec::new();
    loop {
        let line = data.windows(2).position(|window| window == b"\r\n")?;
        let size = usize::from_str_radix(std::str::from_utf8(&data[..line]).ok()?.split(';').next()?.trim(), 16).ok()?;
        if size == 0 {
            return Some(out);
        }
        let from = line + 2;
        out.extend_from_slice(data.get(from..from.checked_add(size)?)?);
        data = data.get(from + size + 2..)?;
    }
}

#[cfg(test)]
mod tests {
    use super::unchunk;
    #[test]
    fn chunked_bodies() {
        assert_eq!(unchunk(b"3\r\nabc\r\nA;x=1\r\n0123456789\r\n0\r\n\r\n"), Some(b"abc0123456789".to_vec()));
        assert_eq!(unchunk(b"3\r\nabc\r\n"), None);
        assert_eq!(unchunk(b"5\r\nab"), None);
    }
}
