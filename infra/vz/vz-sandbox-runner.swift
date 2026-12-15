import AppKit
import Foundation
import Virtualization
import Darwin

// All Virtualization operations run on the main queue. stdout is a JSON-lines protocol;
// one-time provisioning credentials arrive only over an inherited pipe and are never stored or emitted.
func emit(_ value: [String: Any]) {
    guard let data = try? JSONSerialization.data(withJSONObject: value, options: [.sortedKeys]),
          let text = String(data: data, encoding: .utf8) else { return }
    print(text); fflush(stdout)
}
func fail(_ message: String) -> Never { emit(["event":"state", "state":"error", "error":message]); exit(1) }
struct Configuration: Codable {
    let memoryBytes: UInt64
    let cpuCount: Int
    let macAddress: String
}
struct Credentials: Decodable { let username: String; let password: String; let setupId: String; let attestationDirectory: String }
let fm = FileManager.default
func child(_ root: URL, _ name: String) -> URL { root.appendingPathComponent(name) }
func realDirectory(_ path: String) throws -> URL {
    let url = URL(fileURLWithPath: path).standardizedFileURL
    let resolved = url.resolvingSymlinksInPath()
    guard url.path == resolved.path else { throw NSError(domain:"VZSandbox", code:1, userInfo:[NSLocalizedDescriptionKey:"VM directory must be canonical and contain no symlinks"]) }
    return url
}
func createDirectory(_ root: URL) throws {
    guard !fm.fileExists(atPath:root.path) else { throw NSError(domain:"VZSandbox", code:2, userInfo:[NSLocalizedDescriptionKey:"Destination already exists"]) }
    try fm.createDirectory(at:root, withIntermediateDirectories:false, attributes:[.posixPermissions:0o700])
}
func save(_ data: Data, _ url: URL) throws {
    try data.write(to:url, options:.withoutOverwriting)
    try fm.setAttributes([.posixPermissions:0o600], ofItemAtPath:url.path)
}
func loadConfiguration(_ root: URL) throws -> VZVirtualMachineConfiguration {
    let saved = try JSONDecoder().decode(Configuration.self, from:Data(contentsOf:child(root,"config.json")))
    guard let hardware = VZMacHardwareModel(dataRepresentation:try Data(contentsOf:child(root,"hardwareModel.bin"))), hardware.isSupported,
          let machine = VZMacMachineIdentifier(dataRepresentation:try Data(contentsOf:child(root,"machineId.bin"))),
          let mac = VZMACAddress(string:saved.macAddress) else {
        throw NSError(domain:"VZSandbox", code:3, userInfo:[NSLocalizedDescriptionKey:"Unsupported hardware model or invalid instance identity"])
    }
    let config = VZVirtualMachineConfiguration()
    config.bootLoader = VZMacOSBootLoader()
    config.cpuCount = saved.cpuCount
    config.memorySize = saved.memoryBytes
    let platform = VZMacPlatformConfiguration()
    platform.hardwareModel = hardware
    platform.machineIdentifier = machine
    platform.auxiliaryStorage = VZMacAuxiliaryStorage(contentsOf:child(root,"aux.bin"))
    config.platform = platform
    let disk = try VZDiskImageStorageDeviceAttachment(url:child(root,"disk.img"), readOnly:false)
    config.storageDevices = [VZVirtioBlockDeviceConfiguration(attachment:disk)]
    let network = VZVirtioNetworkDeviceConfiguration()
    network.macAddress = mac
    network.attachment = VZNATNetworkDeviceAttachment()
    config.networkDevices = [network]
    let graphics = VZMacGraphicsDeviceConfiguration()
    graphics.displays = [VZMacGraphicsDisplayConfiguration(widthInPixels:1280, heightInPixels:800, pixelsPerInch:80)]
    config.graphicsDevices = [graphics]
    config.keyboards = [VZUSBKeyboardConfiguration()]
    config.pointingDevices = [VZUSBScreenCoordinatePointingDeviceConfiguration()]
    // Ordinary VM configurations have no host filesystem, clipboard, microphone, USB passthrough or socket device.
    try config.validate()
    return config
}
func normalizedMAC(_ input: String) -> String? {
    let parts = input.lowercased().split(separator:":")
    guard parts.count == 6 else { return nil }
    var bytes: [String] = []
    for part in parts { guard let value = UInt8(part, radix:16) else { return nil }; bytes.append(String(format:"%02x", value)) }
    return bytes.joined(separator:":")
}
func leaseIP(_ mac: String) -> String? {
    guard let wanted = normalizedMAC(mac), let leases = try? String(contentsOfFile:"/var/db/dhcpd_leases", encoding:.utf8) else { return nil }
    for block in leases.components(separatedBy:"{").reversed() {
        var address: String?, ip: String?
        for line in block.components(separatedBy:.newlines) {
            let pair = line.trimmingCharacters(in:.whitespaces).split(separator:"=", maxSplits:1).map(String.init)
            guard pair.count == 2 else { continue }
            if pair[0] == "hw_address" { address = normalizedMAC(pair[1].components(separatedBy:",").last ?? "") }
            if pair[0] == "ip_address" { ip = pair[1] }
        }
        if address == wanted, let ip, ip.split(separator:".").count == 4 { return ip }
    }
    return nil
}
final class Runner: NSObject, VZVirtualMachineDelegate, NSWindowDelegate {
    private static let guestKeys: [String:(UInt16,String,NSEvent.ModifierFlags)] = [
        "enter":(36,"\r",[]),"tab":(48,"\t",[]),"escape":(53,"\u{1b}",[]),"backspace":(51,"\u{8}",[]),
        "cmd+a":(0,"a",.command),"cmd+c":(8,"c",.command),"cmd+v":(9,"v",.command),"cmd+o":(31,"o",.command),
        "cmd+shift+u":(32,"u",NSEvent.ModifierFlags.command.union(.shift)),
        "arrowleft":(123,"\u{f702}",[]),"arrowright":(124,"\u{f703}",[]),"arrowup":(126,"\u{f700}",[]),"arrowdown":(125,"\u{f701}",[]),
        "delete":(117,"\u{f728}",[]),"home":(115,"\u{f729}",[]),"end":(119,"\u{f72b}",[]),"pageup":(116,"\u{f72c}",[]),"pagedown":(121,"\u{f72d}",[]),
        "cmd+space":(49," ",.command),"cmd+l":(37,"l",.command),"cmd+w":(13,"w",.command),"cmd+q":(12,"q",.command),"cmd+tab":(48,"\t",.command),
        "ctrl+c":(8,"c",.control),"shift+tab":(48,"\t",.shift)
    ]
    // US ANSI virtual key codes for printable ASCII owner console text (shift flag second).
    private static let textKeys: [Character:(UInt16,Bool)] = {
        var keys: [Character:(UInt16,Bool)] = [:]
        let plain: [(String,UInt16)] = [("a",0),("s",1),("d",2),("f",3),("h",4),("g",5),("z",6),("x",7),("c",8),("v",9),("b",11),("q",12),("w",13),("e",14),("r",15),("y",16),("t",17),("1",18),("2",19),("3",20),("4",21),("6",22),("5",23),("=",24),("9",25),("7",26),("-",27),("8",28),("0",29),("]",30),("o",31),("u",32),("[",33),("i",34),("p",35),("l",37),("j",38),("'",39),("k",40),(";",41),("\\",42),(",",43),("/",44),("n",45),("m",46),(".",47),(" ",49),("`",50)]
        for (text,code) in plain { keys[Character(text)] = (code,false) }
        let shifted: [(String,UInt16)] = [("!",18),("@",19),("#",20),("$",21),("^",22),("%",23),("+",24),("(",25),("&",26),("_",27),("*",28),(")",29),("}",30),("{",33),("\"",39),(":",41),("|",42),("<",43),("?",44),(">",47),("~",50)]
        for (text,code) in shifted { keys[Character(text)] = (code,true) }
        for (text,code) in plain where text.count == 1 && text >= "a" && text <= "z" { keys[Character(text.uppercased())] = (code,true) }
        return keys
    }()
    var vm: VZVirtualMachine?
    var installer: VZMacOSInstaller?
    var window: NSWindow?
    var view: VZVirtualMachineView?
    var timer: Timer?
    var stopTimer: Timer?
    var lockFD: Int32 = -1
    var stopping = false
    var lastIP: String?
    var source: DispatchSourceRead?
    var input = Data()
    func lock(_ root: URL) throws {
        lockFD = Darwin.open(child(root,"runner.lock").path, O_RDWR | O_CREAT | O_NOFOLLOW, 0o600)
        guard lockFD >= 0, flock(lockFD, LOCK_EX | LOCK_NB) == 0 else {
            throw NSError(domain:"VZSandbox", code:4, userInfo:[NSLocalizedDescriptionKey:"Instance is already in use"])
        }
    }
    func gui(_ machine: VZVirtualMachine) {
        let app = NSApplication.shared
        app.setActivationPolicy(.regular)
        let surface = VZVirtualMachineView(frame:NSRect(x:0,y:0,width:1280,height:800))
        surface.virtualMachine = machine
        surface.capturesSystemKeys = true
        let win = NSWindow(contentRect:NSRect(x:0,y:0,width:1024,height:640), styleMask:[.titled,.closable,.resizable,.miniaturizable], backing:.buffered, defer:false)
        win.title = "AgentOS · isolated macOS VM"
        win.contentView = surface
        win.delegate = self
        win.isReleasedWhenClosed = false
        win.center(); win.makeKeyAndOrderFront(nil)
        app.activate(ignoringOtherApps:true)
        window = win; view = surface
    }
    func windowShouldClose(_ sender: NSWindow) -> Bool { stop(); return false }
    func stop() {
        guard !stopping, let machine = vm else { return }
        stopping = true
        emit(["event":"state","state":"stopping"])
        if let installer {
            // Apple documents VM.stop during restore as undefined. Cancel the
            // NSProgress and let the install completion handler join instead.
            installer.progress.cancel()
            return
        }
        if machine.state == .stopped { finish() }
        do { try machine.requestStop() } catch { emit(["event":"diagnostic","message":"Guest shutdown request unavailable; waiting for bounded stop"]) }
        stopTimer = Timer.scheduledTimer(withTimeInterval:30, repeats:false) { [weak self] _ in
            guard let self, let machine = self.vm else { return }
            machine.stop { error in
                if error != nil { fail("Virtual machine stop could not be confirmed") }
                self.finish()
            }
        }
    }
    func finish() -> Never { emit(["event":"state","state":"stopped"]); exit(0) }
    func guestDidStop(_ virtualMachine: VZVirtualMachine) { finish() }
    func capture(_ requestId: String) {
        guard let surface = view, vm?.state == .running,
              let bitmap = surface.bitmapImageRepForCachingDisplay(in:surface.bounds) else {
            emit(["event":"error","requestId":requestId,"message":"VM display is unavailable"]); return
        }
        surface.cacheDisplay(in:surface.bounds,to:bitmap)
        guard let png = bitmap.representation(using:.png,properties:[:]) else {
            emit(["event":"error","requestId":requestId,"message":"VM display encoding failed"]); return
        }
        emit(["event":"screenshot","requestId":requestId,"png":png.base64EncodedString(),"width":bitmap.pixelsWide,"height":bitmap.pixelsHigh])
    }
    func inputEvent(_ object: [String:Any], requestId: String) {
        guard let surface = view, let win = window, vm?.state == .running, !stopping else {
            emit(["event":"error","requestId":requestId,"message":"VM input is unavailable"]); return
        }
        let kind = object["kind"] as? String
        if (kind == "click" || kind == "move" || kind == "drag"), let x = object["x"] as? Double, let y = object["y"] as? Double,
           x.isFinite, y.isFinite, x >= 0, y >= 0, x < 1280, y < 800 {
            let point = surface.convert(NSPoint(x:x/1280*surface.bounds.width,y:(800-y)/800*surface.bounds.height),to:nil)
            if kind == "move" {
                guard let event = NSEvent.mouseEvent(with:.mouseMoved,location:point,modifierFlags:[],timestamp:ProcessInfo.processInfo.systemUptime,windowNumber:win.windowNumber,context:nil,eventNumber:0,clickCount:0,pressure:0) else { return }
                surface.mouseMoved(with:event)
            } else if kind == "drag" {
                guard let start = object["start"] as? [String:Any], let sx = start["x"] as? Double, let sy = start["y"] as? Double,
                      sx.isFinite, sy.isFinite, sx >= 0, sy >= 0, sx < 1280, sy < 800 else { emit(["event":"error","requestId":requestId,"message":"Invalid drag origin"]); return }
                let origin = surface.convert(NSPoint(x:sx/1280*surface.bounds.width,y:(800-sy)/800*surface.bounds.height),to:nil)
                guard let down = NSEvent.mouseEvent(with:.leftMouseDown,location:origin,modifierFlags:[],timestamp:ProcessInfo.processInfo.systemUptime,windowNumber:win.windowNumber,context:nil,eventNumber:0,clickCount:1,pressure:1) else { return }
                surface.mouseDown(with:down)
                for step in 1...12 {
                    let fraction = Double(step)/12
                    let location = NSPoint(x:origin.x+(point.x-origin.x)*fraction,y:origin.y+(point.y-origin.y)*fraction)
                    if let event = NSEvent.mouseEvent(with:.leftMouseDragged,location:location,modifierFlags:[],timestamp:ProcessInfo.processInfo.systemUptime,windowNumber:win.windowNumber,context:nil,eventNumber:step,clickCount:1,pressure:1) { surface.mouseDragged(with:event) }
                }
                guard let up = NSEvent.mouseEvent(with:.leftMouseUp,location:point,modifierFlags:[],timestamp:ProcessInfo.processInfo.systemUptime,windowNumber:win.windowNumber,context:nil,eventNumber:13,clickCount:1,pressure:0) else { return }
                surface.mouseUp(with:up)
            } else {
                let button = object["button"] as? String ?? "left", clicks = object["clicks"] as? Int ?? 1
                guard ["left","right"].contains(button), [1,2].contains(clicks) else { emit(["event":"error","requestId":requestId,"message":"Invalid guest click"]); return }
                let right = button == "right"
                for count in 1...clicks {
                    let types: [NSEvent.EventType] = right ? [.rightMouseDown,.rightMouseUp] : [.leftMouseDown,.leftMouseUp]
                    for type in types {
                        guard let event = NSEvent.mouseEvent(with:type,location:point,modifierFlags:[],timestamp:ProcessInfo.processInfo.systemUptime,windowNumber:win.windowNumber,context:nil,eventNumber:0,clickCount:count,pressure:1) else { return }
                        if type == .rightMouseDown { surface.rightMouseDown(with:event) }
                        else if type == .rightMouseUp { surface.rightMouseUp(with:event) }
                        else if type == .leftMouseDown { surface.mouseDown(with:event) }
                        else { surface.mouseUp(with:event) }
                    }
                }
            }
        } else if kind == "text", let text = object["text"] as? String, !text.isEmpty, text.count <= 256 {
            var strokes: [(UInt16,Bool,String)] = []
            for character in text {
                if character == "\n" { strokes.append((36,false,"\r")); continue }
                guard let (code,shift) = Self.textKeys[character] else { emit(["event":"error","requestId":requestId,"message":"Unsupported console text"]); return }
                strokes.append((code,shift,String(character)))
            }
            for (code,shift,characters) in strokes {
                let flags: NSEvent.ModifierFlags = shift ? .shift : []
                // Build both key events before pressing Shift so a failure can never leave it held.
                guard let down = NSEvent.keyEvent(with:.keyDown,location:.zero,modifierFlags:flags,timestamp:ProcessInfo.processInfo.systemUptime,windowNumber:win.windowNumber,context:nil,characters:characters,charactersIgnoringModifiers:characters.lowercased(),isARepeat:false,keyCode:code),
                      let up = NSEvent.keyEvent(with:.keyUp,location:.zero,modifierFlags:flags,timestamp:ProcessInfo.processInfo.systemUptime,windowNumber:win.windowNumber,context:nil,characters:characters,charactersIgnoringModifiers:characters.lowercased(),isARepeat:false,keyCode:code) else {
                    emit(["event":"error","requestId":requestId,"message":"Console text event could not be created"]); return
                }
                if shift, let event = NSEvent.keyEvent(with:.keyDown,location:.zero,modifierFlags:.shift,timestamp:ProcessInfo.processInfo.systemUptime,windowNumber:win.windowNumber,context:nil,characters:"",charactersIgnoringModifiers:"",isARepeat:false,keyCode:56) { surface.keyDown(with:event) }
                surface.keyDown(with:down); surface.keyUp(with:up)
                if shift, let event = NSEvent.keyEvent(with:.keyUp,location:.zero,modifierFlags:[],timestamp:ProcessInfo.processInfo.systemUptime,windowNumber:win.windowNumber,context:nil,characters:"",charactersIgnoringModifiers:"",isARepeat:false,keyCode:56) { surface.keyUp(with:event) }
            }
        } else if kind == "key", let key = object["key"] as? String {
            guard let (code,text,flags) = Self.guestKeys[key] else { emit(["event":"error","requestId":requestId,"message":"Unsupported guest key"]); return }
            var modifierCodes: [UInt16] = []
            if flags.contains(.command) { modifierCodes.append(55) }
            if flags.contains(.shift) { modifierCodes.append(56) }
            if flags.contains(.control) { modifierCodes.append(59) }
            for code in modifierCodes {
                guard let event = NSEvent.keyEvent(with:.keyDown,location:.zero,modifierFlags:flags,timestamp:ProcessInfo.processInfo.systemUptime,windowNumber:win.windowNumber,context:nil,characters:"",charactersIgnoringModifiers:"",isARepeat:false,keyCode:code) else {
                    emit(["event":"error","requestId":requestId,"message":"Console modifier key-down event could not be created"]); return
                }
                surface.keyDown(with:event)
            }
            for type in [NSEvent.EventType.keyDown,.keyUp] {
                guard let event = NSEvent.keyEvent(with:type,location:.zero,modifierFlags:flags,timestamp:ProcessInfo.processInfo.systemUptime,windowNumber:win.windowNumber,context:nil,characters:text,charactersIgnoringModifiers:text,isARepeat:false,keyCode:code) else { return }
                if type == .keyDown { surface.keyDown(with:event) } else { surface.keyUp(with:event) }
            }
            for code in modifierCodes.reversed() {
                guard let event = NSEvent.keyEvent(with:.keyUp,location:.zero,modifierFlags:[],timestamp:ProcessInfo.processInfo.systemUptime,windowNumber:win.windowNumber,context:nil,characters:"",charactersIgnoringModifiers:"",isARepeat:false,keyCode:code) else {
                    emit(["event":"error","requestId":requestId,"message":"Console modifier key-up event could not be created"]); return
                }
                surface.keyUp(with:event)
            }
        } else if kind == "scroll", let deltaY = object["deltaY"] as? Double, deltaY.isFinite, abs(deltaY) <= 1000,
                  let cg = CGEvent(scrollWheelEvent2Source:nil,units:.pixel,wheelCount:1,wheel1:Int32(deltaY.rounded()),wheel2:0,wheel3:0),
                  let event = NSEvent(cgEvent:cg) { surface.scrollWheel(with:event) }
        else { emit(["event":"error","requestId":requestId,"message":"Invalid guest input"]); return }
        emit(["event":"input","requestId":requestId,"delivered":true])
    }
    func virtualMachine(_ virtualMachine: VZVirtualMachine, didStopWithError error: Error) { fail("Guest stopped with Virtualization error: \(error.localizedDescription)") }
    func commands() {
        let read = DispatchSource.makeReadSource(fileDescriptor:STDIN_FILENO, queue:.main)
        read.setEventHandler { [weak self] in
            guard let self else { return }
            var buffer = [UInt8](repeating:0,count:4096)
            let count = Darwin.read(STDIN_FILENO, &buffer, buffer.count)
            if count <= 0 { read.cancel(); self.stop(); return }
            self.input.append(contentsOf:buffer.prefix(count))
            if self.input.count > 65536 { fail("Control frame too large") }
            while let index = self.input.firstIndex(of:10) {
                let line = self.input.prefix(upTo:index)
                self.input.removeSubrange(...index)
                guard let object = try? JSONSerialization.jsonObject(with:line) as? [String:Any] else { continue }
                if object["action"] as? String == "stop" { self.stop() }
                if object["action"] as? String == "screenshot", let id = object["requestId"] as? String { self.capture(id) }
                if object["action"] as? String == "input", let id = object["requestId"] as? String { self.inputEvent(object,requestId:id) }
            }
        }
        read.resume(); source = read
        signal(SIGTERM, SIG_IGN); signal(SIGINT, SIG_IGN)
        for value in [SIGTERM,SIGINT] {
            let source = DispatchSource.makeSignalSource(signal:value, queue:.main)
            source.setEventHandler { [weak self] in self?.stop() }; source.resume(); signals.append(source)
        }
    }
    var signals: [DispatchSourceSignal] = []
    func run(_ root: URL, gui showGUI: Bool, provisionFD: Int32?) throws {
        try lock(root)
        let configuration = try loadConfiguration(root)
        let options = VZMacOSVirtualMachineStartOptions()
        if let descriptor = provisionFD {
            // Guest provisioning is new in the macOS 27 SDK (Swift 6.4, Xcode 27). Built with an older SDK (GitHub's macos-15 runners), the
            // runner keeps everything else and refuses only this step, saying why.
            #if compiler(>=6.4)
            if #available(macOS 27.0, *) {
                var info = stat()
                // Node/libuv stdio "pipe" entries are Unix socketpairs on macOS; regular files and ttys stay rejected.
                guard descriptor > STDERR_FILENO, fstat(descriptor, &info) == 0, (info.st_mode & S_IFMT) == S_IFSOCK || (info.st_mode & S_IFMT) == S_IFIFO else { throw NSError(domain:"VZSandbox",code:5,userInfo:[NSLocalizedDescriptionKey:"Provisioning credentials must arrive over an inherited pipe"]) }
                let data = FileHandle(fileDescriptor:descriptor, closeOnDealloc:true).readDataToEndOfFile()
                guard data.count <= 4096 else { throw NSError(domain:"VZSandbox",code:5,userInfo:[NSLocalizedDescriptionKey:"Provisioning credentials exceed their bound"]) }
                let credentials = try JSONDecoder().decode(Credentials.self, from:data)
                let attestation = try realDirectory(credentials.attestationDirectory)
                guard let setupId = UUID(uuidString:credentials.setupId) else { throw NSError(domain:"VZSandbox",code:7,userInfo:[NSLocalizedDescriptionKey:"Invalid setup identity for host-key attestation"]) }
                let expectedAttestation = root.deletingLastPathComponent().deletingLastPathComponent()
                    .appendingPathComponent("base-setup",isDirectory:true)
                    .appendingPathComponent(setupId.uuidString.lowercased(),isDirectory:true)
                    .appendingPathComponent("attestation",isDirectory:true)
                    .standardizedFileURL
                guard attestation.path == expectedAttestation.path,
                      try fm.contentsOfDirectory(atPath:attestation.path).isEmpty else {
                    throw NSError(domain:"VZSandbox",code:7,userInfo:[NSLocalizedDescriptionKey:"Only the empty setup-owned attestation directory may be shared"])
                }
                var attestationInfo = stat()
                guard lstat(attestation.path, &attestationInfo) == 0,
                      (attestationInfo.st_mode & S_IFMT) == S_IFDIR,
                      attestationInfo.st_uid == getuid(),
                      (attestationInfo.st_mode & 0o077) == 0 else {
                    throw NSError(domain:"VZSandbox",code:7,userInfo:[NSLocalizedDescriptionKey:"Host-key attestation directory must be private, owner-owned and canonical"])
                }
                let sharedDirectory = VZSharedDirectory(url:attestation,readOnly:false)
                let share = VZSingleDirectoryShare(directory:sharedDirectory)
                let fileSystem = VZVirtioFileSystemDeviceConfiguration(tag:VZVirtioFileSystemDeviceConfiguration.macOSGuestAutomountTag)
                fileSystem.share = share
                configuration.directorySharingDevices = [fileSystem]
                let setup = VZMacGuestProvisioningOptions()
                setup.fullName = "AgentOS Sandbox"
                setup.username = credentials.username
                setup.password = credentials.password
                setup.logsInAutomatically = true
                setup.enablesRemoteLogin = true
                try options.setGuestProvisioning(setup)
                try configuration.validate()
            } else { throw NSError(domain:"VZSandbox",code:6,userInfo:[NSLocalizedDescriptionKey:"Automated provisioning requires macOS 27+"]) }
            #else
            throw NSError(domain:"VZSandbox",code:6,userInfo:[NSLocalizedDescriptionKey:"Automated provisioning needs a vz-sandbox-runner built with the macOS 27 SDK (Xcode 27); this one was built with an older SDK"])
            #endif
        }
        let machine = VZVirtualMachine(configuration:configuration)
        vm = machine; machine.delegate = self
        if showGUI { gui(machine) }
        commands()
        emit(["event":"state","state":"starting"])
        machine.start(options:options) { error in
            if let error { fail("VM start failed: \(error.localizedDescription)") }
            emit(["event":"state","state":"running"])
        }
        let saved = try JSONDecoder().decode(Configuration.self, from:Data(contentsOf:child(root,"config.json")))
        timer = Timer.scheduledTimer(withTimeInterval:2,repeats:true) { [weak self] _ in
            guard let self, let ip = leaseIP(saved.macAddress), ip != self.lastIP else { return }
            self.lastIP = ip
            emit(["event":"ip","ipAddress":ip])
        }
    }
    func install(_ ipsw: URL, into root: URL) {
        VZMacOSRestoreImage.load(from:ipsw) { result in
            DispatchQueue.main.async {
            do {
                let image = try result.get()
                guard let requirements = image.mostFeaturefulSupportedConfiguration else { fail("Restore image not supported on this host") }
                try createDirectory(root)
                try save(requirements.hardwareModel.dataRepresentation, child(root,"hardwareModel.bin"))
                try save(VZMacMachineIdentifier().dataRepresentation, child(root,"machineId.bin"))
                _ = try VZMacAuxiliaryStorage(creatingStorageAt:child(root,"aux.bin"),hardwareModel:requirements.hardwareModel,options:[])
                let fd = Darwin.open(child(root,"disk.img").path,O_RDWR | O_CREAT | O_EXCL,0o600)
                guard fd >= 0 else { fail("Cannot create instance disk") }
                let resized = ftruncate(fd,64 * 1024 * 1024 * 1024); Darwin.close(fd)
                guard resized == 0 else { fail("Cannot size instance disk") }
                let configuration = Configuration(memoryBytes:max(4*1024*1024*1024,requirements.minimumSupportedMemorySize),cpuCount:max(2,requirements.minimumSupportedCPUCount),macAddress:VZMACAddress.randomLocallyAdministered().string)
                try save(JSONEncoder().encode(configuration),child(root,"config.json"))
                try self.lock(root)
                let machine = VZVirtualMachine(configuration:try loadConfiguration(root))
                self.vm = machine; machine.delegate = self
                let installer = VZMacOSInstaller(virtualMachine:machine,restoringFromImageAt:ipsw)
                self.installer = installer
                emit(["event":"state","state":"installing","buildVersion":image.buildVersion,"minimumMemoryBytes":requirements.minimumSupportedMemorySize,"minimumCPUCount":requirements.minimumSupportedCPUCount])
                self.timer = Timer.scheduledTimer(withTimeInterval:5,repeats:true) { _ in emit(["event":"progress","fraction":installer.progress.fractionCompleted]) }
                installer.install { result in
                    switch result {
                    case .success:
                        if self.stopping { self.finish() }
                        emit(["event":"installed","bundle":root.path]); exit(0)
                    case .failure(let error):
                        if self.stopping { self.finish() }
                        fail("Restore failed: \(error.localizedDescription)")
                    }
                }
                self.commands()
            } catch { fail(error.localizedDescription) }
            }
        }
    }
}
let runner = Runner()
let args = Array(CommandLine.arguments.dropFirst())
guard let command = args.first else { fail("Expected capabilities, fetch-ipsw-url, install, clone, validate or run") }
do {
    switch command {
    case "status", "capabilities":
        emit(["supported":VZVirtualMachine.isSupported,"provisionFd":true,"hostKeyAttestation":true,"maxSlots":2,"minCPUCount":2,"maxCPUCount":VZVirtualMachineConfiguration.maximumAllowedCPUCount,"minMemoryBytes":4*1024*1024*1024,"maxMemoryBytes":VZVirtualMachineConfiguration.maximumAllowedMemorySize]); exit(0)
    case "fetch-ipsw-url":
        VZMacOSRestoreImage.fetchLatestSupported { result in
            do {
                let image = try result.get()
                guard let requirements = image.mostFeaturefulSupportedConfiguration else { fail("No supported macOS restore image") }
                emit(["url":image.url.absoluteString,"buildVersion":image.buildVersion,"minimumMemoryBytes":requirements.minimumSupportedMemorySize,"minimumCPUCount":requirements.minimumSupportedCPUCount])
                exit(0)
            } catch { fail(error.localizedDescription) }
        }
    case "inspect-ipsw":
        guard args.count == 2 else { fail("inspect-ipsw <restore-image-path>") }
        VZMacOSRestoreImage.load(from:URL(fileURLWithPath:args[1])) { result in
            do {
                let image = try result.get()
                guard let requirements = image.mostFeaturefulSupportedConfiguration else { fail("Restore image is unsupported on this host") }
                emit(["supported":true,"buildVersion":image.buildVersion,"minimumMemoryBytes":requirements.minimumSupportedMemorySize,"minimumCPUCount":requirements.minimumSupportedCPUCount])
                exit(0)
            } catch { fail(error.localizedDescription) }
        }
    case "install":
        guard args.count == 3 else { fail("install <ipsw-path> <absent-bundle-dir>") }
        runner.install(URL(fileURLWithPath:args[1]),into:try realDirectory(args[2]))
    case "clone":
        guard args.count == 3 else { fail("clone <source-bundle-dir> <absent-bundle-dir>") }
        let source = try realDirectory(args[1]), target = try realDirectory(args[2])
        try runner.lock(source)
        _ = try loadConfiguration(source)
        try createDirectory(target)
        for name in ["disk.img","aux.bin","hardwareModel.bin"] {
            guard clonefile(child(source,name).path,child(target,name).path,UInt32(CLONE_NOFOLLOW)) == 0 else { fail("APFS clone failed for \(name), errno \(errno)") }
        }
        try save(VZMacMachineIdentifier().dataRepresentation,child(target,"machineId.bin"))
        let original = try JSONDecoder().decode(Configuration.self,from:Data(contentsOf:child(source,"config.json")))
        let copy = Configuration(memoryBytes:original.memoryBytes,cpuCount:original.cpuCount,macAddress:VZMACAddress.randomLocallyAdministered().string)
        try save(JSONEncoder().encode(copy),child(target,"config.json"))
        _ = try loadConfiguration(target)
        emit(["event":"cloned","bundle":target.path,"macAddress":copy.macAddress]); exit(0)
    case "validate":
        guard args.count == 2 else { fail("validate <bundle-dir>") }
        let root = try realDirectory(args[1])
        try runner.lock(root)
        _ = try loadConfiguration(root); emit(["valid":true]); exit(0)
    case "delete":
        guard args.count == 2 else { fail("delete <stopped-bundle-dir>") }
        let root = try realDirectory(args[1])
        try runner.lock(root)
        let allowed: Set<String> = ["disk.img","aux.bin","hardwareModel.bin","machineId.bin","config.json","runner.lock","ssh-key","known_hosts"]
        let entries = try fm.contentsOfDirectory(atPath:root.path)
        guard entries.allSatisfy({ allowed.contains($0) }) else { fail("Unrecognized VM files retained; deletion refused") }
        for name in entries {
            let attributes = try fm.attributesOfItem(atPath:child(root,name).path)
            guard attributes[.type] as? FileAttributeType == .typeRegular,
                  (attributes[.ownerAccountID] as? NSNumber)?.uint32Value == getuid() else { fail("Nonregular or foreign-owned VM file retained; deletion refused") }
        }
        for name in entries where name != "runner.lock" { try fm.removeItem(at:child(root,name)) }
        try fm.removeItem(at:child(root,"runner.lock"))
        guard rmdir(root.path) == 0 else { fail("VM directory deletion was not confirmed") }
        emit(["event":"deleted"]); exit(0)
    case "run":
        guard args.count >= 2 else { fail("run <bundle-dir> [--gui] [--provision-fd <inherited-pipe-fd>]") }
        let provisionIndex = args.firstIndex(of:"--provision-fd")
        if let index = provisionIndex, args.count <= index+1 { fail("Missing provisioning descriptor") }
        var provisionFD: Int32? = nil
        if let index = provisionIndex {
            guard let value = Int32(args[index+1]) else { fail("Invalid provisioning descriptor") }
            provisionFD = value
        }
        try runner.run(try realDirectory(args[1]),gui:args.contains("--gui"),provisionFD:provisionFD)
    default: fail("Unknown runner command")
    }
    if args.contains("--gui") { NSApplication.shared.run() } else { RunLoop.main.run() }
} catch { fail(error.localizedDescription) }
