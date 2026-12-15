import AppKit
import Carbon.HIToolbox
import DesktopCore
import SwiftUI

/// A floating panel that takes keyboard focus without bringing the main window forward (like Spotlight).
final class LauncherPanel: NSPanel {
    override var canBecomeKey: Bool { true }
    override var canBecomeMain: Bool { false }
    override func cancelOperation(_ sender: Any?) { orderOut(nil) }
}

final class LauncherState: ObservableObject {
    @Published var text = "" { didSet { selection = 0 } }
    @Published var selection = 0
    @Published var notice = ""
}

/// The global launcher (⌥Space by default): type a message for the agent, or an app name to open it.
@MainActor
final class LauncherController: NSObject, NSWindowDelegate {
    private let panel: LauncherPanel
    private let state = LauncherState()
    private let chat: QuickChatModel
    private let openPath: (String) -> Void
    private let openSession: (String?) -> Void

    init(chat: QuickChatModel, openPath: @escaping (String) -> Void, openSession: @escaping (String?) -> Void) {
        self.chat = chat
        self.openPath = openPath
        self.openSession = openSession
        panel = LauncherPanel(contentRect: NSRect(x: 0, y: 0, width: 640, height: 300), styleMask: [.borderless, .nonactivatingPanel, .fullSizeContentView], backing: .buffered, defer: true)
        super.init()
        panel.level = .floating
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .transient]
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.hasShadow = true
        panel.isMovableByWindowBackground = true
        panel.hidesOnDeactivate = false
        panel.isReleasedWhenClosed = false
        panel.delegate = self
        let view = LauncherView(state: state, chat: chat, run: { [weak self] action, openAfter in self?.run(action, openAfter: openAfter) }, close: { [weak self] in self?.hide() })
        let hosting = NSHostingView(rootView: view)
        hosting.frame = panel.contentLayoutRect
        hosting.autoresizingMask = [.width, .height]
        panel.contentView = hosting
    }

    var isVisible: Bool { panel.isVisible }

    func toggle() { isVisible ? hide() : show() }

    func show() {
        state.notice = ""
        let screen = NSScreen.screens.first { $0.frame.contains(NSEvent.mouseLocation) } ?? NSScreen.main
        if let frame = screen?.visibleFrame {
            panel.setFrameOrigin(NSPoint(x: frame.midX - panel.frame.width / 2, y: frame.maxY - frame.height * 0.28 - panel.frame.height))
        }
        panel.orderFrontRegardless()
        panel.makeKey()
    }

    func hide() { panel.orderOut(nil) }

    func windowDidResignKey(_ notification: Notification) { hide() }

    private func run(_ action: LauncherAction, openAfter: Bool) {
        switch action {
        case .open(let app):
            hide()
            state.text = ""
            openPath(app.path)
        case .send(let message):
            chat.send(message) { [weak self] sessionId in
                guard let self else { return }
                self.state.text = ""
                if openAfter { self.openSession(sessionId) }
            }
            state.notice = "보냈습니다. 답은 메뉴 막대 AgentOS 아이콘에서 볼 수 있습니다."
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.6) { [weak self] in
                guard let self, self.chat.phase != .sending else { return }
                if case .failed(let reason) = self.chat.phase { self.state.notice = reason } else { self.hide() }
            }
        }
    }
}

struct LauncherView: View {
    @ObservedObject var state: LauncherState
    @ObservedObject var chat: QuickChatModel
    let run: (LauncherAction, Bool) -> Void
    let close: () -> Void
    @FocusState private var focused: Bool

    private var actions: [LauncherAction] { LauncherAction.actions(for: state.text) }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 10) {
                Image(systemName: "sparkle").font(.title2).foregroundStyle(.tint)
                TextField("에이전트에게 부탁하거나 앱 이름을 입력하세요", text: $state.text)
                    .textFieldStyle(.plain).font(.system(size: 22)).focused($focused)
                    .onSubmit { execute(openAfter: NSEvent.modifierFlags.contains(.command)) }
                    .onKeyPress(.downArrow) { move(1); return .handled }
                    .onKeyPress(.upArrow) { move(-1); return .handled }
                    .onKeyPress(.escape) { close(); return .handled }
                if chat.busy { ProgressView().controlSize(.small) }
            }
            .padding(.horizontal, 18).padding(.vertical, 16)

            if !actions.isEmpty {
                Divider()
                VStack(spacing: 2) {
                    ForEach(Array(actions.enumerated()), id: \.offset) { index, action in
                        row(action, selected: index == state.selection)
                            .contentShape(Rectangle())
                            .onTapGesture { state.selection = index; execute(openAfter: false) }
                    }
                }.padding(6)
            }
            Divider()
            HStack {
                Text(state.notice.isEmpty ? "↩ 실행 · ⌘↩ 보내고 채팅 열기 · ↑↓ 선택 · esc 닫기" : state.notice)
                    .font(.caption).foregroundStyle(.secondary).lineLimit(2)
                Spacer()
            }.padding(.horizontal, 18).padding(.vertical, 8)
        }
        .frame(width: 640)
        .fixedSize(horizontal: false, vertical: true)
        .frame(maxHeight: .infinity, alignment: .top)
        .background(.regularMaterial, in: RoundedRectangle(cornerRadius: 14))
        .overlay(RoundedRectangle(cornerRadius: 14).strokeBorder(.separator))
        .onAppear { focused = true }
    }

    private func move(_ delta: Int) {
        guard !actions.isEmpty else { return }
        state.selection = (state.selection + delta + actions.count) % actions.count
    }

    private func execute(openAfter: Bool) {
        let list = actions
        guard !list.isEmpty, !chat.busy else { return }
        run(list[min(state.selection, list.count - 1)], openAfter)
    }

    @ViewBuilder private func row(_ action: LauncherAction, selected: Bool) -> some View {
        HStack(spacing: 10) {
            switch action {
            case .send(let message):
                Image(systemName: "paperplane").frame(width: 22)
                VStack(alignment: .leading, spacing: 1) {
                    Text("에이전트에게 보내기").font(.callout.bold())
                    Text(message).font(.caption).foregroundStyle(.secondary).lineLimit(1)
                }
            case .open(let app):
                Image(systemName: app.symbol).frame(width: 22)
                Text(app.title + " 열기").font(.callout)
            }
            Spacer()
        }
        .padding(.horizontal, 12).padding(.vertical, 7)
        .background(selected ? Color.accentColor.opacity(0.22) : .clear, in: RoundedRectangle(cornerRadius: 8))
    }
}

/// One system-wide shortcut through Carbon's RegisterEventHotKey (no Accessibility permission needed).
@MainActor
final class HotKeyCenter {
    static let shared = HotKeyCenter()
    var action: (() -> Void)?
    private var hotKey: EventHotKeyRef?
    private var handler: EventHandlerRef?

    /// false when the combination is taken by another app (or the system).
    @discardableResult
    func register(_ choice: HotKeyChoice) -> Bool {
        unregister()
        guard choice != .off else { return true }
        installHandlerOnce()
        let modifiers: UInt32
        switch choice {
        case .optionSpace: modifiers = UInt32(optionKey)
        case .controlOptionSpace: modifiers = UInt32(controlKey | optionKey)
        case .commandShiftSpace: modifiers = UInt32(cmdKey | shiftKey)
        case .off: return true
        }
        let id = EventHotKeyID(signature: OSType(0x4147_4F53), id: 1) // 'AGOS'
        var reference: EventHotKeyRef?
        let status = RegisterEventHotKey(UInt32(kVK_Space), modifiers, id, GetApplicationEventTarget(), 0, &reference)
        guard status == noErr else { return false }
        hotKey = reference
        return true
    }

    func unregister() {
        if let hotKey { UnregisterEventHotKey(hotKey) }
        hotKey = nil
    }

    private func installHandlerOnce() {
        guard handler == nil else { return }
        var spec = EventTypeSpec(eventClass: OSType(kEventClassKeyboard), eventKind: UInt32(kEventHotKeyPressed))
        InstallEventHandler(GetApplicationEventTarget(), { _, _, _ in
            DispatchQueue.main.async { MainActor.assumeIsolated { HotKeyCenter.shared.action?() } }
            return noErr
        }, 1, &spec, nil, &handler)
    }
}
