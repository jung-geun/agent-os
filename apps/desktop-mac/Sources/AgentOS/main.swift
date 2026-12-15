import AppKit
import DesktopCore

// `AgentOS --print-bridge-script <origin>`: prints the user script the shell injects (for checks with a JavaScript engine) and exits.
let arguments = CommandLine.arguments
if let index = arguments.firstIndex(of: "--print-bridge-script") {
    let origin = index + 1 < arguments.count ? arguments[index + 1] : ControlAddress.defaultString
    print(BridgeScript.source(origin: origin, permission: .granted, version: "dev"))
    exit(0)
}

// The AgentOS shell: an AppKit app (menu bar item, panels and windows) with SwiftUI views and the web desktop in a WKWebView.
MainActor.assumeIsolated {
    let app = NSApplication.shared
    let delegate = AppDelegate()
    app.delegate = delegate
    app.setActivationPolicy(.regular)
    withExtendedLifetime(delegate) { app.run() }
}
