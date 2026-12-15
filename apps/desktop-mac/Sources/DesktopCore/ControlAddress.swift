import Foundation

/// Why a Control address typed in the settings was refused.
public enum ControlAddressError: Error, Equatable, Sendable {
    case empty
    case invalid
    case unsupportedScheme
    case credentials
    /// Plain http is only accepted for this Mac (loopback) and the local network; anything else must be https.
    case insecureRemote

    public var message: String {
        switch self {
        case .empty: return "주소를 입력하세요."
        case .invalid: return "주소 형식이 올바르지 않습니다."
        case .unsupportedScheme: return "http 또는 https 주소만 쓸 수 있습니다."
        case .credentials: return "주소에 사용자 이름이나 비밀번호를 넣을 수 없습니다."
        case .insecureRemote: return "외부 주소는 https만 쓸 수 있습니다(http는 이 Mac·로컬 네트워크만)."
        }
    }
}

/// The origin of the AgentOS Control the shell shows (scheme, host and port only).
/// Paths, queries and fragments a user pastes are dropped: the shell always starts at the origin or a remembered path.
public struct ControlAddress: Equatable, Hashable, Sendable {
    public static let defaultString = "http://127.0.0.1:4310"

    public let scheme: String
    public let host: String
    /// Explicit port, nil for the scheme default (80/443).
    public let port: Int?

    public var originString: String {
        let shownHost = host.contains(":") ? "[" + host + "]" : host
        return scheme + "://" + shownHost + (port.map { ":" + String($0) } ?? "")
    }
    public var origin: URL { URL(string: originString)! }
    public var effectivePort: Int { port ?? (scheme == "https" ? 443 : 80) }
    public var isLoopback: Bool { HostKind.isLoopback(host) }

    public static func parse(_ raw: String) -> Result<ControlAddress, ControlAddressError> {
        var text = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        if text.isEmpty { return .failure(.empty) }
        if text.count > 2048 || text.unicodeScalars.contains(where: { $0.properties.generalCategory == .control || $0 == " " }) {
            return .failure(.invalid)
        }
        if !text.contains("://"), let colon = text.firstIndex(of: ":"),
           text[..<colon].range(of: "^[A-Za-z][A-Za-z0-9+.-]*$", options: .regularExpression) != nil,
           !(text[text.index(after: colon)...].first?.isNumber ?? false) {
            // "javascript:…", "mailto:…": a scheme, not "host:port".
            return .failure(.unsupportedScheme)
        }
        if !text.contains("://") {
            // A bare "localhost:4310" or "agent.example.com": loopback and LAN default to http, anything else to https.
            let hostPart = String(text.split(separator: "/", maxSplits: 1).first ?? "")
            let bareHost = hostPart.hasPrefix("[") ? String(hostPart.dropFirst().prefix(while: { $0 != "]" })) : String(hostPart.split(separator: ":").first ?? "")
            text = (HostKind.isLoopback(bareHost) || HostKind.isLocalNetwork(bareHost) ? "http://" : "https://") + text
        }
        guard let components = URLComponents(string: text), let rawScheme = components.scheme?.lowercased() else { return .failure(.invalid) }
        guard rawScheme == "http" || rawScheme == "https" else { return .failure(.unsupportedScheme) }
        if components.user != nil || components.password != nil { return .failure(.credentials) }
        guard var host = components.host?.lowercased(), !host.isEmpty else { return .failure(.invalid) }
        if host.hasPrefix("[") && host.hasSuffix("]") { host = String(host.dropFirst().dropLast()) }
        if host.hasSuffix(".") { host = String(host.dropLast()) }
        guard !host.isEmpty, host.unicodeScalars.allSatisfy({ CharacterSet.urlHostAllowed.contains($0) || $0 == ":" }) else { return .failure(.invalid) }
        if let port = components.port, !(1...65535).contains(port) { return .failure(.invalid) }
        if rawScheme == "http" && !HostKind.isLoopback(host) && !HostKind.isLocalNetwork(host) { return .failure(.insecureRemote) }
        var port = components.port
        if (rawScheme == "http" && port == 80) || (rawScheme == "https" && port == 443) { port = nil }
        return .success(ControlAddress(scheme: rawScheme, host: host, port: port))
    }

    /// Same scheme, host and port (the browser's notion of an origin).
    public func isSameOrigin(_ url: URL) -> Bool {
        guard let scheme = url.scheme?.lowercased(), let rawHost = url.host?.lowercased() else { return false }
        var host = rawHost
        if host.hasPrefix("[") && host.hasSuffix("]") { host = String(host.dropFirst().dropLast()) }
        let port = url.port ?? (scheme == "https" ? 443 : scheme == "http" ? 80 : -1)
        return scheme == self.scheme && host == self.host && port == effectivePort
    }

    /// Origin check for a WKSecurityOrigin (protocol, host, port where 0 means the default).
    public func matches(securityProtocol: String, host: String, port: Int) -> Bool {
        let scheme = securityProtocol.lowercased()
        let effective = port == 0 ? (scheme == "https" ? 443 : scheme == "http" ? 80 : -1) : port
        var shownHost = host.lowercased()
        if shownHost.hasPrefix("[") && shownHost.hasSuffix("]") { shownHost = String(shownHost.dropFirst().dropLast()) }
        return scheme == self.scheme && shownHost == self.host && effective == effectivePort
    }

    /// An absolute URL on this origin for a path that starts with "/" (never "//", which would be another host).
    public func url(path: String) -> URL? {
        guard path.hasPrefix("/"), !path.hasPrefix("//"), !path.contains("\\") else { return nil }
        return URL(string: originString + path)
    }
}

enum HostKind {
    static func isLoopback(_ raw: String) -> Bool {
        let host = raw.lowercased()
        if host == "localhost" || host.hasSuffix(".localhost") || host == "::1" { return true }
        let parts = ipv4(host)
        return parts?.first == 127
    }

    /// RFC 1918 addresses and mDNS (.local) names: the owner's own network, where http is tolerated.
    static func isLocalNetwork(_ raw: String) -> Bool {
        let host = raw.lowercased()
        if host.hasSuffix(".local") { return true }
        guard let parts = ipv4(host) else { return false }
        switch (parts[0], parts[1]) {
        case (10, _): return true
        case (172, 16...31): return true
        case (192, 168): return true
        default: return false
        }
    }

    static func ipv4(_ host: String) -> [Int]? {
        let pieces = host.split(separator: ".", omittingEmptySubsequences: false)
        guard pieces.count == 4 else { return nil }
        var values: [Int] = []
        for piece in pieces {
            guard !piece.isEmpty, piece.count <= 3, piece.allSatisfy({ $0.isASCII && $0.isNumber }), let value = Int(piece), value <= 255 else { return nil }
            values.append(value)
        }
        return values
    }
}
