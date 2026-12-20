mod entries;
mod wire;
use entries::{Kind, Stat};
use std::{
    collections::HashSet,
    fmt::Write as _,
    fs,
    io::{self, Read},
    os::unix::fs::MetadataExt,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicU64, AtomicUsize, Ordering::Relaxed},
        Arc, Condvar, Mutex,
    },
    thread,
    time::{Duration, Instant},
};

struct Config {
    root: PathBuf,
    threads: usize,
    depth: usize,
    max_items: u64,
    seconds: f64,
    max_nodes: usize,
    big_min: u64,
    keep: usize,
    files: usize,
    quiet: Vec<PathBuf>,
}
impl Config {
    fn args() -> Option<Self> {
        let mut c = Self {
            root: PathBuf::new(),
            threads: 6,
            depth: 4,
            max_items: 30_000_000,
            seconds: 900.,
            max_nodes: 60_000,
            big_min: 1 << 20,
            keep: 200,
            files: 400,
            quiet: Vec::new(),
        };
        let mut args = std::env::args_os().skip(1);
        while let Some(key) = args.next() {
            let val = args.next()?;
            match key.to_str()? {
                "--root" => c.root = val.into(),
                "--quiet" => c.quiet.push(val.into()),
                "--threads" => c.threads = val.to_str()?.parse().ok()?,
                "--depth" => c.depth = val.to_str()?.parse().ok()?,
                "--max-items" => c.max_items = val.to_str()?.parse().ok()?,
                "--max-seconds" => c.seconds = val.to_str()?.parse().ok()?,
                "--max-nodes" => c.max_nodes = val.to_str()?.parse().ok()?,
                "--big-min" => c.big_min = val.to_str()?.parse().ok()?,
                "--big-keep" => c.keep = val.to_str()?.parse().ok()?,
                "--folder-files" => c.files = val.to_str()?.parse().ok()?,
                _ => return None,
            }
        }
        (c.root.is_absolute()
            && (1..=8).contains(&c.threads)
            && (0.0..=86400.).contains(&c.seconds)
            && c.keep <= 1000
            && c.files <= 10000)
            .then_some(c)
    }
}
// A walk below the retained tree can borrow idle threads. Only its last part sends walked.
struct Group {
    path: PathBuf,
    parts: AtomicUsize,
}
struct Task {
    path: PathBuf,
    depth: usize,
    group: Option<Arc<Group>>,
}
struct Jobs {
    ready: Vec<Task>,
    active: usize,
}
struct Scan {
    c: Config,
    real_root: PathBuf,
    dev: u64,
    data: Option<u64>,
    seen: [Mutex<HashSet<u64>>; 2],
    deadline: Instant,
    entries: AtomicU64,
    nodes: AtomicUsize,
    stop: Arc<AtomicUsize>,
    jobs: Mutex<Jobs>,
    available: Condvar,
    queued: AtomicUsize,
}
impl Scan {
    fn visit(
        &self,
        dir: &Path,
        entry: impl FnMut(&std::ffi::OsStr, Stat) -> bool,
    ) -> io::Result<()> {
        // Accept e.g. /tmp on macOS, but reject symlinks in the walk itself.
        if self.c.root == self.real_root {
            entries::visit(dir, self.dev, self.data, entry)
        } else {
            entries::visit(
                &self.real_root.join(dir.strip_prefix(&self.c.root).unwrap()),
                self.dev,
                self.data,
                entry,
            )
        }
    }
    fn task(&self, path: PathBuf, depth: usize) -> Task {
        let n = self.nodes.fetch_add(1, Relaxed) + 1;
        let group = if depth >= self.c.depth || n >= self.c.max_nodes || self.quiet(&path) {
            Some(Arc::new(Group {
                path: path.clone(),
                parts: AtomicUsize::new(1),
            }))
        } else {
            None
        };
        Task { path, depth, group }
    }
    fn quiet(&self, path: &Path) -> bool {
        self.c.quiet.iter().any(|p| path.starts_with(p))
    }
    fn mount(&self, st: &Stat) -> bool {
        st.dev != self.dev && Some(st.dev) != self.data
    }
    fn skip(&self, path: &Path) -> bool {
        cfg!(target_os = "macos")
            && self.c.root == Path::new("/")
            && path == Path::new("/System/Volumes")
    }
    fn count(&self) -> bool {
        if self.stopped() {
            return false;
        }
        if self.entries.fetch_add(1, Relaxed) >= self.c.max_items {
            self.stop.store(1, Relaxed);
            false
        } else {
            true
        }
    }
    fn stopped(&self) -> bool {
        if self.stop.load(Relaxed) != 0 {
            return true;
        }
        if Instant::now() >= self.deadline {
            self.stop.store(2, Relaxed);
            return true;
        }
        false
    }
    fn bytes(&self, st: &Stat) -> u64 {
        if st.kind == Kind::File
            && st.links > 1
            && !self.seen[(st.dev != self.dev) as usize]
                .lock()
                .unwrap()
                .insert(st.inode)
        {
            0
        } else {
            st.bytes
        }
    }
    fn push(&self, tasks: Vec<Task>) {
        if tasks.is_empty() {
            return;
        }
        let mut j = self.jobs.lock().unwrap();
        j.ready.extend(tasks);
        self.queued.store(j.ready.len(), Relaxed);
        self.available.notify_all()
    }
    fn worker(&self) {
        loop {
            let t = {
                let mut j = self.jobs.lock().unwrap();
                loop {
                    if self.stopped() {
                        return;
                    }
                    if let Some(t) = j.ready.pop() {
                        j.active += 1;
                        self.queued.store(j.ready.len(), Relaxed);
                        break t;
                    }
                    if j.active == 0 {
                        return;
                    }
                    j = self.available.wait(j).unwrap()
                }
            };
            if t.group.is_some() {
                self.walk(t)
            } else {
                self.list(t)
            }
            let mut j = self.jobs.lock().unwrap();
            j.active -= 1;
            if j.active == 0 {
                self.available.notify_all()
            }
        }
    }
    fn list(&self, t: Task) {
        let mut dirs = Vec::new();
        let mut files = Vec::new();
        let mut others = Vec::new();
        let mut mounts = Vec::new();
        let mut big = Vec::new();
        let (mut entries, mut bytes, mut count, mut regular, mut regular_bytes) = (0, 0, 0, 0, 0);
        let result = self.visit(&t.path, |name, st| {
            if !self.count() {
                return false;
            }
            entries += 1;
            let full = t.path.join(name);
            let name = name.to_string_lossy().into_owned();
            let item = Item {
                name,
                bytes: st.bytes,
                modified: st.modified,
                kind: st.kind,
            };
            if st.kind == Kind::Dir {
                if self.mount(&st) {
                    mounts.push(item.name)
                } else if !self.skip(&full) {
                    dirs.push((item, full))
                }
            } else {
                bytes += self.bytes(&st);
                count += 1;
                if st.kind == Kind::File {
                    regular += 1;
                    regular_bytes += st.bytes;
                    if st.bytes >= self.c.big_min && !self.quiet(&full) {
                        push_top(&mut big, Item::big(full, &st), self.c.keep)
                    }
                    push_top(&mut files, item, self.c.files)
                } else {
                    push_names(&mut others, item, self.c.files)
                }
            }
            true
        });
        trim(&mut files, self.c.files);
        trim(&mut big, self.c.keep);
        others.sort_by(|a, b| a.name.cmp(&b.name));
        others.truncate(self.c.files);
        let mut msg = header("listed", &t.path);
        write!(msg,",\"entries\":{entries},\"bytes\":{bytes},\"fileCount\":{count},\"denied\":{},\"hard\":[],\"otherFiles\":{{\"count\":{},\"bytes\":{}}}",result.is_err(),regular-files.len(),regular_bytes-files.iter().map(|i|i.bytes).sum::<u64>()).unwrap();
        wire::array(&mut msg, "dirs", &dirs, |s, (item, _)| item.json(s));
        wire::array(&mut msg, "files", &files, |s, i| i.json(s));
        wire::array(&mut msg, "others", &others, |s, i| i.json(s));
        wire::array(&mut msg, "mounts", &mounts, |s, v| wire::string(s, v));
        wire::array(&mut msg, "big", &big, |s, i| i.tuple(s));
        wire::send(msg);
        if !self.stopped() {
            self.push(
                dirs.into_iter()
                    .map(|(_, p)| self.task(p, t.depth + 1))
                    .collect(),
            )
        }
    }
    fn walk(&self, t: Task) {
        let g = t.group.unwrap();
        let mut stack = vec![t.path];
        let mut d = Delta::default();
        let mut last = Instant::now();
        while let Some(dir) = stack.pop() {
            if self.stopped() {
                break;
            }
            let quiet = self.quiet(&dir);
            let res = self.visit(&dir, |name, st| {
                if !self.count() {
                    return false;
                }
                d.entries += 1;
                if st.kind == Kind::Dir {
                    if self.mount(&st) {
                        d.mounts += 1
                    } else {
                        let p = dir.join(name);
                        if !self.skip(&p) {
                            d.bytes += st.bytes;
                            d.dirs += 1;
                            stack.push(p)
                        }
                    }
                } else {
                    d.bytes += self.bytes(&st);
                    d.files += 1;
                    if !quiet && st.kind == Kind::File && st.bytes >= self.c.big_min {
                        let full = dir.join(name);
                        if !self.quiet(&full) {
                            push_top(&mut d.big, Item::big(full, &st), self.c.keep)
                        }
                    }
                }
                true
            });
            if res.is_err() {
                d.denied.push(dir.to_string_lossy().into_owned())
            }
            if d.entries >= 4000 || last.elapsed() >= Duration::from_millis(200) {
                d.flush(&g.path, "progress", self.c.keep);
                last = Instant::now()
            }
            if stack.len() >= 8 && self.queued.load(Relaxed) < self.c.threads {
                let p = stack.pop().unwrap();
                g.parts.fetch_add(1, Relaxed);
                self.push(vec![Task {
                    path: p,
                    depth: t.depth,
                    group: Some(g.clone()),
                }])
            }
        }
        // Flush before releasing our part: the last worker's walked record must be last on stdout.
        d.flush(&g.path, "progress", self.c.keep);
        if g.parts.fetch_sub(1, Relaxed) == 1 && !self.stopped() {
            d.flush(&g.path, "walked", self.c.keep)
        }
    }
}
struct Item {
    name: String,
    bytes: u64,
    modified: f64,
    kind: Kind,
}
impl Item {
    fn big(path: PathBuf, st: &Stat) -> Self {
        Self {
            name: path.to_string_lossy().into_owned(),
            bytes: st.bytes,
            modified: st.modified,
            kind: Kind::File,
        }
    }
    fn json(&self, s: &mut String) {
        s.push_str("{\"name\":");
        wire::string(s, &self.name);
        write!(
            s,
            ",\"bytes\":{},\"modified\":{}",
            self.bytes, self.modified
        )
        .unwrap();
        s.push_str(match self.kind {
            Kind::Dir => ",\"skip\":false}",
            Kind::Link => ",\"kind\":\"symlink\"}",
            Kind::Other => ",\"kind\":\"other\"}",
            Kind::File => "}",
        })
    }
    fn tuple(&self, s: &mut String) {
        s.push('[');
        wire::string(s, &self.name);
        write!(s, ",{},{}]", self.bytes, self.modified).unwrap()
    }
}
fn trim(v: &mut Vec<Item>, n: usize) {
    v.sort_unstable_by(|a, b| b.bytes.cmp(&a.bytes).then(a.name.cmp(&b.name)));
    v.truncate(n)
}
fn push_top(v: &mut Vec<Item>, i: Item, n: usize) {
    v.push(i);
    if v.len() > 2 * n {
        trim(v, n)
    }
}
fn push_names(v: &mut Vec<Item>, i: Item, n: usize) {
    v.push(i);
    if v.len() > 2 * n {
        v.sort_unstable_by(|a, b| a.name.cmp(&b.name));
        v.truncate(n)
    }
}
fn header(kind: &str, node: &Path) -> String {
    let mut s = format!("{{\"type\":\"{kind}\",\"node\":");
    wire::string(&mut s, &node.to_string_lossy());
    s
}
#[derive(Default)]
struct Delta {
    entries: u64,
    bytes: u64,
    dirs: u64,
    files: u64,
    mounts: u64,
    big: Vec<Item>,
    denied: Vec<String>,
}
impl Delta {
    fn flush(&mut self, path: &Path, typ: &str, keep: usize) {
        if typ == "progress" && self.entries == 0 && self.denied.is_empty() {
            return;
        }
        let mut s = header(typ, path);
        write!(
            s,
            ",\"entries\":{},\"bytes\":{},\"files\":{},\"dirs\":{},\"mounts\":{},\"hard\":[]",
            self.entries, self.bytes, self.files, self.dirs, self.mounts
        )
        .unwrap();
        trim(&mut self.big, keep);
        wire::array(&mut s, "big", &self.big, |s, i| i.tuple(s));
        wire::array(&mut s, "denied", &self.denied, |s, p| wire::string(s, p));
        wire::send(s);
        *self = Self::default()
    }
}
fn main() -> io::Result<()> {
    let c = Config::args().ok_or(io::ErrorKind::InvalidInput)?;
    let st = fs::symlink_metadata(&c.root)?;
    if !st.is_dir() {
        return Err(io::ErrorKind::NotADirectory.into());
    }
    let data = if cfg!(target_os = "macos") && c.root == Path::new("/") {
        fs::symlink_metadata("/System/Volumes/Data")
            .ok()
            .map(|m| m.dev())
    } else {
        None
    };
    let stop = Arc::new(AtomicUsize::new(0));
    let eof = stop.clone();
    thread::spawn(move || {
        let mut buf = [0; 256];
        while let Ok(1..) = io::stdin().read(&mut buf) {}
        eof.store(3, Relaxed);
    });
    let real_root = if let (Some(parent), Some(name)) = (c.root.parent(), c.root.file_name()) {
        parent.canonicalize()?.join(name)
    } else {
        c.root.canonicalize()?
    };
    let scan = Scan {
        real_root,
        deadline: Instant::now() + Duration::from_secs_f64(c.seconds),
        stop,
        c,
        dev: st.dev(),
        data,
        seen: Default::default(),
        entries: 0.into(),
        nodes: 0.into(),
        jobs: Mutex::new(Jobs {
            ready: Vec::new(),
            active: 0,
        }),
        available: Condvar::new(),
        queued: 0.into(),
    };
    scan.push(vec![scan.task(scan.c.root.clone(), 0)]);
    thread::scope(|s| {
        for _ in 0..scan.c.threads {
            s.spawn(|| scan.worker());
        }
    });
    let why = match scan.stop.load(Relaxed) {
        0 => "done",
        1 => "items",
        2 => "time",
        _ => "cancelled",
    };
    wire::send(format!("{{\"type\":\"end\",\"status\":\"{why}\""));
    Ok(())
}
