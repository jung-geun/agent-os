//! The Control router (docs/zero-downtime-update.md §1): owns 127.0.0.1:<controlPort> and joins every new TCP connection to the active
//! generation's internal port. A connection stays with the generation it was joined to for its whole life; switching the target only
//! changes where new ones go. Layer 4: HTTP, SSE and WebSocket bytes pass untouched.
//!
//! One thread and poll(2) (the same call on macOS and Linux). Bytes go through one shared buffer; only what the receiving side does not
//! take is kept, and its sender is not read again until that is gone, so an idle connection costs two descriptors and a few words, and a
//! slow reader slows its own sender only. An end of stream is passed on in its own direction (half-close).
use crate::sys::{self, PollFd, POLLERR, POLLHUP, POLLIN, POLLNVAL, POLLOUT};
use std::collections::BTreeMap;
use std::io::{ErrorKind, Read, Write};
use std::net::{Shutdown, TcpListener, TcpStream};
use std::os::fd::{AsRawFd, RawFd};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

const CHUNK: usize = 64 * 1024;
/// Rounds one connection may move data before the others get their turn.
const ROUNDS: usize = 8;
/// A client that neither closes nor sends for this long after its generation ended the connection is let go.
const LINGER: Duration = Duration::from_secs(30);
/// A client that got its answer and then ended its side has gone (a browser tab, a WebSocket): the connection is over once the generation
/// has been quiet for this long. One that ended its side before any answer came (half-close) keeps waiting for it.
const QUIET: Duration = Duration::from_millis(50);

type OnError = Box<dyn Fn(String) + Send + Sync>;

pub struct Router {
    target: Mutex<Option<(Arc<str>, u16)>>,
    open: Mutex<BTreeMap<Arc<str>, usize>>,
    accepted: AtomicU64,
    refused: AtomicU64,
    closing: AtomicBool,
    cut: AtomicBool,
    done: (Mutex<bool>, Condvar),
    wake: (RawFd, RawFd),
    port: u16,
}

impl Router {
    /// Listens on 127.0.0.1:`port` (0: any) and serves on its own thread until `close`.
    pub fn listen(port: u16, on_error: OnError) -> std::io::Result<Arc<Router>> {
        let listener = TcpListener::bind(("127.0.0.1", port))?;
        listener.set_nonblocking(true)?;
        sys::set_backlog(listener.as_raw_fd(), 511);
        let router = Arc::new(Router {
            target: Mutex::new(None),
            open: Mutex::new(BTreeMap::new()),
            accepted: AtomicU64::new(0),
            refused: AtomicU64::new(0),
            closing: AtomicBool::new(false),
            cut: AtomicBool::new(false),
            done: (Mutex::new(false), Condvar::new()),
            wake: sys::pipe()?,
            port: listener.local_addr()?.port(),
        });
        let shared = router.clone();
        std::thread::Builder::new().name("router".into()).stack_size(256 * 1024).spawn(move || {
            Loop { shared: &shared, on_error, connections: Vec::new(), buffer: vec![0; CHUNK] }.run(listener);
            *shared.done.0.lock().unwrap() = true;
            shared.done.1.notify_all();
        })?;
        Ok(router)
    }
    pub fn port(&self) -> u16 {
        self.port
    }
    /// Switches where new connections go; open ones stay where they are.
    pub fn set_target(&self, target: Option<(&str, u16)>) {
        *self.target.lock().unwrap() = target.map(|(id, port)| (Arc::from(id), port));
    }
    pub fn target(&self) -> Option<(String, u16)> {
        self.target.lock().unwrap().as_ref().map(|(id, port)| (id.to_string(), *port))
    }
    /// (open connections per generation, accepted, refused)
    pub fn stats(&self) -> (Vec<(String, usize)>, u64, u64) {
        let open = self.open.lock().unwrap().iter().map(|(id, count)| (id.to_string(), *count)).collect();
        (open, self.accepted.load(Ordering::SeqCst), self.refused.load(Ordering::SeqCst))
    }
    /// Stops accepting; open connections end by themselves, or are cut with `force`.
    pub fn close(&self, force: bool) {
        if force {
            self.cut.store(true, Ordering::SeqCst);
        }
        self.closing.store(true, Ordering::SeqCst);
        sys::notify(self.wake.1);
    }
    /// Waits until the port is given back and every connection ended.
    pub fn wait_closed(&self, limit: Duration) -> bool {
        let (done, changed) = &self.done;
        let (done, _) = changed.wait_timeout_while(done.lock().unwrap(), limit, |done| !*done).unwrap();
        *done
    }
    fn count(&self, id: &Arc<str>, change: isize) {
        let target = self.target.lock().unwrap().as_ref().map(|(target, _)| target.clone());
        let mut open = self.open.lock().unwrap();
        let count = open.entry(id.clone()).or_insert(0);
        *count = count.saturating_add_signed(change);
        if *count == 0 && target.as_ref() != Some(id) {
            open.remove(id);
        }
    }
}

/// One direction of a connection.
#[derive(Default)]
struct Flow {
    /// What the receiver has not taken yet (from `sent` on).
    kept: Vec<u8>,
    sent: usize,
    /// The sender ended its stream.
    ended: bool,
    /// That end was passed on.
    passed: bool,
}
impl Flow {
    fn pending(&self) -> bool {
        !self.kept.is_empty()
    }
    fn wants_read(&self) -> bool {
        !self.ended && !self.pending()
    }
    /// Moves what is there. False: the connection broke.
    fn pump(&mut self, from: &TcpStream, to: &TcpStream, buffer: &mut [u8], readable: bool, moved: &mut bool) -> bool {
        if self.pending() {
            match send(to, &self.kept[self.sent..]) {
                Some(count) => {
                    *moved |= count > 0;
                    self.sent += count;
                }
                None => return false,
            }
            if self.sent < self.kept.len() {
                return true;
            }
            self.kept = Vec::new();
            self.sent = 0;
        }
        if readable && !self.ended {
            for _ in 0..ROUNDS {
                let count = match (&*from).read(buffer) {
                    Ok(0) => {
                        self.ended = true;
                        break;
                    }
                    Ok(count) => count,
                    Err(error) if error.kind() == ErrorKind::WouldBlock => break,
                    Err(error) if error.kind() == ErrorKind::Interrupted => continue,
                    Err(_) => return false,
                };
                *moved = true;
                match send(to, &buffer[..count]) {
                    Some(sent) if sent < count => {
                        self.kept = buffer[sent..count].to_vec();
                        break;
                    }
                    Some(_) => {}
                    None => return false,
                }
            }
        }
        if self.ended && !self.passed && !self.pending() {
            self.passed = true;
            // Fails only when the other side is gone, which its own events tell.
            let _ = to.shutdown(Shutdown::Write);
        }
        true
    }
}
/// Bytes the socket took now (0 when it is full); None when it broke.
fn send(mut to: &TcpStream, data: &[u8]) -> Option<usize> {
    let mut sent = 0;
    while sent < data.len() {
        match to.write(&data[sent..]) {
            Ok(0) => return None,
            Ok(count) => sent += count,
            Err(error) if error.kind() == ErrorKind::WouldBlock => break,
            Err(error) if error.kind() == ErrorKind::Interrupted => {}
            Err(_) => return None,
        }
    }
    Some(sent)
}

struct Connection {
    generation: Arc<str>,
    client: TcpStream,
    upstream: TcpStream,
    connected: bool,
    request: Flow,
    response: Flow,
    /// Bytes came back since the client last sent some.
    answered: bool,
    last: Instant,
}
impl Connection {
    fn wanted(&self) -> (i16, i16) {
        if !self.connected {
            return (0, POLLOUT);
        }
        let side = |reads: &Flow, writes: &Flow| (if reads.wants_read() { POLLIN } else { 0 }) | (if writes.pending() { POLLOUT } else { 0 });
        (side(&self.request, &self.response), side(&self.response, &self.request))
    }
    /// False: the connection is over.
    fn step(&mut self, client: i16, upstream: i16, buffer: &mut [u8]) -> bool {
        const BROKEN: i16 = POLLERR | POLLNVAL;
        let (mut asked, mut moved) = (false, false);
        if !self.connected {
            if upstream & BROKEN != 0 || !matches!(self.upstream.take_error(), Ok(None)) || self.upstream.peer_addr().is_err() {
                return false;
            }
            self.connected = true;
            return true;
        }
        if (client | upstream) & BROKEN != 0 {
            // What the generation sent before it broke still goes out when it can.
            if client & BROKEN == 0 {
                self.response.pump(&self.upstream, &self.client, buffer, true, &mut moved);
            }
            return false;
        }
        let (from_client, from_upstream) = (client & (POLLIN | POLLHUP) != 0, upstream & (POLLIN | POLLHUP) != 0);
        if (from_client || upstream & (POLLOUT | POLLHUP) != 0) && !self.request.pump(&self.client, &self.upstream, buffer, from_client, &mut asked) {
            // The generation closed while the client still sent (a refused upload): its answer goes out first.
            self.response.pump(&self.upstream, &self.client, buffer, true, &mut moved);
            return false;
        }
        if (from_upstream || client & (POLLOUT | POLLHUP) != 0) && !self.response.pump(&self.upstream, &self.client, buffer, from_upstream, &mut moved) {
            return false;
        }
        if asked || moved {
            self.answered = moved;
            self.last = Instant::now();
        }
        !(self.request.passed && self.response.passed)
    }
    /// How long the connection may stay without a byte moving; None: as long as it likes.
    fn patience(&self) -> Option<Duration> {
        if self.response.passed {
            Some(LINGER)
        } else {
            (self.request.passed && self.answered && !self.response.pending()).then_some(QUIET)
        }
    }
}

struct Loop<'a> {
    shared: &'a Router,
    on_error: OnError,
    connections: Vec<Connection>,
    buffer: Vec<u8>,
}
impl Loop<'_> {
    fn run(&mut self, listener: TcpListener) {
        let mut listener = Some(listener);
        let mut fds: Vec<PollFd> = Vec::new();
        // Out of descriptors: accepting waits a moment instead of spinning on the same error.
        let mut paused: Option<Instant> = None;
        loop {
            if self.shared.closing.load(Ordering::SeqCst) {
                listener = None;
                if self.shared.cut.load(Ordering::SeqCst) {
                    for connection in self.connections.drain(..) {
                        self.shared.count(&connection.generation, -1);
                    }
                }
                if self.connections.is_empty() {
                    return;
                }
            }
            if paused.is_some_and(|until| Instant::now() >= until) {
                paused = None;
            }
            fds.clear();
            fds.push(PollFd { fd: self.shared.wake.0, events: POLLIN, revents: 0 });
            fds.push(PollFd { fd: listener.as_ref().filter(|_| paused.is_none()).map_or(-1, |listener| listener.as_raw_fd()), events: POLLIN, revents: 0 });
            let mut timeout = if paused.is_some() { 100 } else { -1 };
            for connection in &self.connections {
                let (client, upstream) = connection.wanted();
                if let Some(patience) = connection.patience() {
                    let left = patience.saturating_sub(connection.last.elapsed()).as_millis() as i32 + 1;
                    timeout = if timeout < 0 { left } else { left.min(timeout) };
                }
                // Nothing wanted from a side: left out, because poll would report its hang-up again and again.
                let entry = |events: i16, stream: &TcpStream| PollFd { fd: if events == 0 { -1 } else { stream.as_raw_fd() }, events, revents: 0 };
                fds.push(entry(client, &connection.client));
                fds.push(entry(upstream, &connection.upstream));
            }
            if let Err(error) = sys::poll(&mut fds, timeout) {
                (self.on_error)(error.to_string());
                std::thread::sleep(Duration::from_millis(100));
                continue;
            }
            if fds[0].revents != 0 {
                sys::drain(self.shared.wake.0);
            }
            // From the end, so that a finished connection can give its place to the last one.
            for index in (0..self.connections.len()).rev() {
                let (client, upstream) = (fds[2 + index * 2].revents, fds[3 + index * 2].revents);
                let connection = &mut self.connections[index];
                let alive = (client | upstream == 0 || connection.step(client, upstream, &mut self.buffer)) && !connection.patience().is_some_and(|patience| connection.last.elapsed() >= patience);
                if !alive {
                    let ended = self.connections.swap_remove(index);
                    self.shared.count(&ended.generation, -1);
                }
            }
            if fds[1].revents != 0 {
                if let Some(listener) = &listener {
                    if !self.accept(listener) {
                        paused = Some(Instant::now() + Duration::from_millis(100));
                    }
                }
            }
        }
    }
    /// False: accepting should pause.
    fn accept(&mut self, listener: &TcpListener) -> bool {
        loop {
            let client = match listener.accept() {
                Ok((client, _)) => client,
                Err(error) if error.kind() == ErrorKind::WouldBlock => return true,
                Err(error) if matches!(error.kind(), ErrorKind::Interrupted | ErrorKind::ConnectionAborted) => continue,
                Err(error) => {
                    (self.on_error)(error.to_string());
                    return false;
                }
            };
            let target = self.shared.target.lock().unwrap().clone();
            let Some((generation, port)) = target else {
                self.shared.refused.fetch_add(1, Ordering::SeqCst);
                continue;
            };
            self.shared.accepted.fetch_add(1, Ordering::SeqCst);
            // A failed connect ends the client's connection, as a refused one would.
            let Ok(upstream) = sys::connect_loopback(port) else { continue };
            sys::prepare_fd(client.as_raw_fd());
            let _ = client.set_nodelay(true);
            let _ = upstream.set_nodelay(true);
            self.shared.count(&generation, 1);
            self.connections.push(Connection { generation, client, upstream, connected: false, request: Flow::default(), response: Flow::default(), answered: false, last: Instant::now() });
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wait_closed_times_out_or_observes_completion() {
        let router = Router::listen(0, Box::new(|error| panic!("{error}"))).unwrap();
        assert!(!router.wait_closed(Duration::ZERO));
        router.close(true);
        assert!(router.wait_closed(Duration::from_secs(2)));
        assert!(router.wait_closed(Duration::ZERO));
    }
}
