import AppKit
import Combine
import DesktopCore

@MainActor
final class AppDelegate: NSObject, NSApplicationDelegate {
    let model = AppModel()
    private lazy var chat = QuickChatModel(model: model)
    private var main: MainWindowController!
    private var statusItem: StatusItemController!
    private var launcher: LauncherController!
    private var settingsWindow: SettingsWindowController?
    private var cancellables = Set<AnyCancellable>()
    private var applied: AppSettings?

    func applicationDidFinishLaunching(_ notification: Notification) {
        main = MainWindowController(model: model)
        main.openSettings = { [weak self] in self?.openSettings() }
        model.isShellInFront = { [weak self] in self?.main.isInFront ?? false }

        NSApp.mainMenu = MainMenu.build(main: main, actions: .init(
            openSettings: { [weak self] in self?.openSettings() },
            showLauncher: { [weak self] in self?.launcher.show() },
            openMain: { [weak self] in self?.main.showWindow() },
            openPath: { [weak self] path in self?.main.open(path: path) }))

        launcher = LauncherController(chat: chat, openPath: { [weak self] path in self?.main.open(path: path) }, openSession: { [weak self] id in self?.main.openSession(id) })
        statusItem = StatusItemController(model: model, chat: chat,
                                          openMain: { [weak self] in self?.main.showWindow() },
                                          openSession: { [weak self] id in self?.openSession(id) },
                                          openSettings: { [weak self] in self?.openSettings() },
                                          showLauncher: { [weak self] in self?.launcher.show() })
        HotKeyCenter.shared.action = { [weak self] in self?.launcher.toggle() }

        model.notifications.setUp()
        model.notifications.onClick = { [weak self] tag, sessionId in self?.main.notificationClicked(tag: tag, sessionId: sessionId) }

        apply(model.settings)
        model.$settings.dropFirst().receive(on: RunLoop.main).sink { [weak self] settings in self?.apply(settings) }.store(in: &cancellables)

        main.present()
        main.restoreFullScreen()
        Task {
            // Load right away with the permission macOS has now; the first-launch prompt waits for the owner and must not keep the
            // window blank. The answer is passed to the page when it comes.
            let current = await model.notifications.currentPermission()
            main.start(permission: current)
            if model.settings.nativeNotifications && current == .default {
                main.permissionChanged(await model.notifications.requestAuthorization())
            }
        }
        model.restartPolling()
        model.refreshStatus()
        scheduleSmokeExit()
    }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        main.showWindow()
        return true
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { false }

    func applicationSupportsSecureRestorableState(_ app: NSApplication) -> Bool { true }

    func applicationDockMenu(_ sender: NSApplication) -> NSMenu? {
        let menu = NSMenu()
        menu.addItem(ClosureMenuItem(title: "빠른 입력…", key: "", action: { [weak self] in self?.launcher.show() }))
        menu.addItem(ClosureMenuItem(title: "에이전트 채팅", key: "", action: { [weak self] in self?.main.open(path: "/task-console") }))
        menu.addItem(ClosureMenuItem(title: "설정…", key: "", action: { [weak self] in self?.openSettings() }))
        return menu
    }

    private func openSession(_ id: String?) {
        if let id { main.openSession(id) } else { main.open(path: "/task-console") }
    }

    private func openSettings() {
        if settingsWindow == nil {
            let controller = SettingsWindowController(model: model)
            controller.vm.addressApplied = { [weak self] in self?.main.addressChanged() }
            controller.vm.hotKeyApply = { HotKeyCenter.shared.register($0) }
            settingsWindow = controller
        }
        settingsWindow?.present()
    }

    /// Applies what changed: shortcut, menu bar item, appearance, inspector. Address changes are applied by whoever changed them.
    private func apply(_ settings: AppSettings) {
        let before = applied
        applied = settings
        if before?.hotKey != settings.hotKey { HotKeyCenter.shared.register(settings.hotKey) }
        if before?.showMenuBarIcon != settings.showMenuBarIcon { statusItem.setVisible(settings.showMenuBarIcon) }
        if before?.appearance != settings.appearance {
            switch settings.appearance {
            case .system: NSApp.appearance = nil
            case .light: NSApp.appearance = NSAppearance(named: .aqua)
            case .dark: NSApp.appearance = NSAppearance(named: .darkAqua)
            }
        }
        if before?.allowWebInspector != settings.allowWebInspector { main.setInspectable(settings.allowWebInspector) }
        if before?.nativeNotifications == false && settings.nativeNotifications {
            Task { main.permissionChanged(await model.notifications.requestAuthorization()) }
        }
    }

    /// `--exit-after <seconds> [--snapshot <file.png>]`: quits by itself, first saving a picture of the main window's content
    /// (automated launch checks of the built app; nothing is written without --snapshot).
    private func scheduleSmokeExit() {
        let arguments = ProcessInfo.processInfo.arguments
        guard let index = arguments.firstIndex(of: "--exit-after"), index + 1 < arguments.count, let seconds = Double(arguments[index + 1]), seconds > 0, seconds <= 600 else { return }
        if let shot = arguments.firstIndex(of: "--snapshot"), shot + 1 < arguments.count, arguments[shot + 1].hasSuffix(".png") {
            let url = URL(fileURLWithPath: arguments[shot + 1])
            DispatchQueue.main.asyncAfter(deadline: .now() + max(0.5, seconds - 1.5)) { [weak self] in self?.main.snapshot(to: url) }
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + seconds) { NSApp.terminate(nil) }
    }
}
