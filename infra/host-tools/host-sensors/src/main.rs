//! Read-only, one-shot Apple Silicon sensors for AgentOS. No user data or addresses.
//!
//! usage: host-sensors [VOLUME_PATH | --processes-only]
//! stdout: one JSON object line. Exit 64 on more than one argument; alarm(2) bounds the run.
//! No argv, paths, environment, sockets or addresses leave this helper.
//!
//! This is a line-for-line port of the C/Objective-C helpers it replaces (macOS arm64 only). The
//! libc, Mach, IOKit and CoreFoundation surface is declared by hand so the build needs no crates.
#![cfg(target_os = "macos")]

use std::ffi::{c_char, c_int, c_uint, c_void, CStr};
use std::io::Write;
use std::mem::{offset_of, size_of};
use std::os::unix::ffi::{OsStrExt, OsStringExt};
use std::ptr;

type CFTypeRef = *const c_void;
type CFStringRef = *const c_void;
type CFIndex = isize;
type KernReturn = c_int;
type MachPort = c_uint;

const KERN_SUCCESS: KernReturn = 0;
const IO_OBJECT_NULL: MachPort = 0;
const IO_MAIN_PORT_DEFAULT: MachPort = 0;
const HOST_VM_INFO64: c_int = 4;
const CLOCK_MONOTONIC: c_uint = 6;
const RUSAGE_INFO_V2: c_int = 2;
const PROC_PIDTASKALLINFO: c_int = 2;
const MAX_PIDS: usize = 4096;
const SIGPIPE: c_int = 13;
const SIG_DFL: usize = 0;

const CF_NUMBER_SINT64_TYPE: CFIndex = 4;
const CF_NUMBER_DOUBLE_TYPE: CFIndex = 13;
const CF_URL_POSIX_PATH_STYLE: CFIndex = 0;
const CF_STRING_ENCODING_UTF8: u32 = 0x0800_0100;

const CTL_NET: c_int = 4;
const PF_ROUTE: c_int = 17;
const NET_RT_IFLIST2: c_int = 6;
const AF_INET: c_int = 2;
const AF_LINK: u8 = 18;
const SOCK_DGRAM: c_int = 2;
const RTM_VERSION: u8 = 5;
const RTM_IFINFO2: u8 = 18;
const IFNAMSIZ: usize = 16;
const IFT_ETHER: u8 = 6;
const IFF_UP: i32 = 0x1;
const IFF_LOOPBACK: i32 = 0x8;
const IFF_POINTOPOINT: i32 = 0x10;
const IFF_RUNNING: i32 = 0x40;
const IFM_AVALID: i32 = 0x1;
const IFM_ACTIVE: i32 = 0x2;
const IFM_NMASK: i32 = 0xe0;
const IFM_ETHER: i32 = 0x20;
const IFM_IEEE80211: i32 = 0x80;
const SIOCGIFMEDIA: u64 = 0xc02c_6938;
const MAX_ROUTE_BUFFER: usize = 4 * 1024 * 1024;
const MAX_INTERFACES: usize = 64;

// Byte layout of struct if_msghdr2 (net/if.h) and struct sockaddr_dl (net/if_dl.h).
const IF_MSGHDR2_SIZE: usize = 160;
const IFM_FLAGS: usize = 8;
const IFM_INDEX: usize = 12;
const IFI_TYPE: usize = 32;
const IFI_IBYTES: usize = 96;
const IFI_OBYTES: usize = 104;
const SDL_LEN: usize = 0;
const SDL_FAMILY: usize = 1;
const SDL_NLEN: usize = 5;
const SDL_DATA: usize = 8;

#[repr(C)]
struct TimeSpec {
    seconds: i64,
    nanoseconds: i64,
}
#[repr(C)]
struct SigAction {
    handler: usize,
    mask: u32,
    flags: c_int,
}
#[repr(C)]
#[derive(Default)]
struct MachTimebaseInfo {
    numer: u32,
    denom: u32,
}

/// struct vm_statistics64 as declared by the macOS 27 SDK (HOST_VM_INFO64_COUNT = 104).
#[repr(C, align(8))]
#[derive(Default)]
struct VmStatistics64 {
    free_count: u32,
    active_count: u32,
    inactive_count: u32,
    wire_count: u32,
    zero_fill_count: u64,
    reactivations: u64,
    pageins: u64,
    pageouts: u64,
    faults: u64,
    cow_faults: u64,
    lookups: u64,
    hits: u64,
    purges: u64,
    purgeable_count: u32,
    speculative_count: u32,
    decompressions: u64,
    compressions: u64,
    swapins: u64,
    swapouts: u64,
    compressor_page_count: u32,
    throttled_count: u32,
    external_page_count: u32,
    internal_page_count: u32,
    total_uncompressed_pages_in_compressor: u64,
    swapped_count: u64,
    /// The tag-storage and page-class counters newer SDKs append.
    newer: [u64; 32],
}
const HOST_VM_INFO64_COUNT: u32 = (size_of::<VmStatistics64>() / size_of::<c_int>()) as u32;

#[repr(C)]
#[derive(Default)]
struct RusageInfoV2 {
    uuid: [u8; 16],
    user_time: u64,
    system_time: u64,
    pkg_idle_wkups: u64,
    interrupt_wkups: u64,
    pageins: u64,
    wired_size: u64,
    resident_size: u64,
    phys_footprint: u64,
    proc_start_abstime: u64,
    proc_exit_abstime: u64,
    child_user_time: u64,
    child_system_time: u64,
    child_pkg_idle_wkups: u64,
    child_interrupt_wkups: u64,
    child_pageins: u64,
    child_elapsed_abstime: u64,
    diskio_bytesread: u64,
    diskio_byteswritten: u64,
}

#[repr(C)]
#[derive(Default)]
struct ProcBsdInfo {
    flags: u32,
    status: u32,
    xstatus: u32,
    pid: u32,
    ppid: u32,
    uid: u32,
    gid: u32,
    ruid: u32,
    rgid: u32,
    svuid: u32,
    svgid: u32,
    rfu_1: u32,
    comm: [u8; 16],
    name: [u8; 32],
    nfiles: u32,
    pgid: u32,
    pjobc: u32,
    tdev: u32,
    tpgid: u32,
    nice: i32,
    start_tvsec: u64,
    start_tvusec: u64,
}
#[repr(C)]
#[derive(Default)]
struct ProcTaskInfo {
    virtual_size: u64,
    resident_size: u64,
    total_user: u64,
    total_system: u64,
    threads_user: u64,
    threads_system: u64,
    policy: i32,
    faults: i32,
    pageins: i32,
    cow_faults: i32,
    messages_sent: i32,
    messages_received: i32,
    syscalls_mach: i32,
    syscalls_unix: i32,
    csw: i32,
    threadnum: i32,
    numrunning: i32,
    priority: i32,
}
#[repr(C)]
#[derive(Default)]
struct ProcTaskAllInfo {
    bsd: ProcBsdInfo,
    task: ProcTaskInfo,
}

/// struct ifmediareq is declared under #pragma pack(4).
#[repr(C, packed(4))]
struct IfMediaReq {
    name: [u8; IFNAMSIZ],
    current: c_int,
    mask: c_int,
    status: c_int,
    active: c_int,
    count: c_int,
    ulist: *mut c_int,
}

// AppleSMC's read-only key-info (9) and read-bytes (5) commands, selector 2. Padding is explicit
// so every byte handed to the driver is initialised.
#[repr(C)]
#[derive(Clone, Copy, Default)]
struct SmcVersion {
    major: u8,
    minor: u8,
    build: u8,
    reserved: u8,
    release: u16,
}
#[repr(C)]
#[derive(Clone, Copy, Default)]
struct SmcLimits {
    version: u16,
    length: u16,
    cpu: u32,
    gpu: u32,
    memory: u32,
}
#[repr(C)]
#[derive(Clone, Copy, Default)]
struct SmcInfo {
    size: u32,
    kind: u32,
    attributes: u8,
    padding: [u8; 3],
}
#[repr(C)]
#[derive(Clone, Copy, Default)]
struct SmcData {
    key: u32,
    version: SmcVersion,
    padding0: [u8; 2],
    limits: SmcLimits,
    info: SmcInfo,
    result: u8,
    status: u8,
    command: u8,
    padding1: u8,
    data: u32,
    bytes: [u8; 32],
}

const _: () = {
    assert!(size_of::<VmStatistics64>() == 416 && HOST_VM_INFO64_COUNT == 104);
    assert!(offset_of!(VmStatistics64, wire_count) == 12);
    assert!(offset_of!(VmStatistics64, purgeable_count) == 88);
    assert!(offset_of!(VmStatistics64, speculative_count) == 92);
    assert!(offset_of!(VmStatistics64, compressor_page_count) == 128);
    assert!(offset_of!(VmStatistics64, external_page_count) == 136);
    assert!(offset_of!(VmStatistics64, internal_page_count) == 140);
    assert!(size_of::<RusageInfoV2>() == 160);
    assert!(offset_of!(RusageInfoV2, resident_size) == 64);
    assert!(offset_of!(RusageInfoV2, proc_start_abstime) == 80);
    assert!(offset_of!(RusageInfoV2, diskio_bytesread) == 144);
    assert!(size_of::<ProcBsdInfo>() == 136 && size_of::<ProcTaskInfo>() == 96);
    assert!(size_of::<ProcTaskAllInfo>() == 232);
    assert!(offset_of!(ProcBsdInfo, pid) == 12 && offset_of!(ProcBsdInfo, uid) == 20);
    assert!(offset_of!(ProcTaskInfo, threadnum) == 84);
    assert!(size_of::<IfMediaReq>() == 44);
    assert!(offset_of!(IfMediaReq, current) == 16 && offset_of!(IfMediaReq, status) == 24);
    assert!(size_of::<SmcData>() == 80);
    assert!(offset_of!(SmcData, limits) == 12 && offset_of!(SmcData, info) == 28);
    assert!(offset_of!(SmcData, result) == 40 && offset_of!(SmcData, command) == 42);
    assert!(offset_of!(SmcData, data) == 44 && offset_of!(SmcData, bytes) == 48);
};

extern "C" {
    static mach_task_self_: MachPort;
    fn alarm(seconds: c_uint) -> c_uint;
    fn clock_gettime(clock: c_uint, time: *mut TimeSpec) -> c_int;
    fn close(fd: c_int) -> c_int;
    fn ioctl(fd: c_int, request: u64, ...) -> c_int;
    fn sigaction(signal: c_int, action: *const SigAction, old: *mut SigAction) -> c_int;
    fn snprintf(buffer: *mut c_char, size: usize, format: *const c_char, ...) -> c_int;
    fn socket(domain: c_int, kind: c_int, protocol: c_int) -> c_int;
    fn sysctl(
        name: *const c_int,
        length: c_uint,
        old: *mut c_void,
        old_length: *mut usize,
        new: *const c_void,
        new_length: usize,
    ) -> c_int;
    fn sysctlbyname(
        name: *const c_char,
        old: *mut c_void,
        old_length: *mut usize,
        new: *const c_void,
        new_length: usize,
    ) -> c_int;
    fn write(fd: c_int, buffer: *const c_void, count: usize) -> isize;

    fn host_page_size(host: MachPort, size: *mut usize) -> KernReturn;
    fn host_statistics64(host: MachPort, flavor: c_int, info: *mut c_int, count: *mut u32) -> KernReturn;
    fn mach_host_self() -> MachPort;
    fn mach_port_deallocate(task: MachPort, name: MachPort) -> KernReturn;
    fn mach_timebase_info(info: *mut MachTimebaseInfo) -> KernReturn;

    fn proc_listallpids(buffer: *mut c_void, size: c_int) -> c_int;
    fn proc_name(pid: c_int, buffer: *mut c_void, size: u32) -> c_int;
    /// Declared as `rusage_info_t *` (`void **`), but libproc writes the record itself there.
    fn proc_pid_rusage(pid: c_int, flavor: c_int, buffer: *mut c_void) -> c_int;
    fn proc_pidinfo(pid: c_int, flavor: c_int, arg: u64, buffer: *mut c_void, size: c_int) -> c_int;
}

#[link(name = "CoreFoundation", kind = "framework")]
extern "C" {
    static kCFURLVolumeAvailableCapacityForImportantUsageKey: CFStringRef;
    fn __CFStringMakeConstantString(text: *const c_char) -> CFStringRef;
    fn CFDictionaryGetTypeID() -> usize;
    fn CFDictionaryGetValue(dictionary: CFTypeRef, key: *const c_void) -> *const c_void;
    fn CFGetTypeID(value: CFTypeRef) -> usize;
    fn CFNumberGetTypeID() -> usize;
    fn CFNumberGetValue(number: CFTypeRef, kind: CFIndex, value: *mut c_void) -> u8;
    fn CFRelease(value: CFTypeRef);
    fn CFStringCreateWithCString(allocator: CFTypeRef, text: *const c_char, encoding: u32) -> CFStringRef;
    fn CFStringGetCharacterAtIndex(string: CFStringRef, index: CFIndex) -> u16;
    fn CFStringGetFileSystemRepresentation(string: CFStringRef, buffer: *mut c_char, size: CFIndex) -> u8;
    fn CFStringGetLength(string: CFStringRef) -> CFIndex;
    fn CFStringGetMaximumSizeOfFileSystemRepresentation(string: CFStringRef) -> CFIndex;
    fn CFURLCopyResourcePropertyForKey(
        url: CFTypeRef,
        key: CFStringRef,
        value: *mut CFTypeRef,
        error: *mut CFTypeRef,
    ) -> u8;
    fn CFURLCreateWithFileSystemPath(
        allocator: CFTypeRef,
        path: CFStringRef,
        style: CFIndex,
        is_directory: u8,
    ) -> CFTypeRef;
}

#[link(name = "CoreFoundation", kind = "framework")]
extern "C" {
    static kCFTypeArrayCallBacks: CfArrayCallBacks;
    fn CFArrayCreate(allocator: CFTypeRef, values: *const CFTypeRef, count: CFIndex, callbacks: *const CfArrayCallBacks) -> CFTypeRef;
    fn CFArrayGetCount(array: CFTypeRef) -> CFIndex;
    fn CFArrayGetTypeID() -> usize;
    fn CFArrayGetValueAtIndex(array: CFTypeRef, index: CFIndex) -> CFTypeRef;
    fn CFDictionaryCreateMutableCopy(allocator: CFTypeRef, capacity: CFIndex, dictionary: CFTypeRef) -> CFTypeRef;
    fn CFDictionarySetValue(dictionary: CFTypeRef, key: *const c_void, value: *const c_void);
    fn CFStringGetCString(string: CFStringRef, buffer: *mut c_char, size: CFIndex, encoding: u32) -> u8;
    fn CFStringGetTypeID() -> usize;
}

/// CFArrayCallBacks; only its address (kCFTypeArrayCallBacks) is used.
#[repr(C)]
struct CfArrayCallBacks {
    version: CFIndex,
    retain: *const c_void,
    release: *const c_void,
    copy_description: *const c_void,
    equal: *const c_void,
}

// libIOReport (private, in the shared cache; the SDK ships its .tbd). The same read-only channel API macmon and mactop
// use without root: copy channel descriptions, subscribe to a filtered copy, take one sample of cumulative counters.
#[link(name = "IOReport", kind = "dylib")]
extern "C" {
    fn IOReportCopyChannelsForDriver(service: MachPort, a: u64, b: u64) -> CFTypeRef;
    fn IOReportCopyChannelsInGroup(group: CFStringRef, subgroup: CFStringRef, a: u64, b: u64, c: u64) -> CFTypeRef;
    fn IOReportChannelGetGroup(channel: CFTypeRef) -> CFStringRef;
    fn IOReportChannelGetSubGroup(channel: CFTypeRef) -> CFStringRef;
    fn IOReportChannelGetChannelName(channel: CFTypeRef) -> CFStringRef;
    fn IOReportChannelGetUnitLabel(channel: CFTypeRef) -> CFStringRef;
    fn IOReportCreateSubscription(
        a: *const c_void,
        desired: CFTypeRef,
        subscribed: *mut CFTypeRef,
        channel_id: u64,
        b: CFTypeRef,
    ) -> CFTypeRef;
    fn IOReportCreateSamples(subscription: CFTypeRef, subscribed: CFTypeRef, a: CFTypeRef) -> CFTypeRef;
    fn IOReportSimpleGetIntegerValue(sample: CFTypeRef, index: i32) -> i64;
}

#[link(name = "IOKit", kind = "framework")]
extern "C" {
    fn IORegistryEntryGetParentEntry(entry: MachPort, plane: *const c_char, parent: *mut MachPort) -> KernReturn;
    fn IOConnectCallStructMethod(
        connection: MachPort,
        selector: u32,
        input: *const c_void,
        input_size: usize,
        output: *mut c_void,
        output_size: *mut usize,
    ) -> KernReturn;
    fn IOIteratorNext(iterator: MachPort) -> MachPort;
    fn IOObjectRelease(object: MachPort) -> KernReturn;
    fn IORegistryEntryCreateCFProperty(entry: MachPort, key: CFStringRef, allocator: CFTypeRef, options: u32) -> CFTypeRef;
    fn IORegistryEntryGetName(entry: MachPort, name: *mut c_char) -> KernReturn;
    fn IOServiceClose(connection: MachPort) -> KernReturn;
    fn IOServiceGetMatchingServices(main_port: MachPort, matching: CFTypeRef, iterator: *mut MachPort) -> KernReturn;
    fn IOServiceMatching(name: *const c_char) -> CFTypeRef;
    fn IOServiceOpen(service: MachPort, task: MachPort, kind: u32, connection: *mut MachPort) -> KernReturn;
}

/// Appends formatted text to the stdout buffer; writing into a Vec cannot fail.
macro_rules! emit {
    ($out:expr, $($format:tt)*) => {
        let _ = write!($out, $($format)*);
    };
}

/// Released with CFRelease when dropped. Never wraps a null reference.
struct CfOwned(CFTypeRef);
impl CfOwned {
    fn new(value: CFTypeRef) -> Option<Self> {
        // Lazy: an eagerly built Self(null) would be dropped and call CFRelease(NULL).
        (!value.is_null()).then(|| Self(value))
    }
    fn has_type(&self, type_id: usize) -> bool {
        unsafe { CFGetTypeID(self.0) == type_id }
    }
}
impl Drop for CfOwned {
    fn drop(&mut self) {
        unsafe { CFRelease(self.0) }
    }
}

/// An IOKit service or iterator released with IOObjectRelease when dropped.
struct IoObject(MachPort);
impl Drop for IoObject {
    fn drop(&mut self) {
        unsafe {
            IOObjectRelease(self.0);
        }
    }
}

fn matching_services(class: &CStr) -> Option<IoObject> {
    let mut iterator = IO_OBJECT_NULL;
    // IOServiceGetMatchingServices consumes the matching dictionary.
    let status = unsafe { IOServiceGetMatchingServices(IO_MAIN_PORT_DEFAULT, IOServiceMatching(class.as_ptr()), &mut iterator) };
    (status == KERN_SUCCESS).then(|| IoObject(iterator))
}

fn next_service(iterator: &IoObject) -> Option<IoObject> {
    let service = unsafe { IOIteratorNext(iterator.0) };
    (service != IO_OBJECT_NULL).then(|| IoObject(service))
}

fn constant_string(text: &CStr) -> CFStringRef {
    // Interned and never released, exactly like CFSTR.
    unsafe { __CFStringMakeConstantString(text.as_ptr()) }
}

fn mach_task_self() -> MachPort {
    unsafe { mach_task_self_ }
}

fn monotonic_ns() -> u64 {
    let mut time = TimeSpec { seconds: 0, nanoseconds: 0 };
    if unsafe { clock_gettime(CLOCK_MONOTONIC, &mut time) } != 0 {
        return 0;
    }
    (time.seconds as u64).wrapping_mul(1_000_000_000).wrapping_add(time.nanoseconds as u64)
}

fn sysctl_value<T>(name: &CStr, value: &mut T) -> Option<usize> {
    let mut size = size_of::<T>();
    let status = unsafe { sysctlbyname(name.as_ptr(), (value as *mut T).cast(), &mut size, ptr::null(), 0) };
    (status == 0).then_some(size)
}

/// printf("%.9g") through the C library so float text is byte-identical to the C helper.
fn emit_g9(out: &mut Vec<u8>, value: f64) {
    let mut buffer = [0 as c_char; 32];
    let length = unsafe { snprintf(buffer.as_mut_ptr(), buffer.len(), c"%.9g".as_ptr(), value) };
    let bytes = unsafe { CStr::from_ptr(buffer.as_ptr()) }.to_bytes();
    if length >= 0 {
        out.extend_from_slice(bytes);
    }
}

/// CoreFoundation equivalent of NSString stringWithUTF8String + isAbsolutePath + NSURL
/// fileURLWithPath + NSURLVolumeAvailableCapacityForImportantUsageKey.
fn volume_available_important(path: &CStr) -> Option<u64> {
    let string = CfOwned::new(unsafe { CFStringCreateWithCString(ptr::null(), path.as_ptr(), CF_STRING_ENCODING_UTF8) })?;
    let length = unsafe { CFStringGetLength(string.0) };
    // NSString isAbsolutePath: a leading slash or tilde.
    if length == 0 || !matches!(unsafe { CFStringGetCharacterAtIndex(string.0, 0) }, 0x2f | 0x7e) {
        return None;
    }
    let url = CfOwned::new(unsafe {
        CFURLCreateWithFileSystemPath(ptr::null(), string.0, CF_URL_POSIX_PATH_STYLE, is_directory(&string) as u8)
    })?;
    let mut value: CFTypeRef = ptr::null();
    let found = unsafe {
        CFURLCopyResourcePropertyForKey(url.0, kCFURLVolumeAvailableCapacityForImportantUsageKey, &mut value, ptr::null_mut())
    };
    let capacity = CfOwned::new(value);
    // CFBoolean (an NSNumber in Objective-C) has its own type ID, so it is rejected here too.
    let capacity = capacity.filter(|capacity| found != 0 && capacity.has_type(unsafe { CFNumberGetTypeID() }))?;
    // -[NSNumber doubleValue] converts regardless of CFNumberGetValue's lossy-conversion flag.
    let mut bytes = f64::NAN;
    unsafe { CFNumberGetValue(capacity.0, CF_NUMBER_DOUBLE_TYPE, (&mut bytes as *mut f64).cast()) };
    // JSON consumers use IEEE-754 numbers: do not round or invent capacity.
    if !bytes.is_finite() || bytes < 0.0 || bytes > 9007199254740991.0 || bytes.trunc() != bytes {
        return None;
    }
    Some(bytes as u64)
}

/// NSURL fileURLWithPath: a trailing slash or an existing directory (symlinks followed).
fn is_directory(path: &CfOwned) -> bool {
    let size = unsafe { CFStringGetMaximumSizeOfFileSystemRepresentation(path.0) };
    let Ok(size) = usize::try_from(size) else { return false };
    let mut buffer = vec![0 as c_char; size.max(1)];
    if unsafe { CFStringGetFileSystemRepresentation(path.0, buffer.as_mut_ptr(), buffer.len() as CFIndex) } == 0 {
        return false;
    }
    let representation = unsafe { CStr::from_ptr(buffer.as_ptr()) }.to_bytes();
    representation.ends_with(b"/")
        || std::fs::metadata(std::ffi::OsStr::from_bytes(representation)).is_ok_and(|metadata| metadata.is_dir())
}

fn memory(out: &mut Vec<u8>) {
    let mut stats = VmStatistics64::default();
    let mut count = HOST_VM_INFO64_COUNT;
    let mut page_size: usize = 0;
    let (status, page_status) = unsafe {
        let host = mach_host_self();
        let status = host_statistics64(host, HOST_VM_INFO64, (&mut stats as *mut VmStatistics64).cast(), &mut count);
        let page_status = host_page_size(host, &mut page_size);
        mach_port_deallocate(mach_task_self(), host);
        (status, page_status)
    };
    let mut total: u64 = 0;
    if status != KERN_SUCCESS
        || page_status != KERN_SUCCESS
        || page_size == 0
        || sysctl_value(c"hw.memsize", &mut total).is_none()
        || stats.free_count < stats.speculative_count
        || stats.internal_page_count < stats.purgeable_count
    {
        emit!(out, "\"memoryBreakdown\":null,");
        return;
    }
    // XNU includes speculative pages in free_count and file-backed pages.
    // Exclude speculative from truly free to avoid double-counting cached RAM.
    // Available is free + reclaimable file-backed/purgeable cache, NOT a kernel
    // MemAvailable guarantee. Wired/compressed are already part of used.
    let page = page_size as u64;
    let free_bytes = u64::from(stats.free_count - stats.speculative_count).wrapping_mul(page);
    let cached = (u64::from(stats.external_page_count) + u64::from(stats.purgeable_count)).wrapping_mul(page);
    let wired = u64::from(stats.wire_count).wrapping_mul(page);
    let compressed = u64::from(stats.compressor_page_count).wrapping_mul(page);
    let used = u64::from(stats.internal_page_count - stats.purgeable_count)
        .wrapping_mul(page)
        .wrapping_add(wired)
        .wrapping_add(compressed);
    let available = free_bytes.wrapping_add(cached);
    if total == 0 || used > total || available > total || used.wrapping_add(available) > total {
        emit!(out, "\"memoryBreakdown\":null,");
        return;
    }
    emit!(out, "\"memoryBreakdown\":{{\"usedBytes\":{used},\"availableBytes\":{available},\"cachedBytes\":{cached},\"freeBytes\":{free_bytes},\"wiredBytes\":{wired},\"compressedBytes\":{compressed}}},");
}

fn memory_pressure(out: &mut Vec<u8>) {
    let mut level: c_int = 0;
    match sysctl_value(c"kern.memorystatus_vm_pressure_level", &mut level) {
        Some(size) if size == size_of::<c_int>() && matches!(level, 1 | 2 | 4) => {
            let name = match level {
                1 => "normal",
                2 => "warning",
                _ => "critical",
            };
            emit!(out, "\"memoryPressure\":\"{name}\",");
        }
        _ => {
            emit!(out, "\"memoryPressure\":null,");
        }
    }
}

fn json_name(out: &mut Vec<u8>, name: &[u8]) {
    out.push(b'"');
    for &byte in name {
        if byte == b'"' || byte == b'\\' {
            out.extend_from_slice(&[b'\\', byte]);
        } else if byte < 32 {
            emit!(out, "\\u{byte:04x}");
        } else {
            out.push(byte);
        }
    }
    out.push(b'"');
}

fn rusage(pid: c_int, usage: &mut RusageInfoV2) -> bool {
    unsafe { proc_pid_rusage(pid, RUSAGE_INFO_V2, (usage as *mut RusageInfoV2).cast()) == 0 }
}

fn processes(out: &mut Vec<u8>) {
    let mut pids = [0 as c_int; MAX_PIDS];
    let mut timebase = MachTimebaseInfo::default();
    if unsafe { mach_timebase_info(&mut timebase) } != KERN_SUCCESS || timebase.numer == 0 || timebase.denom == 0 {
        emit!(out, "\"processes\":null,");
        return;
    }
    let total = unsafe { proc_listallpids(ptr::null_mut(), 0) };
    let count = unsafe { proc_listallpids(pids.as_mut_ptr().cast(), size_of::<[c_int; MAX_PIDS]>() as c_int) };
    if total < 0 || count <= 0 || count as usize > MAX_PIDS {
        emit!(out, "\"processes\":null,");
        return;
    }
    let at = monotonic_ns();
    if at == 0 {
        emit!(out, "\"processes\":null,");
        return;
    }
    emit!(out, "\"processes\":{{\"sampledAtNanoseconds\":\"{at}\",\"rows\":[");
    let mut emitted: u32 = 0;
    let mut omitted: u32 = if total > count { (total - count) as u32 } else { 0 };
    for &pid in &pids[..count as usize] {
        if pid <= 0 {
            continue;
        }
        let mut usage = RusageInfoV2::default();
        let mut name = [0u8; 256];
        if !rusage(pid, &mut usage)
            || usage.proc_start_abstime == 0
            || unsafe { proc_name(pid, name.as_mut_ptr().cast(), name.len() as u32) } <= 0
        {
            omitted = omitted.wrapping_add(1);
            continue;
        }
        // XNU fill_task_rusage copies task_power_info's Mach absolute-time
        // CPU counters unchanged. Convert before exposing the nanosecond contract;
        // on Apple Silicon the timebase is not 1:1. Wide sum/product avoid overflow.
        let cpu_ns = (u128::from(usage.user_time) + u128::from(usage.system_time)) * u128::from(timebase.numer)
            / u128::from(timebase.denom);
        let Ok(cpu_ns) = u64::try_from(cpu_ns) else {
            omitted = omitted.wrapping_add(1);
            continue;
        };
        // One bounded public libproc call supplies effective UID and thread count.
        // Numeric UID avoids NSS/directory-service lookups. Bracket enrichment
        // with the rusage start identity so a recycled PID cannot mix owners.
        let mut task = ProcTaskAllInfo::default();
        let task_size = size_of::<ProcTaskAllInfo>() as c_int;
        let has_task = unsafe {
            proc_pidinfo(pid, PROC_PIDTASKALLINFO, 0, (&mut task as *mut ProcTaskAllInfo).cast(), task_size)
        } == task_size
            && task.bsd.pid == pid as u32;
        let mut after = RusageInfoV2::default();
        if !rusage(pid, &mut after) || after.proc_start_abstime != usage.proc_start_abstime {
            omitted = omitted.wrapping_add(1);
            continue;
        }
        let separator = if emitted > 0 { "," } else { "" };
        emitted = emitted.wrapping_add(1);
        emit!(out, "{separator}{{\"pid\":{pid},\"name\":");
        let name = CStr::from_bytes_until_nul(&name).map_or(&name[..], CStr::to_bytes);
        json_name(out, name);
        emit!(
            out,
            ",\"startIdentity\":\"{}\",\"cpuNanoseconds\":\"{cpu_ns}\",\"rssBytes\":{},\"diskReadBytes\":\"{}\",\"diskWrittenBytes\":\"{}\",\"threadCount\":",
            usage.proc_start_abstime,
            usage.resident_size,
            usage.diskio_bytesread,
            usage.diskio_byteswritten
        );
        if has_task && task.task.threadnum >= 0 {
            emit!(out, "{}", task.task.threadnum);
        } else {
            emit!(out, "null");
        }
        if has_task {
            emit!(out, ",\"user\":\"UID {}\"}}", task.bsd.uid);
        } else {
            emit!(out, ",\"user\":null}}");
        }
    }
    emit!(out, "],\"omittedCount\":{omitted}}},");
}

fn gpu(out: &mut Vec<u8>) {
    let mut usage: f64 = -1.0;
    if let Some(iterator) = matching_services(c"AGXAccelerator") {
        while let Some(service) = next_service(&iterator) {
            let stats = CfOwned::new(unsafe {
                IORegistryEntryCreateCFProperty(service.0, constant_string(c"PerformanceStatistics"), ptr::null(), 0)
            });
            if let Some(stats) = stats.filter(|stats| stats.has_type(unsafe { CFDictionaryGetTypeID() })) {
                let number = unsafe { CFDictionaryGetValue(stats.0, constant_string(c"Device Utilization %")) };
                let mut value: f64 = 0.0;
                if !number.is_null()
                    && unsafe { CFGetTypeID(number) == CFNumberGetTypeID() }
                    && unsafe { CFNumberGetValue(number, CF_NUMBER_DOUBLE_TYPE, (&mut value as *mut f64).cast()) } != 0
                    && value.is_finite()
                    && (0.0..=100.0).contains(&value)
                {
                    usage = usage.max(value);
                }
            }
        }
    }
    if usage < 0.0 {
        emit!(out, "\"gpu\":null,");
    } else {
        emit!(out, "\"gpu\":{{\"usagePercent\":");
        emit_g9(out, usage);
        emit!(out, "}},");
    }
}

/// A borrowed CFString as bounded UTF-8 text; None for other types or longer text.
fn cf_text(value: CFTypeRef) -> Option<String> {
    if value.is_null() || unsafe { CFGetTypeID(value) != CFStringGetTypeID() } {
        return None;
    }
    let mut buffer = [0 as c_char; 128];
    if unsafe { CFStringGetCString(value, buffer.as_mut_ptr(), buffer.len() as CFIndex, CF_STRING_ENCODING_UTF8) } == 0 {
        return None;
    }
    unsafe { CStr::from_ptr(buffer.as_ptr()) }.to_str().ok().map(str::to_owned)
}

/// A borrowed CFNumber from a CFDictionary as an integer.
fn dictionary_integer(dictionary: CFTypeRef, key: &CStr) -> Option<i64> {
    let number = unsafe { CFDictionaryGetValue(dictionary, constant_string(key)) };
    let mut value: i64 = 0;
    (!number.is_null()
        && unsafe { CFGetTypeID(number) == CFNumberGetTypeID() }
        && unsafe { CFNumberGetValue(number, CF_NUMBER_SINT64_TYPE, (&mut value as *mut i64).cast()) } != 0)
        .then_some(value)
}

fn registry_dictionary(service: &IoObject, key: &CStr) -> Option<CfOwned> {
    let value = CfOwned::new(unsafe { IORegistryEntryCreateCFProperty(service.0, constant_string(key), ptr::null(), 0) })?;
    value.has_type(unsafe { CFDictionaryGetTypeID() }).then_some(value)
}

/// Energy units IOReport uses for its simple energy counters, in nanojoules.
fn nanojoules_per_unit(label: &str) -> Option<u64> {
    match label {
        "mJ" => Some(1_000_000),
        "uJ" | "µJ" => Some(1_000),
        "nJ" => Some(1),
        _ => None,
    }
}

type ChannelFilter = fn(&str, &str, &str) -> bool;

fn channel_matches(channel: CFTypeRef, filter: ChannelFilter) -> bool {
    let group = cf_text(unsafe { IOReportChannelGetGroup(channel) }).unwrap_or_default();
    let subgroup = cf_text(unsafe { IOReportChannelGetSubGroup(channel) }).unwrap_or_default();
    let name = cf_text(unsafe { IOReportChannelGetChannelName(channel) }).unwrap_or_default();
    filter(&group, &subgroup, &name)
}

/// One sample of the matching cumulative energy channels (summed, in nanojoules). Subscribes to a filtered copy of
/// `channels`, so only these counters are read.
fn sampled_energy(channels: &CfOwned, filter: ChannelFilter) -> Option<u64> {
    if !channels.has_type(unsafe { CFDictionaryGetTypeID() }) {
        return None;
    }
    let list = unsafe { CFDictionaryGetValue(channels.0, constant_string(c"IOReportChannels")) };
    if list.is_null() || unsafe { CFGetTypeID(list) != CFArrayGetTypeID() } {
        return None;
    }
    let count = unsafe { CFArrayGetCount(list) };
    let mut wanted: Vec<CFTypeRef> = Vec::new();
    for index in 0..count.clamp(0, 4096) {
        let channel = unsafe { CFArrayGetValueAtIndex(list, index) };
        if !channel.is_null() && unsafe { CFGetTypeID(channel) == CFDictionaryGetTypeID() } && channel_matches(channel, filter) {
            wanted.push(channel);
        }
        if wanted.len() == 16 {
            break;
        }
    }
    if wanted.is_empty() {
        return None;
    }
    let filtered = CfOwned::new(unsafe { CFArrayCreate(ptr::null(), wanted.as_ptr(), wanted.len() as CFIndex, &kCFTypeArrayCallBacks) })?;
    let desired = CfOwned::new(unsafe { CFDictionaryCreateMutableCopy(ptr::null(), 0, channels.0) })?;
    unsafe { CFDictionarySetValue(desired.0, constant_string(c"IOReportChannels"), filtered.0) };
    let mut subscribed: CFTypeRef = ptr::null();
    let subscription = CfOwned::new(unsafe { IOReportCreateSubscription(ptr::null(), desired.0, &mut subscribed, 0, ptr::null()) });
    let subscribed = CfOwned::new(subscribed);
    let (subscription, subscribed) = (subscription?, subscribed?);
    let samples = CfOwned::new(unsafe { IOReportCreateSamples(subscription.0, subscribed.0, ptr::null()) })?;
    if !samples.has_type(unsafe { CFDictionaryGetTypeID() }) {
        return None;
    }
    let rows = unsafe { CFDictionaryGetValue(samples.0, constant_string(c"IOReportChannels")) };
    if rows.is_null() || unsafe { CFGetTypeID(rows) != CFArrayGetTypeID() } {
        return None;
    }
    let mut total: u64 = 0;
    let mut found = false;
    for index in 0..unsafe { CFArrayGetCount(rows) }.clamp(0, 16) {
        let sample = unsafe { CFArrayGetValueAtIndex(rows, index) };
        if sample.is_null() || unsafe { CFGetTypeID(sample) != CFDictionaryGetTypeID() } || !channel_matches(sample, filter) {
            continue;
        }
        let scale = nanojoules_per_unit(&cf_text(unsafe { IOReportChannelGetUnitLabel(sample) })?)?;
        let value = u64::try_from(unsafe { IOReportSimpleGetIntegerValue(sample, 0) }).ok()?;
        total = total.checked_add(value.checked_mul(scale)?)?;
        found = true;
    }
    found.then_some(total)
}

fn pmp_ane(group: &str, subgroup: &str, name: &str) -> bool {
    group == "PMP" && subgroup == "Energy Counters" && name == "ANE"
}
fn energy_model_ane(group: &str, _subgroup: &str, name: &str) -> bool {
    group == "Energy Model" && name.starts_with("ANE")
}

/// The power-management coprocessor's IOReport endpoint (RTBuddy(PMP)): its per-block energy counters include ANE.
/// Asking this one driver costs a few milliseconds; a registry-wide group lookup costs tens.
fn pmp_ane_energy() -> Option<u64> {
    let iterator = matching_services(c"RTBuddyIOReportingEndpoint")?;
    while let Some(service) = next_service(&iterator) {
        let mut parent = IO_OBJECT_NULL;
        if unsafe { IORegistryEntryGetParentEntry(service.0, c"IOService".as_ptr(), &mut parent) } != KERN_SUCCESS {
            continue;
        }
        let parent = IoObject(parent);
        let mut name = [0 as c_char; 128];
        if unsafe { IORegistryEntryGetName(parent.0, name.as_mut_ptr()) } != KERN_SUCCESS
            || unsafe { CStr::from_ptr(name.as_ptr()) } != c"RTBuddy(PMP)"
        {
            continue;
        }
        let Some(channels) = CfOwned::new(unsafe { IOReportCopyChannelsForDriver(service.0, 0, 0) }) else {
            continue;
        };
        if let Some(energy) = sampled_energy(&channels, pmp_ane) {
            return Some(energy);
        }
    }
    None
}

/// Apple Neural Engine: the H11ANEIn driver's core count, architecture and power state, and the cumulative ANE energy
/// counter. Control turns two counters into watts; a power-gated ANE (state 0) draws nothing. ANE utilisation has no
/// public counter, so none is invented. The registry-wide "Energy Model" fallback (Macs without the PMP endpoint) runs
/// only while the ANE is powered.
fn accelerators(out: &mut Vec<u8>) {
    let Some(service) = matching_services(c"H11ANEIn").and_then(|iterator| next_service(&iterator)) else {
        emit!(out, "\"accelerators\":[],");
        return;
    };
    let (mut cores, mut model) = (None, None);
    if let Some(properties) = registry_dictionary(&service, c"DeviceProperties") {
        cores = dictionary_integer(properties.0, c"ANEDevicePropertyNumANECores").filter(|value| (1..=1024).contains(value));
        model = cf_text(unsafe { CFDictionaryGetValue(properties.0, constant_string(c"ANEDevicePropertyTypeANEArchitectureTypeStr")) })
            .filter(|text| (1..=16).contains(&text.len()) && text.bytes().all(|byte| byte.is_ascii_alphanumeric()));
    }
    let powered = registry_dictionary(&service, c"IOPowerManagement")
        .and_then(|power| dictionary_integer(power.0, c"CurrentPowerState"))
        .map(|state| state > 0);
    drop(service);
    let mut source = "pmp";
    let mut energy = pmp_ane_energy();
    if energy.is_none() && powered == Some(true) {
        source = "energy-model";
        energy = CfOwned::new(unsafe {
            IOReportCopyChannelsInGroup(constant_string(c"Energy Model"), ptr::null(), 0, 0, 0)
        })
        .and_then(|channels| sampled_energy(&channels, energy_model_ane));
    }
    let at = monotonic_ns();
    emit!(out, "\"accelerators\":[{{\"kind\":\"ane\",\"name\":\"Apple Neural Engine\",\"cores\":");
    match cores {
        Some(value) => {
            emit!(out, "{value}");
        }
        None => {
            emit!(out, "null");
        }
    }
    emit!(out, ",\"model\":");
    match model {
        Some(text) => {
            emit!(out, "\"{text}\"");
        }
        None => {
            emit!(out, "null");
        }
    }
    emit!(out, ",\"powered\":");
    match powered {
        Some(value) => {
            emit!(out, "{value}");
        }
        None => {
            emit!(out, "null");
        }
    }
    match energy.filter(|_| at != 0) {
        Some(nanojoules) => {
            emit!(out, ",\"sampledAtNanoseconds\":\"{at}\",\"energyNanojoules\":\"{nanojoules}\",\"energySource\":\"{source}\"}}],");
        }
        None => {
            emit!(out, ",\"sampledAtNanoseconds\":null,\"energyNanojoules\":null,\"energySource\":null}}],");
        }
    }
}

// Kernel interface indices and counters stay internal; API exposes only rates/count.
#[derive(Clone, Copy, Default)]
struct Counters {
    index: u32,
    received: u64,
    sent: u64,
}

fn read_u16(bytes: &[u8], at: usize) -> u16 {
    u16::from_ne_bytes([bytes[at], bytes[at + 1]])
}
fn read_i32(bytes: &[u8], at: usize) -> i32 {
    i32::from_ne_bytes(bytes[at..at + 4].try_into().unwrap_or_default())
}
fn read_u64(bytes: &[u8], at: usize) -> u64 {
    u64::from_ne_bytes(bytes[at..at + 8].try_into().unwrap_or_default())
}

/// Only a live Ethernet/Wi-Fi medium counts. IFF_RUNNING alone can remain set on unplugged
/// adapters and virtual interfaces.
fn active_medium(media_socket: c_int, name: &[u8]) -> bool {
    let mut media = IfMediaReq { name: [0; IFNAMSIZ], current: 0, mask: 0, status: 0, active: 0, count: 0, ulist: ptr::null_mut() };
    media.name[..name.len()].copy_from_slice(name);
    if media_socket < 0 || unsafe { ioctl(media_socket, SIOCGIFMEDIA, &mut media as *mut IfMediaReq) } != 0 {
        return false;
    }
    let (status, current) = (media.status, media.current);
    status & (IFM_AVALID | IFM_ACTIVE) == IFM_AVALID | IFM_ACTIVE && matches!(current & IFM_NMASK, IFM_ETHER | IFM_IEEE80211)
}

/// Fills `interfaces` from NET_RT_IFLIST2; None for any malformed record or interface overflow.
fn interface_counters(media_socket: c_int, interfaces: &mut [Counters; MAX_INTERFACES]) -> Option<usize> {
    let mib = [CTL_NET, PF_ROUTE, 0, 0, NET_RT_IFLIST2, 0];
    let mut length: usize = 0;
    if unsafe { sysctl(mib.as_ptr(), 6, ptr::null_mut(), &mut length, ptr::null(), 0) } != 0
        || length == 0
        || length > MAX_ROUTE_BUFFER
    {
        return None;
    }
    let mut buffer = Vec::new();
    buffer.try_reserve_exact(length).ok()?;
    buffer.resize(length, 0u8);
    if unsafe { sysctl(mib.as_ptr(), 6, buffer.as_mut_ptr().cast(), &mut length, ptr::null(), 0) } != 0 {
        return None;
    }
    buffer.truncate(length);
    let length = buffer.len();
    let mut count = 0;
    let mut offset = 0;
    while offset < length {
        // IFLIST2 also carries shorter RTM_NEWADDR records: inspect only their
        // common four-byte prefix before requiring an interface-info payload.
        if length - offset < 4 {
            return None;
        }
        let record_length = usize::from(read_u16(&buffer, offset));
        let (version, kind) = (buffer[offset + 2], buffer[offset + 3]);
        if record_length < 4 || record_length > length - offset {
            return None;
        }
        if version == RTM_VERSION && kind == RTM_IFINFO2 {
            if record_length < IF_MSGHDR2_SIZE + SDL_DATA {
                return None;
            }
            let info = &buffer[offset..offset + record_length];
            let link = &info[IF_MSGHDR2_SIZE..];
            let (link_length, family, name_length) =
                (usize::from(link[SDL_LEN]), link[SDL_FAMILY], usize::from(link[SDL_NLEN]));
            if link_length > link.len() || link_length < SDL_DATA + name_length {
                return None;
            }
            let name = &link[SDL_DATA..SDL_DATA + name_length];
            // enN Ethernet/Wi-Fi only: omit lo, bridge, awdl, utun, tap and VM links.
            let en = family == AF_LINK
                && name_length >= 3
                && name_length < IFNAMSIZ
                && name.starts_with(b"en")
                && name[2..].iter().all(u8::is_ascii_digit);
            let flags = read_i32(info, IFM_FLAGS);
            if en
                && info[IFI_TYPE] == IFT_ETHER
                && flags & (IFF_UP | IFF_RUNNING) == IFF_UP | IFF_RUNNING
                && flags & (IFF_LOOPBACK | IFF_POINTOPOINT) == 0
                && active_medium(media_socket, name)
            {
                if count == MAX_INTERFACES {
                    return None;
                }
                interfaces[count] = Counters {
                    index: u32::from(read_u16(info, IFM_INDEX)),
                    received: read_u64(info, IFI_IBYTES),
                    sent: read_u64(info, IFI_OBYTES),
                };
                count += 1;
            }
        }
        offset += record_length;
    }
    (count > 0).then_some(count)
}

fn network(out: &mut Vec<u8>) {
    let mut interfaces = [Counters::default(); MAX_INTERFACES];
    let media_socket = unsafe { socket(AF_INET, SOCK_DGRAM, 0) };
    let count = interface_counters(media_socket, &mut interfaces);
    if media_socket >= 0 {
        unsafe { close(media_socket) };
    }
    let at = monotonic_ns();
    let Some(count) = count.filter(|_| at != 0) else {
        emit!(out, "\"network\":null,");
        return;
    };
    let interfaces = &mut interfaces[..count];
    interfaces.sort_by_key(|interface| interface.index);
    emit!(out, "\"network\":{{\"sampledAtNanoseconds\":\"{at}\",\"interfaces\":[");
    for (i, interface) in interfaces.iter().enumerate() {
        let separator = if i > 0 { "," } else { "" };
        emit!(
            out,
            "{separator}{{\"index\":{},\"receivedBytes\":\"{}\",\"sentBytes\":\"{}\"}}",
            interface.index,
            interface.received,
            interface.sent
        );
    }
    emit!(out, "]}},");
}

fn smc_read(connection: MachPort, input: &SmcData, output: &mut SmcData) -> bool {
    let mut size = size_of::<SmcData>();
    let status = unsafe {
        IOConnectCallStructMethod(
            connection,
            2,
            (input as *const SmcData).cast(),
            size_of::<SmcData>(),
            (output as *mut SmcData).cast(),
            &mut size,
        )
    };
    status == KERN_SUCCESS && size == size_of::<SmcData>() && output.result == 0
}

fn smc_connection() -> Option<MachPort> {
    let iterator = matching_services(c"AppleSMC")?;
    let mut connection = IO_OBJECT_NULL;
    while let Some(service) = next_service(&iterator) {
        let mut name = [0 as c_char; 128];
        if unsafe { IORegistryEntryGetName(service.0, name.as_mut_ptr()) } == KERN_SUCCESS
            && unsafe { CStr::from_ptr(name.as_ptr()) } == c"AppleSMCKeysEndpoint"
        {
            unsafe { IOServiceOpen(service.0, mach_task_self(), 0, &mut connection) };
        }
        drop(service);
        if connection != IO_OBJECT_NULL {
            break;
        }
    }
    (connection != IO_OBJECT_NULL).then_some(connection)
}

fn system_power() -> Option<f64> {
    let connection = smc_connection()?;
    let mut input = SmcData { key: 0x5053_5452, command: 9, ..SmcData::default() }; // PSTR, Watts
    let mut output = SmcData::default();
    let mut watts = None;
    if smc_read(connection, &input, &mut output) && output.info.size == 4 && output.info.kind == 0x666c_7420 {
        // flt
        input.info = output.info;
        input.command = 5;
        output = SmcData::default();
        if smc_read(connection, &input, &mut output) {
            let measured = f32::from_ne_bytes([output.bytes[0], output.bytes[1], output.bytes[2], output.bytes[3]]);
            if measured.is_finite() && measured > 0.0 {
                watts = Some(f64::from(measured));
            }
        }
    }
    unsafe { IOServiceClose(connection) };
    watts
}

fn write_all(mut data: &[u8]) {
    while !data.is_empty() {
        let written = unsafe { write(1, data.as_ptr().cast(), data.len()) };
        if written <= 0 {
            return;
        }
        data = &data[written as usize..];
    }
}

fn main() {
    // Rust ignores SIGPIPE before main; the C helper kept the default disposition.
    let action = SigAction { handler: SIG_DFL, mask: 0, flags: 0 };
    unsafe { sigaction(SIGPIPE, &action, ptr::null_mut()) };
    std::process::exit(run());
}

fn run() -> i32 {
    let args: Vec<std::ffi::OsString> = std::env::args_os().collect();
    let processes_only = args.len() == 2 && args[1].as_bytes() == b"--processes-only";
    if args.len() != 1 && args.len() != 2 {
        return 64;
    }
    unsafe { alarm(2) }; // Also bound accidental direct invocation; Control imposes 1.8s.
    let mut out = Vec::with_capacity(256 * 1024);
    if processes_only {
        out.push(b'{');
        processes(&mut out);
        emit!(out, "\"processSample\":true}}\n");
        write_all(&out);
        return 0;
    }
    // argv strings never contain NUL, so this conversion cannot fail for a real argument.
    let volume_path = match args.into_iter().nth(1) {
        Some(path) => std::ffi::CString::new(path.into_vec()).ok(),
        None => Some(c"/".to_owned()),
    };
    let available_important = volume_path.as_deref().and_then(volume_available_important);
    out.push(b'{');
    match available_important {
        Some(bytes) => {
            emit!(out, "\"volumeCapacity\":{{\"availableImportantBytes\":{bytes}}},");
        }
        None => {
            emit!(out, "\"volumeCapacity\":null,");
        }
    }
    gpu(&mut out);
    accelerators(&mut out);
    network(&mut out);
    memory(&mut out);
    memory_pressure(&mut out);
    processes(&mut out);
    match system_power() {
        Some(total) => {
            emit!(out, "\"power\":{{\"totalWatts\":");
            emit_g9(&mut out, total);
            emit!(out, ",\"scope\":\"system\"}}");
        }
        None => {
            emit!(out, "\"power\":null");
        }
    }
    emit!(out, "}}\n");
    write_all(&out);
    0
}
