import AppKit
import DesktopCore
import UserNotifications

/// Notification Center for the shell. Works only inside the .app bundle (UNUserNotificationCenter needs a bundle identity).
@MainActor
final class NotificationService: NSObject, UNUserNotificationCenterDelegate {
    /// A click on one of our notifications: its tag and conversation.
    var onClick: ((_ tag: String?, _ sessionId: String?) -> Void)?
    private var rate = RateWindow(limit: 8, interval: 10)

    var available: Bool { Bundle.main.bundleURL.pathExtension == "app" && Bundle.main.bundleIdentifier != nil }

    func setUp() {
        guard available else { return }
        UNUserNotificationCenter.current().delegate = self
    }

    func requestAuthorization() async -> BridgeScript.Permission {
        guard available else { return .denied }
        let center = UNUserNotificationCenter.current()
        let settings = await center.notificationSettings()
        if settings.authorizationStatus == .notDetermined {
            let granted = (try? await center.requestAuthorization(options: [.alert, .sound, .badge])) ?? false
            return granted ? .granted : .denied
        }
        return Self.permission(settings.authorizationStatus)
    }

    func currentPermission() async -> BridgeScript.Permission {
        guard available else { return .denied }
        return Self.permission(await UNUserNotificationCenter.current().notificationSettings().authorizationStatus)
    }

    static func permission(_ status: UNAuthorizationStatus) -> BridgeScript.Permission {
        switch status {
        case .authorized, .provisional, .ephemeral: return .granted
        case .denied: return .denied
        default: return .default
        }
    }

    /// Posts one notification. The same tag replaces an earlier one (the web and the status poll use the same keys).
    func post(title: String, body: String, tag: String?, sessionId: String?) {
        guard available, rate.allow() else { return }
        let content = UNMutableNotificationContent()
        content.title = String(title.prefix(BridgeLimits.titleMax))
        content.body = String(body.prefix(BridgeLimits.bodyMax))
        content.sound = .default
        var info: [String: String] = [:]
        if let tag { info["tag"] = tag }
        if let sessionId { info["sessionId"] = sessionId }
        content.userInfo = info
        let identifier = tag ?? UUID().uuidString
        UNUserNotificationCenter.current().add(UNNotificationRequest(identifier: identifier, content: content, trigger: nil))
    }

    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification, withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void) {
        completionHandler([.banner, .list, .sound])
    }

    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse, withCompletionHandler completionHandler: @escaping () -> Void) {
        let info = response.notification.request.content.userInfo
        let tag = info["tag"] as? String
        let sessionId = info["sessionId"] as? String
        Task { @MainActor in
            self.onClick?(tag, sessionId)
            completionHandler()
        }
    }
}
