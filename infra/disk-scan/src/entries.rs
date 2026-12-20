//! Metadata never follows the entry's symlink. On macOS ask the kernel for a page of
//! names + metadata at once; filesystems that don't implement it use read_dir/lstat.
use std::{ffi::OsStr, fs, io, os::unix::fs::MetadataExt, path::Path};

#[derive(Clone, Copy, PartialEq)]
pub enum Kind {
    Dir,
    File,
    Link,
    Other,
}
pub struct Stat {
    pub kind: Kind,
    pub bytes: u64,
    pub modified: f64,
    pub dev: u64,
    pub inode: u64,
    pub links: u64,
}
fn from_stat(m: fs::Metadata) -> Stat {
    Stat {
        kind: if m.is_dir() {
            Kind::Dir
        } else if m.is_file() {
            Kind::File
        } else if m.is_symlink() {
            Kind::Link
        } else {
            Kind::Other
        },
        bytes: m.blocks() * 512,
        modified: m.mtime() as f64 * 1000. + m.mtime_nsec() as f64 / 1e6,
        dev: m.dev(),
        inode: m.ino(),
        links: m.nlink(),
    }
}

pub fn visit(
    dir: &Path,
    dev: u64,
    data: Option<u64>,
    mut entry: impl FnMut(&OsStr, Stat) -> bool,
) -> io::Result<()> {
    #[cfg(target_os = "macos")]
    if mac::bulk(dir, dev, data, &mut entry)? {
        return Ok(());
    }
    // Linux: anchor readdir and child metadata lookups to a verified open directory.
    // O_DIRECTORY|O_NOFOLLOW on *each* component also covers a queued ancestor
    // replaced with a link while a scan is running. procfs is present on our Linux hosts.
    #[cfg(target_os = "linux")]
    let (_fd, dir) = {
        use std::{
            fs::OpenOptions,
            os::{fd::AsRawFd, unix::fs::OpenOptionsExt},
            path::Component,
        };
        // asm/fcntl.h (the two release architectures use different values).
        #[cfg(target_arch = "aarch64")]
        const FLAGS: i32 = 0x4000 | 0x8000;
        #[cfg(not(target_arch = "aarch64"))]
        const FLAGS: i32 = 0x10000 | 0x20000;
        let open = |p: &Path| OpenOptions::new().read(true).custom_flags(FLAGS).open(p);
        let mut fd = open(Path::new("/"))?;
        for component in dir.components() {
            match component {
                Component::RootDir => (),
                Component::Normal(name) => {
                    fd = open(&Path::new(&format!("/proc/self/fd/{}", fd.as_raw_fd())).join(name))?
                }
                _ => return Err(io::ErrorKind::InvalidInput.into()),
            }
        }
        let st = fd.metadata()?;
        if st.dev() != dev && Some(st.dev()) != data {
            return Err(io::ErrorKind::PermissionDenied.into());
        }
        let path = format!("/proc/self/fd/{}", fd.as_raw_fd());
        (fd, path)
    };
    #[cfg(not(target_os = "linux"))]
    if !fs::symlink_metadata(dir)?.is_dir() {
        return Err(io::ErrorKind::NotADirectory.into());
    }
    for e in fs::read_dir(dir)? {
        let Ok(e) = e else { continue };
        if let Ok(m) = fs::symlink_metadata(e.path()) {
            if !entry(&e.file_name(), from_stat(m)) {
                break;
            }
        }
    }
    Ok(())
}

#[cfg(target_os = "macos")]
mod mac {
    use super::*;
    use std::{
        cell::RefCell,
        fs::OpenOptions,
        os::{
            fd::AsRawFd,
            unix::{ffi::OsStrExt, fs::OpenOptionsExt},
        },
    };
    // Darwin sys/attr.h. No FSOPT_PACK_INVAL_ATTRS: returned bitmap says exactly
    // which fields were packed (4-byte aligned, not necessarily native aligned).
    #[repr(C)]
    struct AttrList {
        count: u16,
        reserved: u16,
        attrs: [u32; 5],
    }
    extern "C" {
        fn getattrlistbulk(
            fd: i32,
            attrs: *mut AttrList,
            buf: *mut u8,
            size: usize,
            options: u64,
        ) -> i32;
    }
    const NAME: u32 = 1;
    const DEV: u32 = 2;
    const KIND: u32 = 8;
    const MTIME: u32 = 0x400;
    const INO: u32 = 0x02000000;
    const RETURNED: u32 = 0x80000000;
    const COMMON: u32 = NAME | DEV | KIND | MTIME | INO | RETURNED;
    thread_local! {static BUFFER:RefCell<Vec<u8>>=RefCell::new(vec![0;32*1024]);}
    fn field<const N: usize>(r: &[u8], p: &mut usize) -> Option<[u8; N]> {
        let value = r.get(*p..*p + N)?.try_into().ok()?;
        *p += N;
        Some(value)
    }
    fn decode(r: &[u8]) -> Option<(&OsStr, Option<Stat>)> {
        let mut p = 4;
        let c = u32::from_ne_bytes(field(r, &mut p)?);
        p += 4;
        let d = u32::from_ne_bytes(field(r, &mut p)?);
        let f = u32::from_ne_bytes(field(r, &mut p)?);
        p += 4;
        if c & NAME == 0 {
            return None;
        }
        let base = p;
        let offset = i32::from_ne_bytes(field(r, &mut p)?);
        let len = u32::from_ne_bytes(field(r, &mut p)?) as usize;
        let start = base.checked_add_signed(offset as isize)?;
        let name = OsStr::from_bytes(r.get(start..start.checked_add(len)?)?.strip_suffix(&[0])?);
        if c & COMMON != COMMON {
            return Some((name, None));
        }
        let dev = u32::from_ne_bytes(field(r, &mut p)?) as u64;
        let typ = u32::from_ne_bytes(field(r, &mut p)?);
        let sec = i64::from_ne_bytes(field(r, &mut p)?);
        let ns = i64::from_ne_bytes(field(r, &mut p)?);
        let inode = u64::from_ne_bytes(field(r, &mut p)?);
        let kind = match typ {
            1 => Kind::File,
            2 => Kind::Dir,
            5 => Kind::Link,
            _ => Kind::Other,
        };
        // Some filesystems return the covered directory rather than the mounted volume's attributes.
        if kind == Kind::Dir && (d & 4 == 0 || u32::from_ne_bytes(field(r, &mut p)?) & 1 != 0) {
            return Some((name, None));
        }
        let (links, bytes) = if kind == Kind::Dir && d & 8 != 0 {
            (1, u64::from_ne_bytes(field(r, &mut p)?))
        } else if kind == Kind::File && f & 5 == 5 {
            (
                u32::from_ne_bytes(field(r, &mut p)?) as u64,
                u64::from_ne_bytes(field(r, &mut p)?),
            )
        } else {
            return Some((name, None));
        };
        Some((
            name,
            Some(Stat {
                dev,
                kind,
                modified: sec as f64 * 1000. + ns as f64 / 1e6,
                inode,
                links,
                bytes,
            }),
        ))
    }
    pub(super) fn bulk(
        dir: &Path,
        dev: u64,
        data: Option<u64>,
        entry: &mut impl FnMut(&OsStr, Stat) -> bool,
    ) -> io::Result<bool> {
        let file = OpenOptions::new()
            .read(true)
            .custom_flags(0x00100000 | 0x20000000)
            .open(dir)?; // O_DIRECTORY | O_NOFOLLOW_ANY
        let actual = file.metadata()?.dev();
        if actual != dev && Some(actual) != data {
            return Err(io::ErrorKind::PermissionDenied.into());
        }
        BUFFER.with(|b| {
            let mut buf = b.borrow_mut();
            let mut first = true;
            let mut attrs = AttrList {
                count: 5,
                reserved: 0,
                attrs: [COMMON, 0, 12, 5, 0],
            };
            loop {
                // SAFETY: fd is open for this call, AttrList matches the Darwin ABI,
                // and the exclusive buffer lives for the call. Decode via checked slices.
                let n = unsafe {
                    getattrlistbulk(file.as_raw_fd(), &mut attrs, buf.as_mut_ptr(), buf.len(), 0)
                };
                if n == 0 {
                    return Ok(true);
                }
                if n < 0 {
                    let err = io::Error::last_os_error();
                    return if first && matches!(err.raw_os_error(), Some(22 | 45 | 78)) {
                        Ok(false)
                    } else {
                        Err(err)
                    };
                }
                first = false;
                let mut rest = &buf[..];
                for _ in 0..n {
                    let invalid = || io::Error::from(io::ErrorKind::InvalidData);
                    let size =
                        u32::from_ne_bytes(field(rest, &mut 0).ok_or_else(invalid)?) as usize;
                    let (name, stat) =
                        decode(rest.get(..size).ok_or_else(invalid)?).ok_or_else(invalid)?;
                    if let Some(st) =
                        stat.or_else(|| fs::symlink_metadata(dir.join(name)).ok().map(from_stat))
                    {
                        if !entry(name, st) {
                            return Ok(true);
                        }
                    }
                    rest = &rest[size..];
                }
            }
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        os::unix::fs::symlink,
        time::{SystemTime, UNIX_EPOCH},
    };
    #[test]
    fn enumeration_matches_lstat_and_refuses_symlink_dirs() -> io::Result<()> {
        let root = std::env::temp_dir().canonicalize()?.join(format!(
            "fake-diskscan-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir(&root)?;
        struct Cleanup(std::path::PathBuf);
        impl Drop for Cleanup {
            fn drop(&mut self) {
                let _ = fs::remove_dir_all(&self.0);
            }
        }
        let _cleanup = Cleanup(root.clone());
        let dev = fs::metadata(&root)?.dev();
        fs::create_dir(root.join("dir"))?;
        fs::write(root.join("문서"), vec![42; 20001])?;
        fs::hard_link(root.join("문서"), root.join("hard"))?;
        symlink("dir", root.join("link"))?;
        let mut n = 0;
        visit(&root, dev, None, |name, st| {
            let expected = from_stat(fs::symlink_metadata(root.join(name)).unwrap());
            assert!(st.kind == expected.kind);
            assert_eq!(
                (st.dev, st.inode, st.bytes, st.modified),
                (
                    expected.dev,
                    expected.inode,
                    expected.bytes,
                    expected.modified
                )
            );
            if st.kind == Kind::File {
                assert_eq!(st.links, expected.links)
            }
            n += 1;
            true
        })?;
        assert_eq!(n, 4);
        assert!(visit(&root.join("link"), dev, None, |_, _| panic!(
            "followed a symlink"
        ))
        .is_err());
        Ok(())
    }
}
