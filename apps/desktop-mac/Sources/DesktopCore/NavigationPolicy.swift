import Foundation

/// What the shell does with a navigation of the web view.
public enum NavigationDecision: Equatable, Sendable {
    /// Load it in the web view.
    case allow
    /// Cancel it and hand the URL to the default browser.
    case openExternally(URL)
    /// Cancel it.
    case deny
}

public enum ExternalLink {
    public static let maxLength = 2048

    /// A URL the default browser may open: http/https with a host, no embedded user name or password, bounded length.
    public static func validate(_ raw: String) -> URL? {
        guard raw.count <= maxLength, !raw.unicodeScalars.contains(where: { $0.properties.generalCategory == .control }) else { return nil }
        guard let url = URL(string: raw) else { return nil }
        return validate(url)
    }

    public static func validate(_ url: URL) -> URL? {
        guard url.absoluteString.count <= maxLength,
              let scheme = url.scheme?.lowercased(), scheme == "http" || scheme == "https",
              let host = url.host, !host.isEmpty,
              url.user == nil, url.password == nil else { return nil }
        return url
    }
}

/// Which navigations stay in the shell. The web desktop runs on the Control origin; other web sites belong in the default browser.
public enum NavigationPolicy {
    public static func decide(url: URL?, isMainFrame: Bool, base: ControlAddress) -> NavigationDecision {
        guard let url, let scheme = url.scheme?.lowercased() else { return .deny }
        switch scheme {
        case "about":
            // about:blank and about:srcdoc documents inherit the page's origin.
            let rest = url.absoluteString.lowercased()
            return rest == "about:blank" || rest == "about:srcdoc" ? .allow : .deny
        case "blob":
            // blob:https://host/uuid: only blobs the Control page created itself (downloads, previews).
            let inner = String(url.absoluteString.dropFirst("blob:".count))
            guard let innerURL = URL(string: inner), base.isSameOrigin(innerURL) else { return .deny }
            return .allow
        case "data":
            return isMainFrame ? .deny : .allow
        case "http", "https":
            if base.isSameOrigin(url) { return .allow }
            if !isMainFrame { return .allow }
            guard let external = ExternalLink.validate(url) else { return .deny }
            return .openExternally(external)
        default:
            return .deny
        }
    }

    /// A page that asks for a new window (target=_blank, window.open): its own origin opens in a shell window, others in the browser.
    public static func decideNewWindow(url: URL?, base: ControlAddress) -> NavigationDecision {
        guard let url else { return .deny }
        if base.isSameOrigin(url) { return .allow }
        if let external = ExternalLink.validate(url) { return .openExternally(external) }
        return .deny
    }
}

/// The path the shell remembers to reopen on the next launch. Only the path (never a query or fragment, which can carry one-time
/// codes), never API, sign-in or consent screens.
public enum RememberedPath {
    public static let maxLength = 512
    private static let skipped = ["/api/", "/sign-in", "/consent", "/oauth", "/login", "/.well-known/", "/mcp"]

    public static func from(url: URL?, base: ControlAddress) -> String? {
        guard let url, base.isSameOrigin(url) else { return nil }
        return sanitize(url.path.isEmpty ? "/" : url.path)
    }

    public static func sanitize(_ raw: String?) -> String? {
        guard let path = raw, path.hasPrefix("/"), !path.hasPrefix("//"), path.count <= maxLength,
              !path.contains("\\"), !path.contains("?"), !path.contains("#"),
              !path.unicodeScalars.contains(where: { $0.properties.generalCategory == .control }) else { return nil }
        let lower = path.lowercased()
        if skipped.contains(where: { lower == $0 || lower.hasPrefix($0) || lower.hasPrefix($0 + "/") }) { return nil }
        if path.split(separator: "/").contains("..") { return nil }
        return path
    }
}
