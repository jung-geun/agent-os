import AppKit
import Foundation
import Virtualization
import Darwin

// Linux guest runner for Virtualization.framework (UEFI boot of an arm64 Linux disk such as Fedora Cloud Base).
// Driven by scripts/linux-vm.ts. stdout is a JSON-lines protocol: {"event":"state"|"ip"|"diagnostic", …}.
// References:
//  VZEFIBootLoader      https://developer.apple.com/documentation/virtualization/vzefibootloader
//  VZEFIVariableStore   https://developer.apple.com/documentation/virtualization/vzefivariablestore
//  Running Linux in a VM (GUI Linux sample) https://developer.apple.com/documentation/virtualization/running-gui-linux-in-a-virtual-machine-on-a-mac
//  Shared directories   https://developer.apple.com/documentation/virtualization/vzvirtiofilesystemdeviceconfiguration
// No credentials ever pass through this process: SSH keys and cloud-init data live in the VM's private directory.

func emit(_ value: [String: Any]) {
    guard let data = try? JSONSerialization.data(withJSONObject: value, options: [.sortedKeys]),
          let text = String(data: data, encoding: .utf8) else { return }
    print(text); fflush(stdout)
}
func fail(_ message: String) -> Never { emit(["event":"state", "state":"error", "error":message]); exit(1) }
func problem(_ message: String) -> NSError { NSError(domain:"VZLinux", code:1, userInfo:[NSLocalizedDescriptionKey:message]) }

struct Options {
    var disk: URL?
    var efiVars: URL?
    var machineId: URL?
    var seed: URL?
    var consoleLog: URL?
    var lock: URL?
    var share: URL?
    var shareWritable = false
    var mac: String?
    var cpus = 2
    var memoryMiB: UInt64 = 2560
    var gui = false
    var stopTimeout: TimeInterval = 60
}

func parse(_ args: [String]) throws -> Options {
    var options = Options()
    var index = 0
    func value(_ name: String) throws -> String {
        index += 1
        guard index < args.count, !args[index].hasPrefix("--") else { throw problem("Missing value for \(name)") }
        return args[index]
    }
    func file(_ name: String) throws -> URL { URL(fileURLWithPath: try value(name)).standardizedFileURL }
    while index < args.count {
        let name = args[index]
        switch name {
        case "--disk": options.disk = try file(name)
        case "--efi-vars": options.efiVars = try file(name)
        case "--machine-id": options.machineId = try file(name)
        case "--seed": options.seed = try file(name)
        case "--console-log": options.consoleLog = try file(name)
        case "--lock": options.lock = try file(name)
        case "--share": options.share = try file(name)
        case "--share-writable": options.shareWritable = true
        case "--mac": options.mac = try value(name)
        case "--cpus":
            guard let count = Int(try value(name)), count >= 1 else { throw problem("--cpus must be a positive integer") }
            options.cpus = count
        case "--memory":
            guard let mib = UInt64(try value(name)), mib >= 512 else { throw problem("--memory is MiB, at least 512") }
            options.memoryMiB = mib
        case "--stop-timeout":
            guard let seconds = Double(try value(name)), seconds >= 1, seconds <= 3600 else { throw problem("--stop-timeout must be 1-3600 seconds") }
            options.stopTimeout = seconds
        case "--gui": options.gui = true
        default: throw problem("Unknown option \(name)")
        }
        index += 1
    }
    return options
}

func normalizedMAC(_ input: String) -> String? {
    let parts = input.lowercased().split(separator:":", omittingEmptySubsequences:false)
    guard parts.count == 6 else { return nil }
    var bytes: [String] = []
    for part in parts {
        guard !part.isEmpty, part.count <= 2, let value = UInt8(part, radix:16) else { return nil }
        bytes.append(String(format:"%02x", value))
    }
    return bytes.joined(separator:":")
}

// /var/db/dhcpd_leases (bootpd, used by VZNATNetworkDeviceAttachment) writes hw_address=1,52:54:0:a:b:c — leading zeros dropped.
func leaseIP(_ mac: String) -> String? {
    guard let wanted = normalizedMAC(mac), let leases = try? String(contentsOfFile:"/var/db/dhcpd_leases", encoding:.utf8) else { return nil }
    var best: (UInt64, String)?
    for block in leases.components(separatedBy:"{") {
        var address: String?, ip: String?, lease: UInt64 = 0
        for line in block.components(separatedBy:.newlines) {
            let pair = line.trimmingCharacters(in:.whitespaces).split(separator:"=", maxSplits:1).map(String.init)
            guard pair.count == 2 else { continue }
            if pair[0] == "hw_address" { address = normalizedMAC(pair[1].components(separatedBy:",").last ?? "") }
            if pair[0] == "ip_address" { ip = pair[1] }
            if pair[0] == "lease" { lease = UInt64(pair[1].replacingOccurrences(of:"0x", with:""), radix:16) ?? 0 }
        }
        if address == wanted, let ip, ip.split(separator:".").count == 4, best == nil || lease >= best!.0 { best = (lease, ip) }
    }
    return best?.1
}

func configuration(_ options: Options) throws -> VZVirtualMachineConfiguration {
    guard let disk = options.disk, let efiVars = options.efiVars, let machineIdURL = options.machineId else {
        throw problem("run needs --disk, --efi-vars and --machine-id")
    }
    let fm = FileManager.default
    let config = VZVirtualMachineConfiguration()

    let boot = VZEFIBootLoader()
    if fm.fileExists(atPath:efiVars.path) {
        boot.variableStore = VZEFIVariableStore(url:efiVars)
    } else {
        boot.variableStore = try VZEFIVariableStore(creatingVariableStoreAt:efiVars, options:[])
        chmod(efiVars.path, 0o600)
    }
    config.bootLoader = boot

    // A stable machine identifier keeps the guest's EFI boot entries and /etc/machine-id expectations across boots.
    let platform = VZGenericPlatformConfiguration()
    if let data = try? Data(contentsOf:machineIdURL), let identifier = VZGenericMachineIdentifier(dataRepresentation:data) {
        platform.machineIdentifier = identifier
    } else {
        let identifier = VZGenericMachineIdentifier()
        try identifier.dataRepresentation.write(to:machineIdURL, options:.withoutOverwriting)
        chmod(machineIdURL.path, 0o600)
        platform.machineIdentifier = identifier
    }
    config.platform = platform

    let maxCPU = VZVirtualMachineConfiguration.maximumAllowedCPUCount, minCPU = VZVirtualMachineConfiguration.minimumAllowedCPUCount
    config.cpuCount = min(max(options.cpus, minCPU), maxCPU)
    let memory = options.memoryMiB * 1024 * 1024
    guard memory >= VZVirtualMachineConfiguration.minimumAllowedMemorySize, memory <= VZVirtualMachineConfiguration.maximumAllowedMemorySize else {
        throw problem("Memory \(options.memoryMiB) MiB is outside the host's allowed range")
    }
    config.memorySize = memory

    var storage: [VZStorageDeviceConfiguration] = []
    // .cached + .fsync as Lima does: the default .automatic caching corrupted the btrfs root of a Fedora guest on first boot
    // here (kernel "list_add corruption", unreadable inodes), matching https://github.com/lima-vm/lima/issues/1957 and the
    // fix in https://github.com/lima-vm/lima/pull/2026 (see also https://github.com/utmapp/UTM/issues/4840).
    let root = try VZDiskImageStorageDeviceAttachment(url:disk, readOnly:false, cachingMode:.cached, synchronizationMode:.fsync)
    storage.append(VZVirtioBlockDeviceConfiguration(attachment:root))
    if let seed = options.seed {
        // cloud-init NoCloud: an ISO9660 volume labelled "cidata" on a second, read-only disk.
        let attachment = try VZDiskImageStorageDeviceAttachment(url:seed, readOnly:true)
        storage.append(VZVirtioBlockDeviceConfiguration(attachment:attachment))
    }
    config.storageDevices = storage

    let network = VZVirtioNetworkDeviceConfiguration()
    if let text = options.mac {
        guard let mac = VZMACAddress(string:text) else { throw problem("Invalid --mac \(text)") }
        network.macAddress = mac
    }
    network.attachment = VZNATNetworkDeviceAttachment()
    config.networkDevices = [network]

    if let log = options.consoleLog {
        if !fm.fileExists(atPath:log.path) { _ = fm.createFile(atPath:log.path, contents:nil, attributes:[.posixPermissions:0o600]) }
        let serial = VZVirtioConsoleDeviceSerialPortConfiguration()
        serial.attachment = try VZFileSerialPortAttachment(url:log, append:true)
        config.serialPorts = [serial]
    }

    if let share = options.share {
        var isDirectory: ObjCBool = false
        guard fm.fileExists(atPath:share.path, isDirectory:&isDirectory), isDirectory.boolValue else { throw problem("--share must be an existing directory") }
        try VZVirtioFileSystemDeviceConfiguration.validateTag("agentos-src")
        let device = VZVirtioFileSystemDeviceConfiguration(tag:"agentos-src")
        device.share = VZSingleDirectoryShare(directory:VZSharedDirectory(url:share, readOnly:!options.shareWritable))
        config.directorySharingDevices = [device]
    }

    config.entropyDevices = [VZVirtioEntropyDeviceConfiguration()]
    config.memoryBalloonDevices = [VZVirtioTraditionalMemoryBalloonDeviceConfiguration()]

    if options.gui {
        let graphics = VZVirtioGraphicsDeviceConfiguration()
        graphics.scanouts = [VZVirtioGraphicsScanoutConfiguration(widthInPixels:1280, heightInPixels:800)]
        config.graphicsDevices = [graphics]
        config.keyboards = [VZUSBKeyboardConfiguration()]
        config.pointingDevices = [VZUSBScreenCoordinatePointingDeviceConfiguration()]
    }
    try config.validate()
    return config
}

final class Runner: NSObject, VZVirtualMachineDelegate, NSWindowDelegate {
    var vm: VZVirtualMachine?
    var window: NSWindow?
    var options = Options()
    var stopping = false
    var lastIP: String?
    var lockFD: Int32 = -1
    var timers: [Timer] = []
    var signals: [DispatchSourceSignal] = []

    func lock(_ url: URL) throws {
        lockFD = Darwin.open(url.path, O_RDWR | O_CREAT | O_NOFOLLOW, 0o600)
        guard lockFD >= 0, flock(lockFD, LOCK_EX | LOCK_NB) == 0 else { throw problem("VM is already running (lock held)") }
        let pid = "\(getpid())\n"
        ftruncate(lockFD, 0); _ = pid.withCString { Darwin.write(lockFD, $0, strlen($0)) }
    }
    func finish() -> Never { emit(["event":"state","state":"stopped"]); exit(0) }
    func guestDidStop(_ virtualMachine: VZVirtualMachine) { finish() }
    func virtualMachine(_ virtualMachine: VZVirtualMachine, didStopWithError error: Error) { fail("Guest stopped with Virtualization error: \(error.localizedDescription)") }
    func virtualMachine(_ virtualMachine: VZVirtualMachine, networkDevice: VZNetworkDevice, attachmentWasDisconnectedWithError error: Error) {
        emit(["event":"diagnostic","message":"Network attachment disconnected: \(error.localizedDescription)"])
    }
    func windowShouldClose(_ sender: NSWindow) -> Bool { stop(); return false }

    // Graceful: ask the guest to power off (ACPI-like power button; systemd-logind powers off), then force after the timeout.
    func stop() {
        guard !stopping, let machine = vm else { return }
        stopping = true
        emit(["event":"state","state":"stopping","timeoutSeconds":options.stopTimeout])
        if machine.state == .stopped || machine.state == .error { finish() }
        if machine.canRequestStop {
            do { try machine.requestStop() } catch { emit(["event":"diagnostic","message":"Guest stop request failed: \(error.localizedDescription)"]) }
        } else {
            emit(["event":"diagnostic","message":"Guest cannot accept a stop request in state \(machine.state.rawValue); forcing"])
        }
        let delay = machine.canRequestStop ? options.stopTimeout : 0.1
        timers.append(Timer.scheduledTimer(withTimeInterval:delay, repeats:false) { [weak self] _ in
            guard let self, let machine = self.vm else { return }
            emit(["event":"diagnostic","message":"Guest did not power off in time; forcing stop"])
            machine.stop { error in
                if let error { fail("Forced stop failed: \(error.localizedDescription)") }
                emit(["event":"state","state":"stopped","forced":true]); exit(0)
            }
        })
    }

    func gui(_ machine: VZVirtualMachine) {
        let app = NSApplication.shared
        app.setActivationPolicy(.regular)
        let view = VZVirtualMachineView(frame:NSRect(x:0, y:0, width:1280, height:800))
        view.virtualMachine = machine
        view.capturesSystemKeys = true
        if #available(macOS 14.0, *) { view.automaticallyReconfiguresDisplay = true }
        let win = NSWindow(contentRect:NSRect(x:0, y:0, width:1280, height:800), styleMask:[.titled,.closable,.resizable,.miniaturizable], backing:.buffered, defer:false)
        win.title = "AgentOS · Linux VM"
        win.contentView = view
        win.delegate = self
        win.isReleasedWhenClosed = false
        win.center(); win.makeKeyAndOrderFront(nil)
        app.activate(ignoringOtherApps:true)
        window = win
    }

    func run(_ options: Options) throws {
        self.options = options
        if let lockURL = options.lock { try lock(lockURL) }
        let config = try configuration(options)
        let machine = VZVirtualMachine(configuration:config)
        vm = machine; machine.delegate = self
        if options.gui { gui(machine) }
        signal(SIGTERM, SIG_IGN); signal(SIGINT, SIG_IGN); signal(SIGHUP, SIG_IGN)
        for value in [SIGTERM, SIGINT] {
            let source = DispatchSource.makeSignalSource(signal:value, queue:.main)
            source.setEventHandler { [weak self] in self?.stop() }
            source.resume(); signals.append(source)
        }
        emit(["event":"state","state":"starting","pid":Int(getpid()),"cpus":config.cpuCount,"memoryMiB":config.memorySize / 1024 / 1024,"gui":options.gui,"share":options.share?.path ?? NSNull()])
        machine.start { result in
            switch result {
            case .success: emit(["event":"state","state":"running"])
            case .failure(let error): fail("VM start failed: \(error.localizedDescription)")
            }
        }
        if let mac = options.mac {
            timers.append(Timer.scheduledTimer(withTimeInterval:2, repeats:true) { [weak self] _ in
                guard let self, let ip = leaseIP(mac), ip != self.lastIP else { return }
                self.lastIP = ip
                emit(["event":"ip","ipAddress":ip])
            })
        }
    }
}

let runner = Runner()
let args = Array(CommandLine.arguments.dropFirst())
guard let command = args.first else { fail("Expected capabilities, lease-ip <mac> or run --disk … --efi-vars … --machine-id …") }
var showGUI = false
do {
    switch command {
    case "capabilities", "status":
        emit(["supported":VZVirtualMachine.isSupported, "efi":true, "virtiofs":true, "minCPUCount":VZVirtualMachineConfiguration.minimumAllowedCPUCount,
              "maxCPUCount":VZVirtualMachineConfiguration.maximumAllowedCPUCount, "minMemoryBytes":VZVirtualMachineConfiguration.minimumAllowedMemorySize,
              "maxMemoryBytes":VZVirtualMachineConfiguration.maximumAllowedMemorySize])
        exit(0)
    case "lease-ip":
        guard args.count == 2 else { fail("lease-ip <mac>") }
        emit(["ipAddress":leaseIP(args[1]) ?? NSNull()]); exit(0)
    case "validate":
        // Builds and validates the configuration without starting the VM (no lock taken, may create efi-vars/machine-id).
        _ = try configuration(try parse(Array(args.dropFirst())))
        emit(["valid":true]); exit(0)
    case "run":
        let options = try parse(Array(args.dropFirst()))
        showGUI = options.gui
        try runner.run(options)
    default: fail("Unknown runner command \(command)")
    }
    if showGUI { NSApplication.shared.run() } else { RunLoop.main.run() }
} catch { fail(error.localizedDescription) }
