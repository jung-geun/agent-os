// swift-tools-version: 6.0
import PackageDescription

// AgentOS native macOS shell: the web desktop in a WKWebView plus menu bar, global launcher, notifications and Dock badge.
// No external dependencies. Build the .app with scripts/desktop-mac-build.sh; `swift test` runs the DesktopCore tests.
let package = Package(
    name: "AgentOSDesktop",
    platforms: [.macOS(.v14)],
    products: [.executable(name: "AgentOS", targets: ["AgentOS"])],
    targets: [
        .target(name: "DesktopCore"),
        .executableTarget(
            name: "AgentOS",
            dependencies: ["DesktopCore"],
            linkerSettings: [
                .linkedFramework("AppKit"), .linkedFramework("WebKit"), .linkedFramework("Carbon"),
                .linkedFramework("ServiceManagement"), .linkedFramework("UserNotifications"),
            ]),
        .testTarget(name: "DesktopCoreTests", dependencies: ["DesktopCore"]),
    ],
    swiftLanguageModes: [.v5]
)
