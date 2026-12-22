import AppKit
import Combine
import DesktopCore
import Foundation

enum StatusState: Equatable {
    case unknown
    case off
    case signedOut
    case hostMismatch
    case unreachable(String)
    case ok(AgentStatus)

    var line: String {
        switch self {
        case .unknown: return "상태 확인 중…"
        case .off: return "상태 확인 꺼짐"
        case .signedOut: return "로그인 필요"
        case .hostMismatch: return "Control 주소 확인 필요"
        case .unreachable: return "Control에 연결되지 않음"
        case .ok(let status):
            var parts = [status.working ? "작업 중 " + String(status.running) + "개" : status.background > 0 ? "백그라운드 작업 중 " + String(status.background) + "개" : "대기 중"]
            if !status.questions.isEmpty { parts.append("질문 " + String(status.questions.count)) }
            if status.approvals > 0 { parts.append("승인 " + String(status.approvals)) }
            return parts.joined(separator: " · ")
        }
    }
}

/// Shared state of the shell: settings, the agent status for the menu bar icon and Dock badge, and the API client.
@MainActor
final class AppModel: ObservableObject {
    static let version = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "dev"

    let store: SettingsStore
    let client: AgentClient
    let notifications = NotificationService()
    @Published private(set) var settings: AppSettings
    @Published private(set) var status: StatusState = .unknown
    /// The count the page reported through the bridge (badge message); it wins over the polled count until the page reloads.
    @Published var webBadge: Int?

    private var timer: Timer?
    private var lastStatus: AgentStatus?
    private var refreshing = false
    /// Whether the main window is on screen and the app is in front (native notifications are only for when it is not).
    var isShellInFront: () -> Bool = { false }

    init() {
        let preset = Bundle.main.object(forInfoDictionaryKey: "AgentOSDefaultControlURL") as? String ?? ControlAddress.defaultString
        store = SettingsStore(defaults: .standard, fallbackURL: preset)
        let loaded = store.load()
        settings = loaded
        client = AgentClient(address: loaded.address)
    }

    var address: ControlAddress { settings.address }

    var badgeCount: Int {
        if let webBadge { return webBadge }
        if case .ok(let status) = status { return status.waiting }
        return 0
    }

    /// Applies a change; an invalid address is refused (returned) and nothing is saved.
    @discardableResult
    func update(_ change: (inout AppSettings) -> Void) -> ControlAddressError? {
        var next = settings
        change(&next)
        let addressChanged = (try? ControlAddress.parse(next.controlURL).get()) != settings.address
        if addressChanged { next.lastPath = nil }
        switch store.save(next) {
        case .failure(let error):
            return error
        case .success(let saved):
            if addressChanged { store.forgetPath(); client.address = saved.address; webBadge = nil; lastStatus = nil; status = .unknown }
            settings = saved
            restartPolling()
            if addressChanged { refreshStatus() }
            return nil
        }
    }

    func rememberPath(_ path: String?) {
        store.rememberPath(path)
        settings.lastPath = RememberedPath.sanitize(path) ?? settings.lastPath
    }

    func rememberFullScreen(_ value: Bool) {
        store.rememberFullScreen(value)
        settings.wasFullScreen = value
    }

    func restartPolling() {
        timer?.invalidate()
        timer = nil
        guard settings.statusPolling else {
            status = .off
            lastStatus = nil
            updateBadge()
            return
        }
        if status == .off { status = .unknown }
        timer = Timer.scheduledTimer(withTimeInterval: 20, repeats: true) { [weak self] _ in
            MainActor.assumeIsolated { self?.refreshStatus() }
        }
        timer?.tolerance = 5
    }

    func refreshStatus() {
        guard settings.statusPolling, !refreshing else { return }
        refreshing = true
        Task {
            defer { refreshing = false }
            do {
                let next = try await client.status()
                let fresh = AgentStatus.newNotices(before: lastStatus, after: next)
                lastStatus = next
                status = .ok(next)
                if settings.nativeNotifications && !isShellInFront() {
                    for notice in fresh.prefix(5) {
                        notifications.post(title: notice.title, body: notice.body, tag: notice.key, sessionId: notice.sessionId)
                    }
                }
            } catch let error as AgentAPIError {
                switch error {
                case .signedOut: status = .signedOut
                case .hostMismatch: status = .hostMismatch
                case .refused(403, _): status = .signedOut
                default: status = .unreachable(error.message)
                }
            } catch {
                status = .unreachable(error.localizedDescription)
            }
            updateBadge()
        }
    }

    func updateBadge() {
        let count = badgeCount
        NSApp.dockTile.badgeLabel = count > 0 ? (count > 999 ? "999+" : String(count)) : nil
        objectWillChange.send()
    }
}
