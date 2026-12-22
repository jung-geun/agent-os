import Foundation

public enum AgentAPIError: Error, Equatable, Sendable {
    case invalidPath
    case signedOut
    case hostMismatch
    case refused(Int, String?)
    case invalidResponse
    case unreachable(String)

    public var message: String {
        switch self {
        case .invalidPath: return "허용되지 않은 요청입니다."
        case .signedOut: return "로그인이 필요합니다. AgentOS 창에서 먼저 로그인하세요."
        case .hostMismatch: return "Control이 다른 주소(공개 주소)로 설정되어 있습니다. 설정에서 그 주소를 입력하세요."
        case .refused(let status, let text): return text.map { $0 + " (" + String(status) + ")" } ?? "서버가 요청을 거절했습니다 (" + String(status) + ")."
        case .invalidResponse: return "서버 응답 형식을 확인하지 못했습니다."
        case .unreachable(let text): return "Control에 연결하지 못했습니다: " + text
        }
    }
}

/// Requests to the Control web API the way the web desktop makes them: the owner's session cookie (read from WebKit's store, kept
/// in memory only), an Origin header equal to the Control origin, and the per-session CSRF token from /api/owner/session for writes.
public struct AgentAPI: Sendable {
    public let base: ControlAddress
    public static let maxResponseBytes = 2 * 1024 * 1024

    public init(base: ControlAddress) { self.base = base }

    public func request(_ path: String, method: String = "GET", json: [String: Any]? = nil, cookieHeader: String?, csrf: String?) throws -> URLRequest {
        guard path.hasPrefix("/api/"), !path.contains(".."), !path.contains("//"), let url = base.url(path: path) else { throw AgentAPIError.invalidPath }
        var request = URLRequest(url: url)
        request.httpMethod = method
        request.httpShouldHandleCookies = false
        request.cachePolicy = .reloadIgnoringLocalCacheData
        request.timeoutInterval = 20
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        request.setValue(base.originString, forHTTPHeaderField: "Origin")
        request.setValue("same-origin", forHTTPHeaderField: "Sec-Fetch-Site")
        if let cookieHeader, !cookieHeader.isEmpty { request.setValue(cookieHeader, forHTTPHeaderField: "Cookie") }
        if method != "GET", method != "HEAD", let csrf { request.setValue(csrf, forHTTPHeaderField: "x-agent-os-csrf") }
        if let json {
            request.httpBody = try JSONSerialization.data(withJSONObject: json)
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        }
        return request
    }

    /// Error for a non-2xx answer, with Control's own message when it gave one.
    public static func failure(status: Int, body: Data) -> AgentAPIError {
        let object = (try? JSONSerialization.jsonObject(with: body)) as? [String: Any]
        let error = object?["error"] as? [String: Any]
        let message = (error?["message"] as? String).map { String($0.prefix(300)) }
        if status == 403, message == "Unexpected request host" { return .hostMismatch }
        if status == 401 { return .signedOut }
        return .refused(status, message)
    }

    public static func object(_ data: Data) -> [String: Any]? {
        guard data.count <= maxResponseBytes else { return nil }
        return (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
    }

    /// {csrfToken: string|null}: nil token is valid (agent sessions); a missing key is not.
    public static func parseCSRF(_ data: Data) -> String?? {
        guard let object = object(data), object.keys.contains("csrfToken") else { return nil }
        if object["csrfToken"] is NSNull { return .some(nil) }
        guard let token = object["csrfToken"] as? String, !token.isEmpty, token.count <= 512 else { return nil }
        return .some(token)
    }

    public static func parseSessionId(_ data: Data) -> String? {
        guard let id = object(data)?["id"] as? String, UUID(uuidString: id) != nil else { return nil }
        return id
    }

    public struct Accepted: Equatable, Sendable {
        public let runId: String
        public let state: String
        public let steered: Bool
    }

    public static func parseAccepted(_ data: Data) -> Accepted? {
        guard let object = object(data), let runId = object["runId"] as? String, UUID(uuidString: runId) != nil, let state = object["state"] as? String else { return nil }
        return Accepted(runId: runId, state: state, steered: object["steered"] as? Bool ?? false)
    }

    public struct RunProgress: Equatable, Sendable {
        public let state: String
        public let finalText: String?
        public let errorMessage: String?
        public var finished: Bool { ["succeeded", "failed", "cancelled", "interrupted"].contains(state) }
    }

    /// The run `runId` in a session detail ({session, runs:[{id, state, finalText, errorMessage}], …}).
    public static func parseRun(detail data: Data, runId: String) -> RunProgress? {
        guard let runs = object(data)?["runs"] as? [[String: Any]], let run = runs.first(where: { ($0["id"] as? String) == runId }), let state = run["state"] as? String else { return nil }
        return RunProgress(state: state, finalText: run["finalText"] as? String, errorMessage: run["errorMessage"] as? String)
    }

    /// A conversation title from the first line of the message (the web's chat does the same).
    public static func sessionTitle(for message: String) -> String {
        let line = message.split(whereSeparator: \.isNewline).first.map(String.init)?.trimmingCharacters(in: .whitespaces) ?? ""
        let title = String(line.prefix(60))
        return title.isEmpty ? "빠른 입력" : title
    }

    public static let messageMax = 32_000

    /// Trimmed message, or nil when there is nothing to send or it is too long.
    public static func validMessage(_ text: String) -> String? {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, trimmed.count <= messageMax else { return nil }
        return trimmed
    }

    public static func runStateLabel(_ state: String) -> String {
        switch state {
        case "queued": return "대기열"
        case "running": return "작업 중"
        case "succeeded": return "완료"
        case "failed": return "실패"
        case "cancelled": return "취소됨"
        case "interrupted": return "중단됨"
        default: return state
        }
    }
}

/// What the menu bar icon and the Dock badge show.
public struct AgentStatus: Equatable, Sendable {
    public struct Question: Equatable, Sendable {
        public let runId: String?
        public let title: String
        public let question: String
        public let sessionId: String?

        public init(runId: String?, title: String, question: String, sessionId: String?) {
            self.runId = runId
            self.title = title
            self.question = question
            self.sessionId = sessionId
        }
    }

    public struct Approval: Equatable, Sendable {
        public let id: String
        public let server: String
        public let tool: String
        public let sessionId: String?
    }

    public var running: Int
    /// Conversations without a run whose terminals or jobs still work (0 from a Control that does not say).
    public var background: Int
    public var questions: [Question]
    public var approvalItems: [Approval]

    public init(running: Int, background: Int = 0, questions: [Question], approvalItems: [Approval] = []) {
        self.running = running
        self.background = background
        self.questions = questions
        self.approvalItems = approvalItems
    }

    public var working: Bool { running > 0 }
    public var approvals: Int { approvalItems.count }
    /// Questions and approvals that wait for the owner: the Dock badge.
    public var waiting: Int { questions.count + approvalItems.count }

    /// A notification worth posting for something newly waiting. `key` is the same key the web's chat notifications use
    /// (notification-agent.ts: "ask:<runId>", "mcp:<id>"), so a notification from both sides replaces instead of doubling.
    public struct Notice: Equatable, Sendable {
        public let key: String
        public let title: String
        public let body: String
        public let sessionId: String?
    }

    public var notices: [Notice] {
        questions.compactMap { item in
            item.runId.map { Notice(key: "ask:" + $0, title: "질문 대기 · " + item.title, body: item.question, sessionId: item.sessionId) }
        } + approvalItems.map { Notice(key: "mcp:" + $0.id, title: "MCP 승인 대기", body: $0.server + " · " + $0.tool, sessionId: $0.sessionId) }
    }

    /// Notices that are new since `before`. The first reading (nil before) is a baseline and announces nothing.
    public static func newNotices(before: AgentStatus?, after: AgentStatus) -> [Notice] {
        guard let before else { return [] }
        let known = Set(before.notices.map(\.key))
        return after.notices.filter { !known.contains($0.key) }
    }

    /// From GET /api/native-agent/dashboard and (optionally) GET /api/mcp/approvals.
    public static func parse(dashboard: Data, approvals: Data?) -> AgentStatus? {
        guard let object = AgentAPI.object(dashboard), let running = object["running"] as? [String: Any],
              let sessions = running["sessions"] as? [Any], let subagents = running["subagents"] as? [Any],
              let questions = object["questions"] as? [[String: Any]] else { return nil }
        let uuid: (Any?) -> String? = { value in (value as? String).flatMap { UUID(uuidString: $0) != nil ? $0 : nil } }
        let items = questions.prefix(20).map { item in
            Question(runId: uuid(item["runId"]),
                     title: TextSanitizer.clean(String((item["title"] as? String ?? "").prefix(120))),
                     question: TextSanitizer.clean(String((item["question"] as? String ?? "").prefix(300))),
                     sessionId: uuid(item["sessionId"]))
        }
        var pending: [Approval] = []
        if let approvals, let list = AgentAPI.object(approvals)?["items"] as? [[String: Any]] {
            pending = list.filter { ($0["status"] as? String) == "pending" }.prefix(50).compactMap { item in
                guard let id = item["id"] as? String, id.range(of: "^[A-Za-z0-9._:-]{1,100}$", options: .regularExpression) != nil else { return nil }
                return Approval(id: id, server: TextSanitizer.clean(String((item["server"] as? String ?? "").prefix(80))),
                                tool: TextSanitizer.clean(String((item["tool"] as? String ?? "").prefix(80))), sessionId: uuid(item["sessionId"]))
            }
        }
        return AgentStatus(running: sessions.count + subagents.count, background: max(0, object["background"] as? Int ?? 0), questions: Array(items), approvalItems: pending)
    }
}

/// Which of WebKit's cookies go with a request (RFC 6265 domain and path match, Secure only over https, not expired).
public enum CookieMatch {
    public static func applies(domain rawDomain: String, path cookiePath: String, secure: Bool, expires: Date?, to url: URL, now: Date = Date()) -> Bool {
        guard let host = url.host?.lowercased(), let scheme = url.scheme?.lowercased() else { return false }
        if let expires, expires <= now { return false }
        if secure && scheme != "https" && !HostKind.isLoopback(host) { return false }
        var domain = rawDomain.lowercased()
        let hostOnly = !domain.hasPrefix(".")
        if domain.hasPrefix(".") { domain.removeFirst() }
        if hostOnly ? host != domain : !(host == domain || host.hasSuffix("." + domain)) { return false }
        let path = url.path.isEmpty ? "/" : url.path
        let prefix = cookiePath.isEmpty ? "/" : cookiePath
        if path == prefix { return true }
        guard path.hasPrefix(prefix) else { return false }
        return prefix.hasSuffix("/") || path.dropFirst(prefix.count).hasPrefix("/")
    }

    public static func header(for cookies: [HTTPCookie], url: URL, now: Date = Date()) -> String? {
        let matching = cookies.filter { applies(domain: $0.domain, path: $0.path, secure: $0.isSecure, expires: $0.expiresDate, to: url, now: now) }
        guard !matching.isEmpty else { return nil }
        return matching.map { $0.name + "=" + $0.value }.joined(separator: "; ")
    }
}

/// The web desktop's applications the launcher and the 이동 menu open (paths of apps/web/src/web-desktop-apps.ts).
public struct WebAppLink: Equatable, Sendable {
    public let title: String
    public let path: String
    public let symbol: String
    public let keywords: [String]
}

public enum LauncherCatalog {
    public static let apps: [WebAppLink] = [
        WebAppLink(title: "바탕화면", path: "/", symbol: "menubar.dock.rectangle", keywords: ["desktop", "home", "홈"]),
        WebAppLink(title: "에이전트 채팅", path: "/task-console", symbol: "bubble.left.and.text.bubble.right", keywords: ["chat", "agent", "대화", "채팅"]),
        WebAppLink(title: "작업 상세", path: "/tasks", symbol: "list.bullet.rectangle", keywords: ["tasks", "runs", "작업"]),
        WebAppLink(title: "서브 에이전트", path: "/agents", symbol: "person.2", keywords: ["agents", "subagent"]),
        WebAppLink(title: "에이전트의 컴퓨터", path: "/agent-screen", symbol: "display", keywords: ["screen", "computer", "화면"]),
        WebAppLink(title: "Agent Vault", path: "/vault", symbol: "books.vertical", keywords: ["memory", "vault", "기억", "노트"]),
        WebAppLink(title: "자동화", path: "/automations", symbol: "clock.arrow.2.circlepath", keywords: ["automation", "cron", "routine"]),
        WebAppLink(title: "도구·스킬", path: "/tools", symbol: "wrench.and.screwdriver", keywords: ["tools", "skills", "mcp"]),
        WebAppLink(title: "AI 프로바이더", path: "/model-connections", symbol: "cpu", keywords: ["model", "provider", "모델"]),
        WebAppLink(title: "호스트 연결", path: "/external-agents", symbol: "network", keywords: ["ssh", "host", "remote"]),
        WebAppLink(title: "컴퓨터 관리", path: "/macos-vm", symbol: "macwindow.on.rectangle", keywords: ["vm", "computer"]),
        WebAppLink(title: "리소스 모니터", path: "/system/metrics", symbol: "gauge.with.dots.needle.33percent", keywords: ["metrics", "cpu", "memory", "리소스"]),
        WebAppLink(title: "Docker", path: "/docker", symbol: "shippingbox", keywords: ["docker", "container"]),
        WebAppLink(title: "사용량 통계", path: "/stats", symbol: "chart.bar", keywords: ["usage", "stats", "토큰"]),
        WebAppLink(title: "라이브러리", path: "/library", symbol: "square.grid.2x2", keywords: ["library", "apps", "앱"]),
        WebAppLink(title: "제어판", path: "/agent-settings", symbol: "gearshape.2", keywords: ["settings", "control", "설정"]),
    ]

    /// Apps whose title or keywords contain every word of the query (case-insensitive); an empty query matches nothing.
    public static func matches(_ query: String, limit: Int = 5) -> [WebAppLink] {
        let words = query.lowercased().split(whereSeparator: \.isWhitespace).map(String.init)
        guard !words.isEmpty else { return [] }
        return apps.filter { app in
            let haystack = ([app.title] + app.keywords).joined(separator: " ").lowercased()
            return words.allSatisfy { haystack.contains($0) }
        }.prefix(limit).map { $0 }
    }
}
