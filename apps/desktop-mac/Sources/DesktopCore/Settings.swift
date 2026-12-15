import Foundation

/// The global shortcut that opens the launcher.
public enum HotKeyChoice: String, CaseIterable, Sendable {
    case off
    case optionSpace
    case controlOptionSpace
    case commandShiftSpace

    public var label: String {
        switch self {
        case .off: return "끔"
        case .optionSpace: return "⌥ Space"
        case .controlOptionSpace: return "⌃⌥ Space"
        case .commandShiftSpace: return "⇧⌘ Space"
        }
    }
}

public enum AppearanceChoice: String, CaseIterable, Sendable {
    case system, light, dark

    public var label: String {
        switch self {
        case .system: return "시스템 설정 따르기"
        case .light: return "라이트"
        case .dark: return "다크"
        }
    }
}

/// Everything the shell remembers. Never credentials, cookies or tokens: the login session lives in WebKit's own data store.
public struct AppSettings: Equatable, Sendable {
    public var controlURL: String
    public var hotKey: HotKeyChoice = .optionSpace
    public var showMenuBarIcon = true
    /// Polls the agent status for the menu bar icon and the Dock badge.
    public var statusPolling = true
    public var nativeNotifications = true
    public var appearance: AppearanceChoice = .system
    public var allowWebInspector = false
    /// Last page of the web desktop (path only), reopened at launch.
    public var lastPath: String?
    public var wasFullScreen = false

    public init(controlURL: String) { self.controlURL = controlURL }

    /// The address in effect: the stored one when it is valid, otherwise the default.
    public var address: ControlAddress {
        (try? ControlAddress.parse(controlURL).get()) ?? (try! ControlAddress.parse(ControlAddress.defaultString).get())
    }
}

/// AppSettings in a UserDefaults domain (the app's own, or a scratch suite in tests).
public final class SettingsStore: @unchecked Sendable {
    enum Key {
        static let controlURL = "agentos.controlURL"
        static let hotKey = "agentos.hotKey"
        static let showMenuBarIcon = "agentos.showMenuBarIcon"
        static let statusPolling = "agentos.statusPolling"
        static let nativeNotifications = "agentos.nativeNotifications"
        static let appearance = "agentos.appearance"
        static let allowWebInspector = "agentos.allowWebInspector"
        static let lastPath = "agentos.lastPath"
        static let wasFullScreen = "agentos.wasFullScreen"
    }

    private let defaults: UserDefaults
    private let fallbackURL: String

    /// `fallbackURL`: the address used before the owner chose one (the build may preset it in Info.plist).
    public init(defaults: UserDefaults, fallbackURL: String = ControlAddress.defaultString) {
        self.defaults = defaults
        self.fallbackURL = (try? ControlAddress.parse(fallbackURL).get())?.originString ?? ControlAddress.defaultString
    }

    public func load() -> AppSettings {
        let storedURL = defaults.string(forKey: Key.controlURL)
        let url = storedURL.flatMap { try? ControlAddress.parse($0).get() }?.originString ?? fallbackURL
        var settings = AppSettings(controlURL: url)
        if let raw = defaults.string(forKey: Key.hotKey), let value = HotKeyChoice(rawValue: raw) { settings.hotKey = value }
        if let raw = defaults.string(forKey: Key.appearance), let value = AppearanceChoice(rawValue: raw) { settings.appearance = value }
        settings.showMenuBarIcon = bool(Key.showMenuBarIcon, default: true)
        settings.statusPolling = bool(Key.statusPolling, default: true)
        settings.nativeNotifications = bool(Key.nativeNotifications, default: true)
        settings.allowWebInspector = bool(Key.allowWebInspector, default: false)
        settings.wasFullScreen = bool(Key.wasFullScreen, default: false)
        settings.lastPath = RememberedPath.sanitize(defaults.string(forKey: Key.lastPath))
        return settings
    }

    /// Saves every field. An invalid address is not stored (the previous one stays) and is reported.
    @discardableResult
    public func save(_ settings: AppSettings) -> Result<AppSettings, ControlAddressError> {
        let parsed = ControlAddress.parse(settings.controlURL)
        var stored = settings
        switch parsed {
        case .success(let address):
            stored.controlURL = address.originString
            defaults.set(address.originString, forKey: Key.controlURL)
        case .failure(let error):
            return .failure(error)
        }
        defaults.set(stored.hotKey.rawValue, forKey: Key.hotKey)
        defaults.set(stored.appearance.rawValue, forKey: Key.appearance)
        defaults.set(stored.showMenuBarIcon, forKey: Key.showMenuBarIcon)
        defaults.set(stored.statusPolling, forKey: Key.statusPolling)
        defaults.set(stored.nativeNotifications, forKey: Key.nativeNotifications)
        defaults.set(stored.allowWebInspector, forKey: Key.allowWebInspector)
        defaults.set(stored.wasFullScreen, forKey: Key.wasFullScreen)
        if let path = RememberedPath.sanitize(stored.lastPath) { defaults.set(path, forKey: Key.lastPath) } else { defaults.removeObject(forKey: Key.lastPath); stored.lastPath = nil }
        return .success(stored)
    }

    /// Small updates that happen often (page changes, full screen) without rewriting everything.
    public func rememberPath(_ path: String?) {
        if let path = RememberedPath.sanitize(path) { defaults.set(path, forKey: Key.lastPath) }
    }

    public func rememberFullScreen(_ value: Bool) { defaults.set(value, forKey: Key.wasFullScreen) }

    /// A new Control address starts at its home page: the remembered path belonged to the old one.
    public func forgetPath() { defaults.removeObject(forKey: Key.lastPath) }

    private func bool(_ key: String, default value: Bool) -> Bool {
        defaults.object(forKey: key) == nil ? value : defaults.bool(forKey: key)
    }
}
