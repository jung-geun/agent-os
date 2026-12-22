import AppKit
import Combine
import DesktopCore
import SwiftUI

/// The menu bar item: icon for working/idle (and signed out), the waiting count next to it, a click opens the quick chat popover,
/// a right click (or ⌃click) a small menu.
@MainActor
final class StatusItemController: NSObject, NSPopoverDelegate {
    private var item: NSStatusItem?
    private let popover = NSPopover()
    private let model: AppModel
    private var cancellables = Set<AnyCancellable>()
    private let menu: NSMenu

    init(model: AppModel, chat: QuickChatModel, openMain: @escaping () -> Void, openSession: @escaping (String?) -> Void, openSettings: @escaping () -> Void, showLauncher: @escaping () -> Void) {
        self.model = model
        menu = NSMenu()
        super.init()
        popover.behavior = .transient
        popover.animates = true
        popover.delegate = self
        let close: () -> Void = { [weak popover] in popover?.performClose(nil) }
        popover.contentViewController = NSHostingController(rootView: QuickChatView(
            chat: chat, model: model,
            openMain: { close(); openMain() },
            openSession: { id in close(); openSession(id) },
            openSettings: { close(); openSettings() }))

        menu.addItem(ClosureMenuItem(title: "AgentOS 열기", key: "", action: openMain))
        menu.addItem(ClosureMenuItem(title: "빠른 입력…", key: "", action: showLauncher))
        menu.addItem(ClosureMenuItem(title: "상태 새로 고침", key: "", action: { model.refreshStatus() }))
        menu.addItem(.separator())
        menu.addItem(ClosureMenuItem(title: "설정…", key: "", action: openSettings))
        menu.addItem(ClosureMenuItem(title: "AgentOS 종료", key: "", action: { NSApp.terminate(nil) }))

        model.$status.combineLatest(model.$webBadge).receive(on: RunLoop.main).sink { [weak self] _, _ in
            self?.render()
        }.store(in: &cancellables)
    }

    func setVisible(_ visible: Bool) {
        if visible, item == nil {
            let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
            item.autosaveName = "AgentOSStatusItem"
            item.button?.target = self
            item.button?.action = #selector(clicked(_:))
            item.button?.sendAction(on: [.leftMouseUp, .rightMouseUp])
            item.button?.imagePosition = .imageLeading
            self.item = item
            render()
        } else if !visible, let item {
            popover.performClose(nil)
            NSStatusBar.system.removeStatusItem(item)
            self.item = nil
        }
    }

    func togglePopover() {
        guard let button = item?.button else { return }
        if popover.isShown {
            popover.performClose(nil)
        } else {
            model.refreshStatus()
            popover.show(relativeTo: button.bounds, of: button, preferredEdge: .minY)
            popover.contentViewController?.view.window?.makeKey()
            NSApp.activate()
        }
    }

    @objc private func clicked(_ sender: NSStatusBarButton) {
        let event = NSApp.currentEvent
        if event?.type == .rightMouseUp || event?.modifierFlags.contains(.control) == true {
            item?.menu = menu
            item?.button?.performClick(nil)
            item?.menu = nil
        } else {
            togglePopover()
        }
    }

    private func render() {
        guard let button = item?.button else { return }
        let symbol: String
        let label: String
        switch model.status {
        case .ok(let status):
            symbol = status.working || status.background > 0 ? "sparkles" : "sparkle"
            label = status.working ? "AgentOS: 작업 중" : status.background > 0 ? "AgentOS: 백그라운드 작업 중" : "AgentOS: 대기 중"
        case .signedOut, .hostMismatch:
            symbol = "person.crop.circle.badge.exclamationmark"
            label = "AgentOS: " + model.status.line
        case .unreachable:
            symbol = "bolt.horizontal.circle"
            label = "AgentOS: 연결 안 됨"
        default:
            symbol = "sparkle"
            label = "AgentOS"
        }
        let image = NSImage(systemSymbolName: symbol, accessibilityDescription: label)
        image?.isTemplate = true
        button.image = image
        let count = model.badgeCount
        button.title = count > 0 ? " " + String(count) : ""
        button.toolTip = label + (count > 0 ? " · 기다리는 항목 " + String(count) + "개" : "")
    }
}

/// A menu item that runs a closure.
final class ClosureMenuItem: NSMenuItem {
    private let handler: () -> Void

    init(title: String, key: String, modifiers: NSEvent.ModifierFlags = [.command], action: @escaping () -> Void) {
        handler = action
        super.init(title: title, action: #selector(run), keyEquivalent: key)
        keyEquivalentModifierMask = modifiers
        target = self
    }

    @available(*, unavailable)
    required init(coder: NSCoder) { fatalError("init(coder:) is not used") }

    @objc private func run() { handler() }
}
