//! private/supervisor.lock as the npm package proper-lockfile keeps it: a folder whose mtime is renewed every 10 s; one not renewed for
//! 30 s belonged to a dead owner. Both supervisors therefore exclude each other.
use std::fs::{self, File, Permissions};
use std::io::ErrorKind;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime};

const STALE: Duration = Duration::from_secs(30);
const RENEW: Duration = Duration::from_secs(10);

pub struct Lease {
    path: PathBuf,
    /// What this owner wrote last; another value means someone else took the folder over.
    renewed: Mutex<Option<SystemTime>>,
    pub lost: AtomicBool,
}
fn modified(path: &Path) -> std::io::Result<SystemTime> {
    fs::symlink_metadata(path)?.modified()
}
fn touch(path: &Path) -> std::io::Result<SystemTime> {
    File::open(path)?.set_modified(SystemTime::now())?;
    modified(path)
}
/// Ok(None): a live owner holds it.
pub fn acquire(path: &Path) -> Result<Option<Arc<Lease>>, String> {
    let text = |error: std::io::Error| format!("supervisor.lock: {error}");
    let mut made = fs::create_dir(path);
    if made.as_ref().is_err_and(|error| error.kind() == ErrorKind::AlreadyExists) {
        match modified(path) {
            Ok(time) if SystemTime::now().duration_since(time).is_ok_and(|age| age > STALE) => {
                match fs::remove_dir(path) {
                    Err(error) if error.kind() != ErrorKind::NotFound => return Err(text(error)),
                    _ => {}
                }
                made = fs::create_dir(path);
            }
            Err(error) if error.kind() == ErrorKind::NotFound => made = fs::create_dir(path),
            Ok(_) => return Ok(None),
            Err(error) => return Err(text(error)),
        }
    }
    match made {
        Err(error) if error.kind() == ErrorKind::AlreadyExists => return Ok(None),
        made => made.map_err(text)?,
    }
    let _ = fs::set_permissions(path, Permissions::from_mode(0o700));
    let time = touch(path).map_err(text)?;
    let lease = Arc::new(Lease { path: path.to_path_buf(), renewed: Mutex::new(Some(time)), lost: AtomicBool::new(false) });
    let (own, mut last) = (lease.clone(), Instant::now());
    std::thread::Builder::new()
        .name("lease".into())
        .stack_size(128 * 1024)
        .spawn(move || loop {
            std::thread::sleep(RENEW);
            let mut renewed = own.renewed.lock().unwrap();
            let Some(expected) = *renewed else { return };
            match modified(&own.path) {
                Ok(time) if time == expected => match touch(&own.path) {
                    Ok(time) => {
                        *renewed = Some(time);
                        last = Instant::now();
                    }
                    Err(_) if last.elapsed() < STALE => {}
                    Err(_) => return own.lost.store(true, Ordering::SeqCst),
                },
                Err(error) if error.kind() != ErrorKind::NotFound && last.elapsed() < STALE => {}
                _ => return own.lost.store(true, Ordering::SeqCst),
            }
        })
        .map_err(text)?;
    Ok(Some(lease))
}
impl Lease {
    pub fn release(&self) {
        if self.renewed.lock().unwrap().take().is_some() && !self.lost.load(Ordering::SeqCst) {
            let _ = fs::remove_dir(&self.path);
        }
    }
}
