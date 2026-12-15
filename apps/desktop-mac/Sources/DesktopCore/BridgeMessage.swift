import Foundation

/// The only things a web page may ask of the native shell, through window.webkit.messageHandlers.agentos.postMessage(…).
/// Every message is {v:1, type, …} with exactly the listed keys; anything else is refused.
public enum BridgeMessage: Equatable, Sendable {
    /// A notification in Notification Center. `tag` identifies it for a click; `sessionId` is the conversation a click opens.
    case notify(title: String, body: String, tag: String?, sessionId: String?)
    /// The Dock badge: 0 clears it.
    case badge(Int)
    /// An http/https URL for the default browser.
    case openExternal(URL)
}

public enum BridgeError: Error, Equatable, Sendable {
    case notObject
    case badVersion
    case unknownType
    case unexpectedKey(String)
    case invalidField(String)
}

public enum BridgeLimits {
    public static let titleMax = 200
    public static let bodyMax = 1000
    public static let tagPattern = "^[A-Za-z0-9:._-]{1,128}$"
    public static let badgeMax = 99_999
}

extension BridgeMessage {
    public static func parse(_ body: Any) -> Result<BridgeMessage, BridgeError> {
        guard let object = body as? [String: Any] else { return .failure(.notObject) }
        guard let version = integer(object["v"]), version == 1 else { return .failure(.badVersion) }
        guard let type = object["type"] as? String else { return .failure(.unknownType) }
        let allowed: Set<String>
        switch type {
        case "notify": allowed = ["v", "type", "title", "body", "tag", "sessionId"]
        case "badge": allowed = ["v", "type", "count"]
        case "openExternal": allowed = ["v", "type", "url"]
        default: return .failure(.unknownType)
        }
        if let extra = object.keys.sorted().first(where: { !allowed.contains($0) }) { return .failure(.unexpectedKey(extra)) }

        switch type {
        case "notify":
            guard let rawTitle = object["title"] as? String, rawTitle.count <= BridgeLimits.titleMax else { return .failure(.invalidField("title")) }
            let title = TextSanitizer.clean(rawTitle)
            guard !title.isEmpty else { return .failure(.invalidField("title")) }
            var body = ""
            if let rawBody = object["body"], !(rawBody is NSNull) {
                guard let text = rawBody as? String, text.count <= BridgeLimits.bodyMax else { return .failure(.invalidField("body")) }
                body = TextSanitizer.clean(text)
            }
            var tag: String?
            if let rawTag = object["tag"], !(rawTag is NSNull) {
                guard let text = rawTag as? String, text.range(of: BridgeLimits.tagPattern, options: .regularExpression) != nil else { return .failure(.invalidField("tag")) }
                tag = text
            }
            var sessionId: String?
            if let rawSession = object["sessionId"], !(rawSession is NSNull) {
                guard let text = rawSession as? String, UUID(uuidString: text) != nil else { return .failure(.invalidField("sessionId")) }
                sessionId = text.lowercased()
            }
            return .success(.notify(title: title, body: body, tag: tag, sessionId: sessionId))
        case "badge":
            guard let count = integer(object["count"]), (0...BridgeLimits.badgeMax).contains(count) else { return .failure(.invalidField("count")) }
            return .success(.badge(count))
        default:
            guard let raw = object["url"] as? String, let url = ExternalLink.validate(raw) else { return .failure(.invalidField("url")) }
            return .success(.openExternal(url))
        }
    }

    /// A whole number from JavaScript (an NSNumber that is not a boolean and has no fraction).
    static func integer(_ value: Any?) -> Int? {
        guard let number = value as? NSNumber, CFGetTypeID(number as CFTypeRef) != CFBooleanGetTypeID() else { return nil }
        let double = number.doubleValue
        guard double.isFinite, double.rounded() == double, abs(double) <= 1e9 else { return nil }
        return Int(double)
    }
}

/// Which frames may use the bridge: only the top document of the configured Control origin.
public enum BridgeGate {
    public static func accepts(isMainFrame: Bool, securityProtocol: String, host: String, port: Int, base: ControlAddress) -> Bool {
        isMainFrame && base.matches(securityProtocol: securityProtocol, host: host, port: port)
    }
}

public enum TextSanitizer {
    /// Drops control characters (except new lines) and bidi overrides, trims, and folds runs of blank lines.
    public static func clean(_ text: String) -> String {
        let bidi: ClosedRange<UInt32> = 0x202A...0x202E
        let isolates: ClosedRange<UInt32> = 0x2066...0x2069
        let scalars = text.unicodeScalars.filter { scalar in
            if scalar == "\n" { return true }
            if scalar.properties.generalCategory == .control { return false }
            if bidi.contains(scalar.value) || isolates.contains(scalar.value) { return false }
            return true
        }
        var result = String(String.UnicodeScalarView(scalars))
        while result.contains("\n\n\n") { result = result.replacingOccurrences(of: "\n\n\n", with: "\n\n") }
        return result.trimmingCharacters(in: .whitespacesAndNewlines)
    }
}

/// At most `limit` events per `interval` seconds (a page cannot flood Notification Center).
public struct RateWindow: Sendable {
    public let limit: Int
    public let interval: TimeInterval
    private var stamps: [Date] = []

    public init(limit: Int, interval: TimeInterval) {
        self.limit = limit
        self.interval = interval
    }

    public mutating func allow(now: Date = Date()) -> Bool {
        stamps.removeAll { now.timeIntervalSince($0) >= interval }
        guard stamps.count < limit else { return false }
        stamps.append(now)
        return true
    }
}
