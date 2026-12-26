//! private/: the PrivateStore rules of apps/control/src/config.ts (owner-only 0600 regular files, never through a symlink) and the
//! service logs.
use crate::sys::{getuid, O_NOFOLLOW};
use crate::time::now_iso;
use std::fs::{self, File, OpenOptions, Permissions};
use std::io::{ErrorKind, Read, Write};
use std::os::unix::fs::{MetadataExt, OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};

pub fn random_hex(bytes: usize) -> String {
    random(bytes).iter().map(|byte| format!("{byte:02x}")).collect()
}
fn random(bytes: usize) -> Vec<u8> {
    let mut data = vec![0; bytes];
    File::open("/dev/urandom").and_then(|mut file| file.read_exact(&mut data)).expect("/dev/urandom");
    data
}
fn base64url(data: &[u8]) -> String {
    const TABLE: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    let mut out = String::new();
    for chunk in data.chunks(3) {
        let value = u32::from(chunk[0]) << 16 | u32::from(*chunk.get(1).unwrap_or(&0)) << 8 | u32::from(*chunk.get(2).unwrap_or(&0));
        for part in 0..=chunk.len() {
            out.push(TABLE[(value >> (18 - 6 * part) & 63) as usize] as char);
        }
    }
    out
}

#[derive(Clone)]
pub struct Store {
    pub dir: PathBuf,
}
impl Store {
    pub fn path(&self, name: &str) -> PathBuf {
        self.dir.join(name)
    }
    pub fn get(&self, name: &str) -> Result<Option<String>, String> {
        let mut file = match OpenOptions::new().read(true).custom_flags(O_NOFOLLOW).open(self.path(name)) {
            Ok(file) => file,
            Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(format!("{name}: {error}")),
        };
        let info = file.metadata().map_err(|error| error.to_string())?;
        if !info.is_file() || info.uid() != getuid() || info.mode() & 0o077 != 0 {
            return Err("Secret file permissions must be 0600".into());
        }
        let mut text = String::new();
        file.read_to_string(&mut text).map_err(|error| format!("{name}: {error}"))?;
        Ok(Some(text))
    }
    /// Durable: a reader (or a crash) sees the old or the new content, never a part.
    pub fn set(&self, name: &str, value: &str) -> Result<(), String> {
        let (path, temporary) = (self.path(name), self.path(&format!("{name}.{}.tmp", random_hex(12))));
        let written = OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&temporary)
            .and_then(|mut file| file.write_all(value.as_bytes()).and_then(|()| file.sync_all()))
            .and_then(|()| fs::rename(&temporary, &path));
        written.map_err(|error| {
            let _ = fs::remove_file(&temporary);
            format!("{name}: {error}")
        })
    }
    pub fn remove(&self, name: &str) -> Result<(), String> {
        match fs::remove_file(self.path(name)) {
            Err(error) if error.kind() != ErrorKind::NotFound => Err(format!("{name}: {error}")),
            _ => Ok(()),
        }
    }
    /// The token both supervisors and every generation share (private/generation-token): made once, never replaced.
    pub fn token(&self, name: &str) -> Result<String, String> {
        if let Some(value) = self.get(name)? {
            return Ok(value.trim().to_string());
        }
        match OpenOptions::new().write(true).create_new(true).mode(0o600).open(self.path(name)) {
            Ok(mut file) => {
                let value = base64url(&random(32));
                file.write_all(value.as_bytes()).and_then(|()| file.sync_all()).map_err(|error| format!("{name}: {error}"))?;
                Ok(value)
            }
            Err(error) if error.kind() == ErrorKind::AlreadyExists => Ok(self.get(name)?.unwrap_or_default().trim().to_string()),
            Err(error) => Err(format!("{name}: {error}")),
        }
    }
    /// private/<name>.log for appending (owner-only, never through a symlink).
    pub fn log(&self, name: &str) -> Result<File, String> {
        let file = OpenOptions::new().append(true).create(true).mode(0o600).custom_flags(O_NOFOLLOW).open(self.path(&format!("{name}.log"))).map_err(|error| format!("{name}.log: {error}"))?;
        let info = file.metadata().map_err(|error| error.to_string())?;
        if !info.is_file() || info.uid() != getuid() {
            return Err("Unsafe service log".into());
        }
        file.set_permissions(Permissions::from_mode(0o600)).map_err(|error| error.to_string())?;
        Ok(file)
    }
    pub fn append_log(&self, name: &str, line: &str) -> Result<(), String> {
        let line = format!("{} {}\n", now_iso(), one_line(line));
        self.log(name)?.write_all(line.as_bytes()).map_err(|error| error.to_string())
    }
}
fn one_line(line: &str) -> String {
    let mut out = String::with_capacity(line.len());
    for ch in line.chars() {
        if ch != '\r' && ch != '\n' {
            out.push(ch);
        } else if !out.ends_with(' ') {
            out.push(' ');
        }
    }
    out
}
pub fn exists(path: &Path) -> bool {
    fs::symlink_metadata(path).is_ok()
}
